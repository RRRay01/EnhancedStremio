import { normalizeSubtitleLanguageCode } from '../shared/streamScorer';
import {
  computeCueLayout,
  parseAssPositionTag,
  scaleAssFontSizes,
  type CueAlign,
  type OriginalCueMetadata,
} from '../shared/subtitleLogic';
import { getSubtitlePreset, SUBTITLE_PRESET_LIST } from '../shared/subtitlePresets';
import {
  embeddedTrackIdsMatch,
  isRealEmbeddedSubtitleTrack,
} from '../shared/subtitleDelayPolicy';
import type { SubtitleTrackCandidate } from '../shared/subtitleRanker';
import type {
  AppSettings,
  AssFallbackFontResponse,
  EnhancedBridgeAPI,
  SubtitleStylePresetId,
} from '../shared/types';

/**
 * 1. Fixes Stremio Web's `HTMLVideo` bug where `function D()` blindly runs
 *    `cue.snapToLines = false; cue.line = 100 - offset` on every VTTCue.
 * 2. Replaces SubtitlesOctopus (WASM libass) Latin-only `font/woff2` fallbackFont
 *    with a full multi-script Windows system font (Arial TTF: Arabic, Hebrew,
 *    Cyrillic, Greek, and Latin) so ASS/SSA styled subtitles render cleanly.
 * 3. Intercepts SubtitlesOctopus's Web Worker (`init` / `set-track`) to support
 *    live ASS font resizing and activates Stremio's disabled `Size` `- / +`
 *    stepper inside the Subtitles Settings popup while ASS styling is active.
 */
export class SubtitleFixer {
  private readonly bridge?: EnhancedBridgeAPI;
  private settings: AppSettings;
  private enabled: boolean;
  private assFontSizePercent: number;
  private installed = false;
  private lastOffsetPercent = 5;
  private assFallbackFont: AssFallbackFontResponse | null;
  private readonly originalMeta = new WeakMap<VTTCue, OriginalCueMetadata>();

  private origLineDesc: PropertyDescriptor | undefined;
  private origSnapDesc: PropertyDescriptor | undefined;
  private origPosDesc: PropertyDescriptor | undefined;
  private origAlignDesc: PropertyDescriptor | undefined;
  private styleEl: HTMLStyleElement | null = null;
  private presetStyleEl: HTMLStyleElement | null = null;
  private bundledFontsLoaded = false;

  // Active SubtitlesOctopus worker state for live ASS font resizing
  private origWorkerPostMessage: typeof Worker.prototype.postMessage | null = null;
  private activeAssWorker: Worker | null = null;
  private lastRawAssContent: string | null = null;
  private lastAssTimeSec = 0;

  // External subtitle capture & live sync delay state (for Auto-Sync Subtitles)
  private readonly originalCueTimes = new WeakMap<VTTCue, { start: number; end: number }>();
  private lastCapturedExternalSubText: string | null = null;
  private lastCapturedExternalSubUrl: string | null = null;
  private readonly capturedSubTextByUrl = new Map<string, string>();
  private readonly capturedAddonSubtitles = new Map<string, SubtitleTrackCandidate>();
  private readonly capturedSubUrlById = new Map<string, string>();
  private externalSubDelaySec = 0;
  private delayAppliedViaStremio = false;
  private hasRetimedMpvSub = false;
  private mediaGeneration = 0;
  private onExternalSubtitleCaptured?: (text: string) => void;
  private onRequestAutoSync?: () => Promise<{ ok: boolean; label: string }>;
  private onRequestCycleNextSub?: () => void;
  private onToggleTop5Picker?: () => void;
  private onToggleTapToSync?: () => void;
  private onSubtitleMenuRendered?: (menuRoot: Element) => void;
  private onSubtitleMenuClosed?: () => void;
  private lastSyncStatusLabel = '';
  private lastSyncStatusColor = '#86efac';
  private sizeMenuSyncTimer: number | null = null;
  private sizeMenuRafId: number | null = null;
  private subMenuObserver: MutationObserver | null = null;
  private subMenuObserverActive = false;
  private cachedVideoController: ReturnType<SubtitleFixer['scanStremioVideoController']> | null = null;
  private cachedVideoControllerAt = 0;

  constructor(
    initialSettings: AppSettings,
    assFallbackFont: AssFallbackFontResponse | null = null,
    bridge?: EnhancedBridgeAPI,
  ) {
    this.settings = initialSettings;
    this.enabled = initialSettings.subtitles.fixOverlapsAndPosition;
    this.assFontSizePercent = initialSettings.subtitles.assFontSizePercent;
    this.assFallbackFont = assFallbackFont;
    this.bridge = bridge;
  }

  install(): void {
    if (this.installed) return;
    if (typeof window === 'undefined') return;
    this.installed = true;

    this.installAssFontFallbackHook();
    this.installAssWorkerSizeHook();
    this.installNativeSizeMenuPatcher();
    this.installExternalSubtitleCaptureHook();
    void this.loadBundledFonts();
    this.applyStylePresetCss(this.settings.subtitles.stylePreset);

    if (typeof window.VTTCue === 'undefined') return;

    const proto = window.VTTCue.prototype;
    this.origLineDesc = Object.getOwnPropertyDescriptor(proto, 'line');
    this.origSnapDesc = Object.getOwnPropertyDescriptor(proto, 'snapToLines');
    this.origPosDesc = Object.getOwnPropertyDescriptor(proto, 'position');
    this.origAlignDesc = Object.getOwnPropertyDescriptor(proto, 'align');

    if (!this.origLineDesc?.set || !this.origLineDesc.get || !this.origSnapDesc?.set || !this.origSnapDesc.get) {
      return;
    }

    const fixer = this;

    // 1. Capture pristine WebVTT cue attributes right as HLS.js adds cues to a TextTrack
    if (typeof window.TextTrack !== 'undefined') {
      const origAddCue = window.TextTrack.prototype.addCue;
      window.TextTrack.prototype.addCue = function (cue: TextTrackCue) {
        if (cue instanceof window.VTTCue) {
          fixer.captureOriginalMetadata(cue);
          if (
            !fixer.delayAppliedViaStremio &&
            fixer.externalSubDelaySec !== 0 &&
            fixer.getActiveSelectedSubtitleInfo()?.kind !== 'embedded'
          ) {
            fixer.captureAndShiftCueTime(cue);
          }
          if (fixer.enabled) {
            fixer.applyCleanLayout(cue, fixer.lastOffsetPercent);
          }
        }
        return origAddCue.call(this, cue);
      };
    }

    // 2. Intercept Stremio's `cue.snapToLines = false` on already-attached track cues
    const origSnapGet = this.origSnapDesc.get;
    const origSnapSet = this.origSnapDesc.set;
    Object.defineProperty(proto, 'snapToLines', {
      configurable: true,
      enumerable: true,
      get() {
        return origSnapGet.call(this);
      },
      set(val: boolean) {
        // Allow parsers (HLS.js / VTT parser) to set initial properties before attaching to a track
        if (!fixer.enabled || !this.track) {
          origSnapSet.call(this, val);
          return;
        }
        fixer.captureOriginalMetadata(this);
        if (val === false) {
          // Stremio's D() always sets snapToLines=false immediately before cue.line = 100 - offset.
          // Keep snapToLines=true via applyCleanLayout so Chromium runs overlap avoidance.
          fixer.applyCleanLayout(this, fixer.lastOffsetPercent);
          return;
        }
        origSnapSet.call(this, val);
      },
    });

    // 3. Intercept Stremio's `cue.line = 100 - offset` on already-attached track cues
    const origLineGet = this.origLineDesc.get;
    const origLineSet = this.origLineDesc.set;
    Object.defineProperty(proto, 'line', {
      configurable: true,
      enumerable: true,
      get() {
        return origLineGet.call(this);
      },
      set(val: LineAndPositionSetting) {
        if (!fixer.enabled || !this.track) {
          origLineSet.call(this, val);
          return;
        }
        fixer.captureOriginalMetadata(this);
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100) {
          // Stremio's D() sets `line = 100 - subtitlesOffset`
          fixer.lastOffsetPercent = Math.max(0, Math.min(100, 100 - val));
          fixer.applyCleanLayout(this, fixer.lastOffsetPercent);
          return;
        }
        origLineSet.call(this, val);
      },
    });

    this.syncCueBidiStyle();
    this.reapplyAllVideos();
  }

  /**
   * Intercepts Stremio Web's `URL.createObjectURL(new Blob([defaultFont], { type: "font/woff2" }))`
   * used to seed SubtitlesOctopus (libass WASM), substituting Windows' full-Unicode Arial TTF
   * so Arabic/Hebrew/Cyrillic/Greek ASS glyphs render instead of tofu boxes.
   */
  private installAssFontFallbackHook(): void {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    const fixer = this;

    URL.createObjectURL = function (obj: Blob | MediaSource): string {
      if (
        fixer.enabled &&
        fixer.assFallbackFont &&
        fixer.assFallbackFont.bytes.byteLength > 0 &&
        obj instanceof Blob &&
        obj.type === 'font/woff2'
      ) {
        const bytesCopy = new Uint8Array(fixer.assFallbackFont.bytes);
        const replacement = new Blob([bytesCopy], { type: 'font/ttf' });
        return origCreateObjectURL(replacement);
      }
      return origCreateObjectURL(obj);
    };
  }

  /**
   * Intercepts SubtitlesOctopus's Web Worker messages (`init`, `set-track`, `video`, `destroy`)
   * so ASS font sizes are scaled cleanly and can be resized instantaneously on screen.
   */
  private installAssWorkerSizeHook(): void {
    if (typeof window.Worker === 'undefined' || typeof window.Worker.prototype.postMessage !== 'function') {
      return;
    }

    const origPost = window.Worker.prototype.postMessage;
    this.origWorkerPostMessage = origPost;
    const fixer = this;

    window.Worker.prototype.postMessage = function (
      this: Worker,
      message: unknown,
      ...rest: unknown[]
    ): void {
      const forward = (payload: unknown) => {
        (origPost as (this: Worker, msg: unknown, ...extra: unknown[]) => void).call(
          this,
          payload,
          ...rest,
        );
      };

      if (message && typeof message === 'object') {
        const msg = message as Record<string, unknown>;
        const target = msg.target;

        if ((target === 'worker-init' || target === 'init') && typeof msg.subContent === 'string') {
          fixer.activeAssWorker = this;
          fixer.lastRawAssContent = msg.subContent;
          window.setTimeout(() => fixer.syncNativeSizeMenuOverlay(), 80);
          if (
            fixer.assFontSizePercent !== 100 ||
            (!fixer.delayAppliedViaStremio && fixer.externalSubDelaySec !== 0)
          ) {
            forward({
              ...msg,
              subContent: fixer.transformAssContent(msg.subContent),
            });
            return;
          }
        } else if (target === 'set-track' && typeof msg.content === 'string') {
          fixer.activeAssWorker = this;
          fixer.lastRawAssContent = msg.content;
          window.setTimeout(() => fixer.syncNativeSizeMenuOverlay(), 80);
          if (
            fixer.assFontSizePercent !== 100 ||
            (!fixer.delayAppliedViaStremio && fixer.externalSubDelaySec !== 0)
          ) {
            forward({
              ...msg,
              content: fixer.transformAssContent(msg.content),
            });
            return;
          }
        } else if (target === 'video' && typeof msg.currentTime === 'number') {
          if (fixer.activeAssWorker === null || this === fixer.activeAssWorker) {
            fixer.lastAssTimeSec = msg.currentTime;
          }
        } else if ((target === 'destroy' || target === 'free-track') && this === fixer.activeAssWorker) {
          fixer.activeAssWorker = null;
          fixer.lastRawAssContent = null;
          fixer.syncNativeSizeMenuOverlay();
        }
      }

      forward(message);
    };
  }

  private transformAssContent(raw: string): string {
    const scaled =
      this.assFontSizePercent !== 100 ? scaleAssFontSizes(raw, this.assFontSizePercent) : raw;
    return !this.delayAppliedViaStremio && this.externalSubDelaySec !== 0
      ? this.shiftAssContentTimestamps(scaled, this.externalSubDelaySec)
      : scaled;
  }

  private pushAssSizeToActiveWorker(): void {
    if (!this.activeAssWorker || !this.lastRawAssContent || !this.origWorkerPostMessage) return;
    try {
      const transformed = this.transformAssContent(this.lastRawAssContent);
      this.origWorkerPostMessage.call(this.activeAssWorker, {
        target: 'set-track',
        content: transformed,
      });
      this.origWorkerPostMessage.call(this.activeAssWorker, {
        target: 'video',
        currentTime: this.lastAssTimeSec,
      });
    } catch {
      // Worker may have been terminated
      this.activeAssWorker = null;
    }
  }

  private async setAssFontSizePercent(nextPercent: number): Promise<void> {
    const clamped = Math.max(50, Math.min(250, Math.round(nextPercent)));
    if (clamped === this.assFontSizePercent) return;
    this.assFontSizePercent = clamped;
    this.pushAssSizeToActiveWorker();
    this.syncNativeSizeMenuOverlay();

    if (this.bridge) {
      try {
        this.settings = await this.bridge.updateSettings({
          subtitles: {
            ...this.settings.subtitles,
            assFontSizePercent: clamped,
          },
        });
      } catch {
        // Ignore transient IPC failure
      }
    }
  }

  private isElementActuallyVisible(el: HTMLElement | null): boolean {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 60) return false;
    let cur: HTMLElement | null = el;
    for (let depth = 0; cur && depth < 5; depth++, cur = cur.parentElement) {
      const style = window.getComputedStyle(cur);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        parseFloat(style.opacity || '1') <= 0.02
      ) {
        return false;
      }
    }
    return true;
  }

  private setSubMenuObserverActive(active: boolean): void {
    if (!this.subMenuObserver) return;
    if (active && !this.subMenuObserverActive && document.body) {
      this.subMenuObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'],
      });
      this.subMenuObserverActive = true;
    } else if (!active && this.subMenuObserverActive) {
      this.subMenuObserver.disconnect();
      this.subMenuObserverActive = false;
    }
  }

  /**
   * Keeps the Enhanced Subtitles bar & ASS size stepper strictly locked to the visibility
   * of Stremio's native Subtitles Settings popup — hiding on the exact next frame when closed.
   */
  private installNativeSizeMenuPatcher(): void {
    const scheduleImmediateSync = () => {
      if (
        !window.location.hash.startsWith('#/player/') &&
        !document.getElementById('se-inline-sub-toolbar')
      ) {
        return;
      }
      if (this.sizeMenuRafId === null) {
        this.sizeMenuRafId = window.requestAnimationFrame(() => {
          this.sizeMenuRafId = null;
          this.syncNativeSizeMenuOverlay();
        });
      }
      if (this.sizeMenuSyncTimer !== null) {
        window.clearTimeout(this.sizeMenuSyncTimer);
      }
      this.sizeMenuSyncTimer = window.setTimeout(() => {
        this.sizeMenuSyncTimer = null;
        this.syncNativeSizeMenuOverlay();
      }, 110);
    };

    const onHashChange = () => {
      this.invalidateVideoControllerCache();
      scheduleImmediateSync();
    };

    this.subMenuObserver = new MutationObserver(() => {
      if (this.sizeMenuRafId === null) {
        this.sizeMenuRafId = window.requestAnimationFrame(() => {
          this.sizeMenuRafId = null;
          this.syncNativeSizeMenuOverlay();
        });
      }
    });

    window.addEventListener('pointerdown', scheduleImmediateSync, true);
    window.addEventListener('mousedown', scheduleImmediateSync, true);
    window.addEventListener('click', scheduleImmediateSync, true);
    window.addEventListener('keydown', scheduleImmediateSync, true);
    window.addEventListener('keyup', scheduleImmediateSync, true);
    window.addEventListener('resize', scheduleImmediateSync);
    window.addEventListener('hashchange', onHashChange);
    document.addEventListener('fullscreenchange', scheduleImmediateSync);
  }

  setSubtitleMenuCallbacks(callbacks: {
    onRequestAutoSync?: () => Promise<{ ok: boolean; label: string }>;
    onRequestCycleNextSub?: () => void;
    onToggleTop5Picker?: () => void;
    onToggleTapToSync?: () => void;
    onSubtitleMenuRendered?: (menuRoot: Element) => void;
    onSubtitleMenuClosed?: () => void;
  }): void {
    this.onRequestAutoSync = callbacks.onRequestAutoSync;
    this.onRequestCycleNextSub = callbacks.onRequestCycleNextSub;
    this.onToggleTop5Picker = callbacks.onToggleTop5Picker;
    this.onToggleTapToSync = callbacks.onToggleTapToSync;
    this.onSubtitleMenuRendered = callbacks.onSubtitleMenuRendered;
    this.onSubtitleMenuClosed = callbacks.onSubtitleMenuClosed;
  }

  private async loadBundledFonts(): Promise<void> {
    if (this.bundledFontsLoaded || !this.bridge || typeof FontFace === 'undefined') return;
    this.bundledFontsLoaded = true;
    try {
      const fonts = await this.bridge.getBundledFonts();
      for (const f of fonts) {
        if (!f.bytes || f.bytes.byteLength === 0) continue;
        // Register both "SE <Name>" and "<Name>" for explicit 400 and 700 weights
        // so static TTFs (like Tajawal-Bold.ttf) never fail Chromium weight matching.
        const rawFamily = f.family.replace(/^SE\s+/i, '').trim();
        const families = rawFamily && rawFamily !== f.family ? [f.family, rawFamily] : [f.family];
        for (const family of families) {
          for (const weight of ['400', '700']) {
            try {
              const copy = new Uint8Array(f.bytes);
              const face = new FontFace(family, copy.buffer, { weight, style: 'normal' });
              await face.load();
              document.fonts.add(face);
            } catch {
              // Ignore individual descriptor failures
            }
          }
        }
      }
    } catch {
      // Non-fatal; falls back to Windows Segoe UI / Tahoma / Arial
    }
  }

  private applyStylePresetCss(presetId: SubtitleStylePresetId): void {
    const preset = getSubtitlePreset(presetId);
    const css = preset.buildCss();
    if (!css) {
      this.presetStyleEl?.remove();
      this.presetStyleEl = null;
      return;
    }
    const ensureStyle = () => {
      if (!document.head) return;
      if (!this.presetStyleEl || !this.presetStyleEl.isConnected) {
        this.presetStyleEl = document.createElement('style');
        this.presetStyleEl.id = 'se-subtitle-preset-style';
        document.head.appendChild(this.presetStyleEl);
      } else if (document.head.lastElementChild !== this.presetStyleEl) {
        document.head.appendChild(this.presetStyleEl);
      }
      this.presetStyleEl.textContent = css;
    };
    if (document.head) {
      ensureStyle();
    } else {
      document.addEventListener('DOMContentLoaded', ensureStyle, { once: true });
    }
  }

  private injectEnhancedSubtitlesControls(settingsContainer: HTMLElement): void {
    const menuRoot =
      settingsContainer.closest<HTMLElement>('[class*="subtitles-menu-container"]') ??
      settingsContainer.parentElement ??
      settingsContainer;

    if (!this.isElementActuallyVisible(settingsContainer) || !this.isElementActuallyVisible(menuRoot)) {
      this.removeFloatingSubToolbar();
      return;
    }

    this.onSubtitleMenuRendered?.(menuRoot);
    this.setSubMenuObserverActive(true);

    const rect = menuRoot.getBoundingClientRect();

    const mountRoot = document.fullscreenElement || document.body;
    let bar = document.getElementById('se-inline-sub-toolbar') as HTMLDivElement | null;
    if (bar && bar.parentElement !== mountRoot) {
      mountRoot.appendChild(bar);
    }

    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'se-inline-sub-toolbar';
      Object.assign(bar.style, {
        position: 'fixed',
        zIndex: '2147483644',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '10px 14px',
        borderRadius: '12px',
        background: 'rgba(18, 22, 31, 0.96)',
        border: '1px solid rgba(255, 255, 255, 0.14)',
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.62)',
        backdropFilter: 'blur(12px)',
        fontFamily: '"DM Sans", "Plus Jakarta Sans", system-ui, -apple-system, sans-serif',
        boxSizing: 'border-box',
      });
      bar.addEventListener('pointerdown', (e) => e.stopPropagation());
      bar.addEventListener('mousedown', (e) => e.stopPropagation());
      bar.addEventListener('click', (e) => e.stopPropagation());

      const row = document.createElement('div');
      Object.assign(row.style, {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        flexWrap: 'wrap',
      });

      const title = document.createElement('span');
      title.textContent = 'Enhanced Subtitles';
      Object.assign(title.style, {
        fontSize: '12.5px',
        fontWeight: '700',
        color: '#f3f5f8',
        marginRight: '4px',
        whiteSpace: 'nowrap',
      });

      const controls = document.createElement('div');
      Object.assign(controls.style, {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        flexWrap: 'wrap',
        flex: '1 1 auto',
        justifyContent: 'flex-end',
      });

      const makeActionBtn = (label: string, primary = false): HTMLButtonElement => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        Object.assign(btn.style, {
          height: '30px',
          padding: '0 10px',
          borderRadius: '6px',
          border: primary
            ? '1px solid #f59e0b'
            : '1px solid rgba(255, 255, 255, 0.14)',
          background: primary ? '#f59e0b' : '#181d29',
          color: primary ? '#111318' : '#f3f5f8',
          fontSize: '12px',
          fontWeight: primary ? '700' : '600',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        });
        btn.addEventListener('mouseenter', () => {
          btn.style.background = primary ? '#fbbf24' : 'rgba(255, 255, 255, 0.12)';
        });
        btn.addEventListener('mouseleave', () => {
          btn.style.background = primary ? '#f59e0b' : '#181d29';
        });
        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        return btn;
      };

      const top5Btn = makeActionBtn('Top 5');
      const syncBtn = makeActionBtn('Auto-Sync', true);
      const tapBtn = makeActionBtn('Sync ±');
      tapBtn.title = 'Quick Subtitle Sync (Shift+S)';
      const nextBtn = makeActionBtn('Next (V)');

      const select = document.createElement('select');
      select.className = 'se-preset-select';
      select.title = 'Subtitle Style Preset';
      Object.assign(select.style, {
        height: '30px',
        padding: '0 10px',
        borderRadius: '6px',
        border: '1px solid rgba(255, 255, 255, 0.16)',
        background: '#0b0d12',
        color: '#f3f5f8',
        fontSize: '12px',
        fontWeight: '600',
        cursor: 'pointer',
      });
      for (const p of SUBTITLE_PRESET_LIST) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name;
        if (p.id === this.settings.subtitles.stylePreset) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('mousedown', (e) => e.stopPropagation());
      select.addEventListener('click', (e) => e.stopPropagation());
      select.addEventListener('change', (e) => {
        e.stopPropagation();
        const nextPreset = select.value as SubtitleStylePresetId;
        this.settings = {
          ...this.settings,
          subtitles: { ...this.settings.subtitles, stylePreset: nextPreset },
        };
        this.applyStylePresetCss(nextPreset);
        void this.bridge?.mpvSetSubtitleStylePreset(nextPreset);
        void this.bridge?.updateSettings({
          subtitles: { ...this.settings.subtitles, stylePreset: nextPreset },
        });
      });

      const statusEl = document.createElement('div');
      statusEl.className = 'se-inline-sync-status';
      Object.assign(statusEl.style, {
        fontSize: '11.5px',
        color: this.lastSyncStatusColor,
        display: this.lastSyncStatusLabel ? 'block' : 'none',
      });
      statusEl.textContent = this.lastSyncStatusLabel;

      syncBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!this.onRequestAutoSync) return;
        syncBtn.disabled = true;
        syncBtn.textContent = 'Syncing...';
        this.lastSyncStatusLabel = 'Analyzing audio and subtitle cues...';
        this.lastSyncStatusColor = '#fcd34d';
        statusEl.style.display = 'block';
        statusEl.style.color = this.lastSyncStatusColor;
        statusEl.textContent = this.lastSyncStatusLabel;
        void this.onRequestAutoSync()
          .then((res) => {
            this.lastSyncStatusLabel = res.label;
            this.lastSyncStatusColor = res.ok ? '#86efac' : '#fca5a5';
            statusEl.textContent = this.lastSyncStatusLabel;
            statusEl.style.color = this.lastSyncStatusColor;
          })
          .finally(() => {
            syncBtn.disabled = false;
            syncBtn.textContent = 'Auto-Sync';
          });
      });

      top5Btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onToggleTop5Picker?.();
      });

      tapBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onToggleTapToSync?.();
      });

      nextBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onRequestCycleNextSub?.();
      });

      controls.append(top5Btn, syncBtn, tapBtn, nextBtn, select);
      row.append(title, controls);
      bar.append(row, statusEl);
      mountRoot.appendChild(bar);
    }

    const width = Math.max(360, Math.round(rect.width));
    const left = Math.max(12, Math.min(window.innerWidth - width - 12, Math.round(rect.left)));
    const bottomOffset = Math.max(12, Math.round(window.innerHeight - rect.top + 8));
    bar.style.left = `${left}px`;
    bar.style.width = `${width}px`;
    bar.style.bottom = `${bottomOffset}px`;

    const select = bar.querySelector<HTMLSelectElement>('select.se-preset-select');
    if (select && select.value !== this.settings.subtitles.stylePreset) {
      select.value = this.settings.subtitles.stylePreset;
    }
    const statusEl = bar.querySelector<HTMLElement>('.se-inline-sync-status');
    if (statusEl) {
      statusEl.textContent = this.lastSyncStatusLabel;
      statusEl.style.color = this.lastSyncStatusColor;
      statusEl.style.display = this.lastSyncStatusLabel ? 'block' : 'none';
    }
  }

  private removeFloatingSubToolbar(): void {
    const existing = document.getElementById('se-inline-sub-toolbar');
    if (existing) {
      existing.remove();
      this.onSubtitleMenuClosed?.();
    }
    this.setSubMenuObserverActive(false);
  }

  private syncNativeSizeMenuOverlay(): void {
    const settingsContainer = document.querySelector<HTMLElement>(
      '[class*="subtitles-settings-container"]',
    );
    if (!settingsContainer || !this.isElementActuallyVisible(settingsContainer)) {
      this.removeFloatingSubToolbar();
      return;
    }

    this.injectEnhancedSubtitlesControls(settingsContainer);

    const existingOverlay = settingsContainer.querySelector<HTMLElement>('.se-ass-size-stepper');
    if (!this.activeAssWorker) {
      if (existingOverlay) {
        const prevHidden = settingsContainer.querySelector<HTMLElement>('[data-se-hidden-size]');
        if (prevHidden) {
          prevHidden.style.display = '';
          prevHidden.removeAttribute('data-se-hidden-size');
        }
        existingOverlay.remove();
      }
      return;
    }

    if (existingOverlay) {
      const valEl = existingOverlay.querySelector<HTMLElement>('.se-ass-size-val');
      if (valEl) valEl.textContent = `${this.assFontSizePercent}%`;
      return;
    }

    const steppers = Array.from(settingsContainer.querySelectorAll<HTMLElement>('[class*="stepper"]'));
    const sizeStepper =
      steppers.find((el) => /\bsize\b/i.test(el.textContent || '')) ??
      (steppers.length >= 2 ? steppers[1] : null);
    if (!sizeStepper) return;

    const text = sizeStepper.textContent || '';
    const isDisabled =
      text.includes('--') ||
      text.includes('—') ||
      text.includes('–') ||
      sizeStepper.className.includes('disabled') ||
      Boolean(sizeStepper.querySelector('[disabled], [class*="disabled"]'));
    if (!isDisabled) return;

    sizeStepper.setAttribute('data-se-hidden-size', '1');
    sizeStepper.style.display = 'none';

    const wrapper = document.createElement('div');
    wrapper.className = 'se-ass-size-stepper';
    Object.assign(wrapper.style, {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      marginTop: '6px',
      marginBottom: '10px',
      width: '100%',
    });

    const label = document.createElement('div');
    label.textContent = 'Size (ASS)';
    Object.assign(label.style, {
      fontSize: '13px',
      fontWeight: '600',
      color: 'rgba(243, 245, 248, 0.88)',
    });

    const bar = document.createElement('div');
    Object.assign(bar.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: '42px',
      borderRadius: '10px',
      background: '#12161f',
      border: '1px solid rgba(255, 255, 255, 0.14)',
      padding: '0 6px',
      userSelect: 'none',
    });

    const makeBtn = (symbol: string, title: string, delta: number): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = symbol;
      btn.title = title;
      Object.assign(btn.style, {
        width: '32px',
        height: '32px',
        borderRadius: '6px',
        border: 'none',
        background: '#181d29',
        color: '#f3f5f8',
        fontSize: '18px',
        fontWeight: '600',
        lineHeight: '1',
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      });
      btn.addEventListener('mouseenter', () => {
        btn.style.background = '#f59e0b';
        btn.style.color = '#111318';
      });
      btn.addEventListener('mouseleave', () => {
        btn.style.background = '#181d29';
        btn.style.color = '#f3f5f8';
      });
      btn.addEventListener('mousedown', (e) => e.stopPropagation());
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.setAssFontSizePercent(this.assFontSizePercent + delta);
      });
      return btn;
    };

    const valSpan = document.createElement('button');
    valSpan.type = 'button';
    valSpan.className = 'se-ass-size-val';
    valSpan.title = 'Click to reset to 100%';
    valSpan.textContent = `${this.assFontSizePercent}%`;
    Object.assign(valSpan.style, {
      border: 'none',
      background: 'transparent',
      color: '#ffffff',
      fontSize: '14px',
      fontWeight: '600',
      cursor: 'pointer',
      padding: '4px 10px',
    });
    valSpan.addEventListener('mousedown', (e) => e.stopPropagation());
    valSpan.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.setAssFontSizePercent(100);
    });

    bar.appendChild(makeBtn('−', 'Decrease ASS subtitle size', -10));
    bar.appendChild(valSpan);
    bar.appendChild(makeBtn('+', 'Increase ASS subtitle size', 10));

    wrapper.appendChild(label);
    wrapper.appendChild(bar);
    sizeStepper.parentElement?.insertBefore(wrapper, sizeStepper.nextSibling);
  }

  updateSettings(next: AppSettings): void {
    this.settings = next;
    const nextEnabled = next.subtitles.fixOverlapsAndPosition;
    const nextSize = next.subtitles.assFontSizePercent;

    if (nextEnabled !== this.enabled) {
      this.enabled = nextEnabled;
      this.syncCueBidiStyle();
      this.reapplyAllVideos();
    }

    if (nextSize !== this.assFontSizePercent) {
      this.assFontSizePercent = nextSize;
      this.pushAssSizeToActiveWorker();
      this.syncNativeSizeMenuOverlay();
    }

    this.applyStylePresetCss(next.subtitles.stylePreset);
  }

  private syncCueBidiStyle(): void {
    if (this.enabled) {
      if (!this.styleEl && document.head) {
        this.styleEl = document.createElement('style');
        this.styleEl.id = 'se-subtitle-bidi-fix';
        // Fixes RTL (Arabic/Hebrew) punctuation direction while keeping LTR lines intact
        this.styleEl.textContent = `
          video::cue {
            unicode-bidi: plaintext !important;
            line-height: 1.32 !important;
          }
        `;
        document.head.appendChild(this.styleEl);
      }
    } else if (this.styleEl) {
      this.styleEl.remove();
      this.styleEl = null;
    }
  }

  resetForNewMedia(): void {
    this.mediaGeneration++;
    this.invalidateVideoControllerCache();
    this.lastCapturedExternalSubText = null;
    this.lastCapturedExternalSubUrl = null;
    this.capturedAddonSubtitles.clear();
    this.capturedSubUrlById.clear();
    this.externalSubDelaySec = 0;
    this.delayAppliedViaStremio = false;
    this.hasRetimedMpvSub = false;
    this.applyDelayToStremioVideo(0);
    this.activeAssWorker = null;
    this.lastRawAssContent = null;
    this.lastSyncStatusLabel = '';
    this.lastSyncStatusColor = '#86efac';
    this.removeFloatingSubToolbar();
  }

  getEmbeddedTrackCount(): number {
    const ctrl = this.findStremioVideoController();
    const rawEmbedded =
      Array.isArray(ctrl.state?.subtitlesTracks) && ctrl.state.subtitlesTracks.length > 0
        ? ctrl.state.subtitlesTracks
        : ctrl.subtitlesTracks;
    if (!Array.isArray(rawEmbedded)) return 0;
    return rawEmbedded.filter((t) => isRealEmbeddedSubtitleTrack(t)).length;
  }

  getAvailableSubtitleTracks(): SubtitleTrackCandidate[] {
    const ctrl = this.findStremioVideoController();
    const state = ctrl.state;

    const pickText = (...vals: unknown[]): string | undefined => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim().length > 0) return v.trim();
      }
      return undefined;
    };

    const pickHttpUrl = (...vals: unknown[]): string | undefined => {
      for (const v of vals) {
        if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) return v.trim();
      }
      return undefined;
    };

    const result: SubtitleTrackCandidate[] = [];
    const seenExternalIds = new Set<string>();
    const seenExternalUrls = new Set<string>();

    const embedded =
      Array.isArray(state?.subtitlesTracks) && state.subtitlesTracks.length > 0
        ? state.subtitlesTracks
        : ctrl.subtitlesTracks;
    if (Array.isArray(embedded)) {
      for (const raw of embedded) {
        if (!isRealEmbeddedSubtitleTrack(raw)) continue;
        const r = raw as Record<string, unknown>;
        const id = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id) : '';
        if (!id) continue;
        const label = pickText(r.label, r.title, r.name);
        const codec = typeof r.codec === 'string' ? r.codec : undefined;
        const rawLang = typeof r.lang === 'string' ? r.lang : undefined;
        const lang = normalizeSubtitleLanguageCode(rawLang, label);
        result.push({
          id,
          kind: 'embedded',
          lang,
          label,
          origin: typeof r.origin === 'string' && r.origin.trim() ? r.origin : 'Embedded',
          codec,
          isAss:
            /\bass\b|\bssa\b/i.test(codec ?? '') ||
            /\bass\b/i.test(label ?? '') ||
            Boolean(r.embedded && r.isAss),
        });
      }
    }

    const extra = Array.isArray(state?.extraSubtitlesTracks) && state.extraSubtitlesTracks.length > 0
      ? state.extraSubtitlesTracks
      : ctrl.extraSubtitlesTracks;
    if (Array.isArray(extra)) {
      for (const raw of extra) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const id = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id) : '';
        if (!id) continue;
        const url = pickHttpUrl(
          r.url,
          r.fallbackUrl,
          r.src,
          this.capturedSubUrlById.get(id),
          id,
        );
        const label = pickText(r.label, r.title, r.name);
        const rawLang = typeof r.lang === 'string' ? r.lang : undefined;
        const lang = normalizeSubtitleLanguageCode(rawLang, label);
        seenExternalIds.add(id);
        if (url) seenExternalUrls.add(url);
        result.push({
          id,
          kind: 'external',
          lang,
          label,
          origin: typeof r.origin === 'string' && r.origin.trim() ? r.origin : 'External',
          url,
          isAss: Boolean(url && /\.(?:ass|ssa)(?:$|[?#])/i.test(url)),
        });
      }
    }

    // Merge live-captured /subtitles/*.json addon entries if fiber tracks were empty or omitted URLs
    for (const captured of this.capturedAddonSubtitles.values()) {
      if (seenExternalIds.has(captured.id)) continue;
      if (captured.url && seenExternalUrls.has(captured.url)) continue;
      seenExternalIds.add(captured.id);
      if (captured.url) seenExternalUrls.add(captured.url);
      result.push(captured);
    }

    return result;
  }

  hasKnownSelectionState(): boolean {
    const ctrl = this.findStremioVideoController();
    const state = ctrl.state;
    return Boolean(
      state &&
        ('selectedSubtitlesTrackId' in state || 'selectedExtraSubtitlesTrackId' in state),
    );
  }

  hasActiveExternalSubtitle(): boolean {
    const ctrl = this.findStremioVideoController();
    const selExtra = ctrl.state?.selectedExtraSubtitlesTrackId;
    return (
      (typeof selExtra === 'string' || typeof selExtra === 'number') &&
      String(selExtra).length > 0
    );
  }

  isExclusivelyEmbeddedTrackSelected(trackId: string): boolean {
    const ctrl = this.findStremioVideoController();
    const state = ctrl.state;
    if (!state) return false;
    const selEmb = state.selectedSubtitlesTrackId;
    const selExtra = state.selectedExtraSubtitlesTrackId;
    const hasExtra =
      (typeof selExtra === 'string' || typeof selExtra === 'number') &&
      String(selExtra).length > 0;
    if (hasExtra) return false;
    return embeddedTrackIdsMatch(
      typeof selEmb === 'string' || typeof selEmb === 'number' ? selEmb : null,
      trackId,
    );
  }

  getActiveSelectedSubtitleInfo(): { kind: 'embedded' | 'external'; id: string } | null {
    const ctrl = this.findStremioVideoController();
    const state = ctrl.state;
    if (!state) return null;
    if (
      (typeof state.selectedSubtitlesTrackId === 'string' ||
        typeof state.selectedSubtitlesTrackId === 'number') &&
      String(state.selectedSubtitlesTrackId).length > 0
    ) {
      return { kind: 'embedded', id: String(state.selectedSubtitlesTrackId) };
    }
    if (
      (typeof state.selectedExtraSubtitlesTrackId === 'string' ||
        typeof state.selectedExtraSubtitlesTrackId === 'number') &&
      String(state.selectedExtraSubtitlesTrackId).length > 0
    ) {
      return { kind: 'external', id: String(state.selectedExtraSubtitlesTrackId) };
    }
    return null;
  }

  getActiveSelectedSubtitleId(): string | null {
    return this.getActiveSelectedSubtitleInfo()?.id ?? null;
  }

  selectSubtitleTrack(kind: 'embedded' | 'external', trackId: string): boolean {
    const ctrl = this.findStremioVideoController();
    let applied = false;

    if (kind === 'embedded') {
      // Never dispatch an embedded track selection if no matching real embedded track exists
      const rawEmbedded =
        Array.isArray(ctrl.state?.subtitlesTracks) && ctrl.state.subtitlesTracks.length > 0
          ? ctrl.state.subtitlesTracks
          : ctrl.subtitlesTracks;
      const realEmbedded = Array.isArray(rawEmbedded)
        ? rawEmbedded.filter((t) => isRealEmbeddedSubtitleTrack(t))
        : [];
      const hasMatchingEmbedded = realEmbedded.some((t) => {
        const rec = t as Record<string, unknown>;
        return embeddedTrackIdsMatch(
          typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : null,
          trackId,
        );
      });
      if (!hasMatchingEmbedded) {
        return false;
      }

      // Already exclusively selected -> no-op (prevents duplicate Stremio toasts)
      if (this.isExclusivelyEmbeddedTrackSelected(trackId)) {
        return true;
      }

      // Prefer a single silent `dispatch` path so Stremio Web updates state + libmpv once
      // without double-firing `onSubtitlesTrackSelected`'s "Embedded subtitles loaded" toast.
      if (ctrl.dispatch) {
        try {
          if (this.hasActiveExternalSubtitle()) {
            ctrl.dispatch({ type: 'setProp', propName: 'selectedExtraSubtitlesTrackId', propValue: null });
          }
          ctrl.dispatch({ type: 'setProp', propName: 'selectedSubtitlesTrackId', propValue: trackId });
          applied = true;
        } catch {
          // Fall through to handler callbacks
        }
      }
      if (!applied && ctrl.setSelectedSubtitlesTrack) {
        try {
          if (this.hasActiveExternalSubtitle() && ctrl.setSelectedExtraSubtitlesTrack) {
            ctrl.setSelectedExtraSubtitlesTrack(null);
          }
          ctrl.setSelectedSubtitlesTrack(trackId);
          applied = true;
        } catch {
          // Fall through
        }
      }
      if (!applied && ctrl.onSubtitlesTrackSelected) {
        try {
          if (this.hasActiveExternalSubtitle() && ctrl.onExtraSubtitlesTrackSelected) {
            ctrl.onExtraSubtitlesTrackSelected(null);
          }
          ctrl.onSubtitlesTrackSelected(trackId);
          applied = true;
        } catch {
          // Non-fatal
        }
      }
      if (applied) {
        this.invalidateVideoControllerCache();
      }
      return applied;
    }

    if (ctrl.dispatch) {
      try {
        ctrl.dispatch({ type: 'setProp', propName: 'selectedSubtitlesTrackId', propValue: null });
        ctrl.dispatch({ type: 'setProp', propName: 'selectedExtraSubtitlesTrackId', propValue: trackId });
        applied = true;
      } catch {
        // Fall through
      }
    }
    if (!applied && ctrl.onExtraSubtitlesTrackSelected) {
      try {
        if (ctrl.onSubtitlesTrackSelected) {
          ctrl.onSubtitlesTrackSelected(null);
        }
        ctrl.onExtraSubtitlesTrackSelected(trackId);
        applied = true;
      } catch {
        // Fall through
      }
    }
    if (!applied && ctrl.setSelectedExtraSubtitlesTrack) {
      try {
        if (ctrl.setSelectedSubtitlesTrack) {
          ctrl.setSelectedSubtitlesTrack(null);
        }
        ctrl.setSelectedExtraSubtitlesTrack(trackId);
        applied = true;
      } catch {
        // Non-fatal
      }
    }
    if (applied) {
      this.invalidateVideoControllerCache();
    }
    return applied;
  }

  disableEmbeddedStremioSubtitle(): boolean {
    const ctrl = this.findStremioVideoController();
    if (ctrl.dispatch) {
      try {
        ctrl.dispatch({
          type: 'setProp',
          propName: 'selectedSubtitlesTrackId',
          propValue: null,
        });
        this.invalidateVideoControllerCache();
        return true;
      } catch {
        // Fallback below
      }
    }
    if (ctrl.setSelectedSubtitlesTrack) {
      try {
        ctrl.setSelectedSubtitlesTrack(null);
        this.invalidateVideoControllerCache();
        return true;
      } catch {
        // Fallback below
      }
    }
    if (ctrl.onSubtitlesTrackSelected) {
      try {
        ctrl.onSubtitlesTrackSelected(null);
        this.invalidateVideoControllerCache();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  disableExternalStremioSubtitle(): boolean {
    const ctrl = this.findStremioVideoController();
    if (ctrl.dispatch) {
      try {
        ctrl.dispatch({
          type: 'setProp',
          propName: 'selectedExtraSubtitlesTrackId',
          propValue: null,
        });
        this.invalidateVideoControllerCache();
        return true;
      } catch {
        // Fallback below
      }
    }
    if (ctrl.setSelectedExtraSubtitlesTrack) {
      try {
        ctrl.setSelectedExtraSubtitlesTrack(null);
        this.invalidateVideoControllerCache();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  setOnExternalSubtitleCaptured(cb: (text: string) => void): void {
    this.onExternalSubtitleCaptured = cb;
  }

  getHasRetimedMpvSub(): boolean {
    return this.hasRetimedMpvSub;
  }

  setHasRetimedMpvSub(active: boolean): void {
    this.hasRetimedMpvSub = active;
  }

  getExternalSubtitleDelaySec(): number {
    return this.externalSubDelaySec;
  }

  /**
   * Returns the active external subtitle text (from intercepted fetch, ASS worker, or active VTT cues)
   * so SubtitleSyncService can cross-correlate cue timestamps against the playing video.
   */
  getCapturedSubtitleText(): string | null {
    const active = this.getActiveSelectedSubtitleInfo();
    if (active?.kind === 'external') {
      const activeUrl =
        this.capturedSubUrlById.get(active.id) ||
        (/^https?:\/\//i.test(active.id) ? active.id : '');
      if (activeUrl) {
        const cached = this.capturedSubTextByUrl.get(activeUrl);
        if (cached && cached.length > 40) return cached;
      }
    }
    if (this.lastCapturedExternalSubText && this.lastCapturedExternalSubText.length > 40) {
      return this.lastCapturedExternalSubText;
    }
    if (this.lastRawAssContent && this.lastRawAssContent.length > 40) {
      return this.lastRawAssContent;
    }

    // Fallback: serialize active VTT TextTrack cues
    const lines: string[] = ['WEBVTT', ''];
    let count = 0;
    for (const video of Array.from(document.querySelectorAll('video'))) {
      for (const track of Array.from(video.textTracks || [])) {
        if (track.mode === 'disabled') continue;
        for (const cue of Array.from(track.cues || [])) {
          if (!(cue instanceof window.VTTCue)) continue;
          const orig = this.originalCueTimes.get(cue);
          const s = orig ? orig.start : cue.startTime;
          const e = orig ? orig.end : cue.endTime;
          lines.push(`${this.formatVttTime(s)} --> ${this.formatVttTime(e)}`);
          lines.push(cue.text || '.');
          lines.push('');
          count++;
        }
      }
    }
    return count >= 5 ? lines.join('\n') : null;
  }

  /**
   * Applies an exact additive offset (seconds) to active external subtitles.
   * Primary path: dispatches `extraSubtitlesDelay` (ms) directly to Stremio Web's
   * `useVideo` / `withHTMLSubtitles` controller via its React fiber so HTML SRT/VTT
   * overlays, SubtitlesOctopus ASS, libmpv external ASS, and Stremio's Delay UI all
   * stay in sync without double-shifting.
   * Fallback path: shifts HTML5 VTTCues / SubtitlesOctopus worker directly.
   */
  setExternalSubtitleDelaySec(offsetSec: number): boolean {
    const clean = Number.isFinite(offsetSec)
      ? Math.max(-120, Math.min(120, Math.round(offsetSec * 100) / 100))
      : 0;
    this.externalSubDelaySec = Object.is(clean, -0) ? 0 : clean;

    const appliedViaStremio = this.applyDelayToStremioVideo(this.externalSubDelaySec);
    this.delayAppliedViaStremio = appliedViaStremio;
    if (appliedViaStremio) {
      return true;
    }

    for (const video of Array.from(document.querySelectorAll('video'))) {
      for (const track of Array.from(video.textTracks || [])) {
        for (const cue of Array.from(track.cues || [])) {
          if (cue instanceof window.VTTCue) {
            this.captureAndShiftCueTime(cue);
          }
        }
      }
    }

    if (this.activeAssWorker && this.lastRawAssContent && this.origWorkerPostMessage) {
      try {
        const transformed = this.transformAssContent(this.lastRawAssContent);
        this.origWorkerPostMessage.call(this.activeAssWorker, {
          target: 'set-track',
          content: transformed,
        });
        this.origWorkerPostMessage.call(this.activeAssWorker, {
          target: 'video',
          currentTime: this.lastAssTimeSec,
        });
      } catch {
        // Ignore terminated worker
      }
    }
    return false;
  }

  /**
   * Reads the currently selected external subtitle URL directly from Stremio Web's
   * `useVideo()` React state (`selectedExtraSubtitlesTrackId` + `extraSubtitlesTracks`).
   */
  getActiveExternalSubtitleUrl(): string | null {
    const ctrl = this.findStremioVideoController();
    const state = ctrl.state;
    const rawSelectedId = state?.selectedExtraSubtitlesTrackId;
    const selectedId =
      typeof rawSelectedId === 'string' || typeof rawSelectedId === 'number'
        ? String(rawSelectedId).trim()
        : '';
    if (selectedId) {
      const tracks = (
        Array.isArray(state?.extraSubtitlesTracks) && state.extraSubtitlesTracks.length > 0
          ? state.extraSubtitlesTracks
          : ctrl.extraSubtitlesTracks ?? []
      ) as Array<{ id?: string | number; url?: string; fallbackUrl?: string; src?: string }>;
      const active = tracks.find((t) => t && String(t.id) === selectedId);
      const url = active?.url || active?.fallbackUrl || active?.src || this.capturedSubUrlById.get(selectedId);
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) return url;
    }
    if (this.lastCapturedExternalSubUrl && /^https?:\/\//i.test(this.lastCapturedExternalSubUrl)) {
      return this.lastCapturedExternalSubUrl;
    }
    return null;
  }

  /**
   * Locates Stremio Web's live `useVideo` / `StremioVideo` controller on the active
   * Player React fiber tree and dispatches `extraSubtitlesDelay` in milliseconds.
   */
  private applyDelayToStremioVideo(offsetSec: number): boolean {
    const delayMs = Math.round(offsetSec * 1000);
    const ctrl = this.findStremioVideoController();

    if (ctrl.onExtraSubtitlesDelayChanged) {
      try {
        ctrl.onExtraSubtitlesDelayChanged(delayMs);
        return true;
      } catch {
        // Try next handle
      }
    }
    // Note: deliberately do NOT fall back to `ctrl.setSubtitlesDelay`, which controls
    // Stremio's EMBEDDED subtitle delay (mpv `sub-delay`), not external subtitles.
    if (ctrl.dispatch) {
      try {
        ctrl.dispatch({
          type: 'setProp',
          propName: 'extraSubtitlesDelay',
          propValue: delayMs,
        });
        return true;
      } catch {
        // Failed
      }
    }
    return false;
  }

  private invalidateVideoControllerCache(): void {
    this.cachedVideoController = null;
    this.cachedVideoControllerAt = 0;
  }

  private findStremioVideoController() {
    const now = Date.now();
    if (this.cachedVideoController && now - this.cachedVideoControllerAt < 60) {
      return this.cachedVideoController;
    }
    const scanned = this.scanStremioVideoController();
    this.cachedVideoController = scanned;
    this.cachedVideoControllerAt = now;
    return scanned;
  }

  private scanStremioVideoController(): {
    onExtraSubtitlesDelayChanged?: (ms: number) => void;
    onSubtitlesTrackSelected?: (id: string | null) => void;
    onExtraSubtitlesTrackSelected?: (id: string | null) => void;
    setSubtitlesDelay?: (ms: number) => void;
    setSelectedSubtitlesTrack?: (id: string | null) => void;
    setSelectedExtraSubtitlesTrack?: (id: string | null) => void;
    dispatch?: (action: Record<string, unknown>) => void;
    state?: Record<string, unknown>;
    subtitlesTracks?: unknown[];
    extraSubtitlesTracks?: unknown[];
  } {
    const result: {
      onExtraSubtitlesDelayChanged?: (ms: number) => void;
      onSubtitlesTrackSelected?: (id: string | null) => void;
      onExtraSubtitlesTrackSelected?: (id: string | null) => void;
      setSubtitlesDelay?: (ms: number) => void;
      setSelectedSubtitlesTrack?: (id: string | null) => void;
      setSelectedExtraSubtitlesTrack?: (id: string | null) => void;
      dispatch?: (action: Record<string, unknown>) => void;
      state?: Record<string, unknown>;
      subtitlesTracks?: unknown[];
      extraSubtitlesTracks?: unknown[];
    } = {};

    const playerRoot =
      document.querySelector<HTMLElement>('[class*="player-container"]') ??
      document.querySelector<HTMLElement>('[class*="video-container"]');
    const roots = playerRoot
      ? [playerRoot]
      : [
          document.getElementById('app'),
          document.body?.firstElementChild as HTMLElement | null,
        ].filter((el): el is HTMLElement => Boolean(el));

    const getFiber = (el: HTMLElement): Record<string, unknown> | null => {
      const key = Object.keys(el).find(
        (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
      );
      return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : null;
    };

    const visited = new Set<unknown>();
    const queue: Array<Record<string, unknown>> = [];

    for (const el of roots) {
      let cur = getFiber(el);
      let climb = 0;
      const maxClimb = playerRoot ? 15 : 8;
      while (cur && climb < maxClimb) {
        if (!visited.has(cur)) {
          visited.add(cur);
          queue.push(cur);
        }
        cur = (cur.return as Record<string, unknown> | null) ?? null;
        climb++;
      }
    }

    let head = 0;
    let steps = 0;
    while (head < queue.length && steps < 3000) {
      const fiber = queue[head++];
      steps++;

      const props = fiber.memoizedProps as Record<string, unknown> | null | undefined;
      if (props) {
        if (!result.onExtraSubtitlesDelayChanged && typeof props.onExtraSubtitlesDelayChanged === 'function') {
          result.onExtraSubtitlesDelayChanged = props.onExtraSubtitlesDelayChanged as (ms: number) => void;
        }
        if (!result.onSubtitlesTrackSelected && typeof props.onSubtitlesTrackSelected === 'function') {
          result.onSubtitlesTrackSelected = props.onSubtitlesTrackSelected as (id: string | null) => void;
        }
        if (
          !result.onExtraSubtitlesTrackSelected &&
          typeof props.onExtraSubtitlesTrackSelected === 'function'
        ) {
          result.onExtraSubtitlesTrackSelected = props.onExtraSubtitlesTrackSelected as (
            id: string | null,
          ) => void;
        }
        if (
          (!result.subtitlesTracks || result.subtitlesTracks.length === 0) &&
          Array.isArray(props.subtitlesTracks) &&
          props.subtitlesTracks.length > 0
        ) {
          const realEmbedded = props.subtitlesTracks.filter((t) => isRealEmbeddedSubtitleTrack(t));
          if (realEmbedded.length > 0) {
            result.subtitlesTracks = realEmbedded;
          }
        }
        if (
          (!result.extraSubtitlesTracks || result.extraSubtitlesTracks.length === 0) &&
          Array.isArray(props.extraSubtitlesTracks) &&
          props.extraSubtitlesTracks.length > 0
        ) {
          result.extraSubtitlesTracks = props.extraSubtitlesTracks;
        }
      }

      let hook = fiber.memoizedState as Record<string, unknown> | null | undefined;
      let hookSteps = 0;
      while (hook && typeof hook === 'object' && hookSteps < 80) {
        hookSteps++;
        const val = hook.memoizedState as Record<string, unknown> | null | undefined;
        const candidate =
          val && typeof val === 'object' && 'current' in val
            ? (val.current as Record<string, unknown> | null | undefined)
            : val;

        if (candidate && typeof candidate === 'object') {
          if (
            candidate.state &&
            typeof candidate.state === 'object' &&
            ('extraSubtitlesDelay' in (candidate.state as Record<string, unknown>) ||
              'subtitlesTracks' in (candidate.state as Record<string, unknown>) ||
              'extraSubtitlesTracks' in (candidate.state as Record<string, unknown>))
          ) {
            const st = candidate.state as Record<string, unknown>;
            if (typeof candidate.setSubtitlesDelay === 'function') {
              result.setSubtitlesDelay = candidate.setSubtitlesDelay as (ms: number) => void;
            }
            const setSubFn =
              typeof candidate.setSelectedSubtitlesTrack === 'function'
                ? candidate.setSelectedSubtitlesTrack
                : typeof candidate.setSubtitlesTrack === 'function'
                  ? candidate.setSubtitlesTrack
                  : null;
            if (setSubFn && !result.setSelectedSubtitlesTrack) {
              result.setSelectedSubtitlesTrack = setSubFn as (id: string | null) => void;
            }
            const setExtraFn =
              typeof candidate.setSelectedExtraSubtitlesTrack === 'function'
                ? candidate.setSelectedExtraSubtitlesTrack
                : typeof candidate.setExtraSubtitlesTrack === 'function'
                  ? candidate.setExtraSubtitlesTrack
                  : null;
            if (setExtraFn && !result.setSelectedExtraSubtitlesTrack) {
              result.setSelectedExtraSubtitlesTrack = setExtraFn as (id: string | null) => void;
            }
            const prevHasSelection = Boolean(
              result.state &&
                ('selectedSubtitlesTrackId' in result.state ||
                  'selectedExtraSubtitlesTrackId' in result.state),
            );
            const nextHasSelection =
              'selectedSubtitlesTrackId' in st || 'selectedExtraSubtitlesTrackId' in st;
            const prevHasEmbedded =
              Array.isArray(result.state?.subtitlesTracks) &&
              (result.state?.subtitlesTracks as unknown[]).some((t) =>
                isRealEmbeddedSubtitleTrack(t),
              );
            const nextRealEmbedded = Array.isArray(st.subtitlesTracks)
              ? st.subtitlesTracks.filter((t) => isRealEmbeddedSubtitleTrack(t))
              : [];
            if (
              !result.state ||
              (!prevHasSelection && nextHasSelection) ||
              (nextHasSelection && !prevHasEmbedded && nextRealEmbedded.length > 0)
            ) {
              result.state = st;
            }
            if (
              (!result.subtitlesTracks || result.subtitlesTracks.length === 0) &&
              nextRealEmbedded.length > 0
            ) {
              result.subtitlesTracks = nextRealEmbedded;
            }
            if (
              (!result.extraSubtitlesTracks || result.extraSubtitlesTracks.length === 0) &&
              Array.isArray(st.extraSubtitlesTracks) &&
              st.extraSubtitlesTracks.length > 0
            ) {
              result.extraSubtitlesTracks = st.extraSubtitlesTracks;
            }
          }

          if (
            !result.dispatch &&
            typeof candidate.dispatch === 'function' &&
            typeof candidate.on === 'function' &&
            typeof candidate.destroy === 'function'
          ) {
            result.dispatch = candidate.dispatch as (action: Record<string, unknown>) => void;
          }
        }
        hook = hook.next as Record<string, unknown> | null | undefined;
      }

      if (
        result.state &&
        result.dispatch &&
        result.subtitlesTracks &&
        result.subtitlesTracks.length > 0 &&
        result.extraSubtitlesTracks &&
        result.extraSubtitlesTracks.length > 0 &&
        (result.onSubtitlesTrackSelected || result.setSelectedSubtitlesTrack || result.setSubtitlesDelay)
      ) {
        return result;
      }

      const child = fiber.child as Record<string, unknown> | null | undefined;
      if (child && !visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
      const sibling = fiber.sibling as Record<string, unknown> | null | undefined;
      if (sibling && !visited.has(sibling)) {
        visited.add(sibling);
        queue.push(sibling);
      }
    }

    return result;
  }

  private formatVttTime(sec: number): string {
    const totalMs = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(totalMs / 3_600_000);
    const m = Math.floor((totalMs % 3_600_000) / 60_000);
    const s = Math.floor((totalMs % 60_000) / 1000);
    const ms = totalMs % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  private formatAssTime(sec: number): string {
    const totalCs = Math.max(0, Math.round(sec * 100));
    const h = Math.floor(totalCs / 360_000);
    const m = Math.floor((totalCs % 360_000) / 6000);
    const s = Math.floor((totalCs % 6000) / 100);
    const cs = totalCs % 100;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  }

  private parseAssTime(raw: string): number | null {
    const parts = raw.trim().split(':');
    if (parts.length !== 3) return null;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    return Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)
      ? h * 3600 + m * 60 + s
      : null;
  }

  private shiftAssContentTimestamps(assContent: string, offsetSec: number): string {
    if (offsetSec === 0) return assContent;
    return assContent
      .split(/\r?\n/)
      .map((line) => {
        if (!/^\s*Dialogue\s*:/i.test(line)) return line;
        const prefixIdx = line.indexOf(':');
        const fields = line.slice(prefixIdx + 1).split(',');
        if (fields.length < 10) return line;
        const s = this.parseAssTime(fields[1]);
        const e = this.parseAssTime(fields[2]);
        if (s === null || e === null) return line;
        const nextStart = Math.max(0, s + offsetSec);
        const nextEnd = Math.max(nextStart + 0.05, e + offsetSec);
        fields[1] = this.formatAssTime(nextStart);
        fields[2] = this.formatAssTime(nextEnd);
        return `${line.slice(0, prefixIdx + 1)}${fields.join(',')}`;
      })
      .join('\n');
  }

  private captureAndShiftCueTime(cue: VTTCue): void {
    let orig = this.originalCueTimes.get(cue);
    if (!orig) {
      orig = { start: cue.startTime, end: cue.endTime };
      this.originalCueTimes.set(cue, orig);
    }
    if (this.externalSubDelaySec === 0 && cue.startTime === orig.start && cue.endTime === orig.end) {
      return;
    }
    try {
      const nextStart = Math.max(0, orig.start + this.externalSubDelaySec);
      const nextEnd = Math.max(nextStart + 0.05, orig.end + this.externalSubDelaySec);
      cue.startTime = nextStart;
      cue.endTime = nextEnd;
    } catch {
      // Ignore invalid cue state
    }
  }

  private inferOriginFromAddonUrl(rawUrl: string): string {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (host.includes('subsource')) return 'SubSource';
      if (host.includes('subdl')) return 'SubDL';
      if (host.includes('opensubtitles')) return 'OpenSubtitles';
      if (host.includes('subhero')) return 'SubHero';
      if (host.includes('wyzie')) return 'Wyzie';
      if (host.includes('yify')) return 'YIFY Subtitles';
      if (host.includes('gestdown') || host.includes('addic7ed')) return 'Addic7ed';
      const cleaned = host.replace(/^www\./, '').split('.')[0] ?? '';
      return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : 'External';
    } catch {
      return 'External';
    }
  }

  private installExternalSubtitleCaptureHook(): void {
    if (typeof window.fetch !== 'function') return;
    const origFetch = window.fetch.bind(window);
    const fixer = this;

    window.fetch = (async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const fetchGen = fixer.mediaGeneration;
      const res = await origFetch(input, init);
      try {
        if (fetchGen !== fixer.mediaGeneration) return res;
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const ct = (res.headers.get('content-type') || '').toLowerCase();

        // 1. Capture Stremio subtitle addon JSON catalogs (/subtitles/<type>/<id>*.json)
        const looksLikeSubCatalog =
          res.ok &&
          /\/subtitles\/[^/]+\/[^/]+/i.test(url) &&
          !url.includes('/subtitles.vtt') &&
          (ct.includes('json') || /\.json(?:$|[?#])/i.test(url));
        if (looksLikeSubCatalog) {
          void res
            .clone()
            .json()
            .then((data: unknown) => {
              if (fetchGen !== fixer.mediaGeneration) return;
              if (!data || typeof data !== 'object' || !Array.isArray((data as { subtitles?: unknown }).subtitles)) {
                return;
              }
              const list = (data as { subtitles: Array<Record<string, unknown>> }).subtitles;
              const origin = fixer.inferOriginFromAddonUrl(url);
              for (let i = 0; i < list.length; i++) {
                const item = list[i];
                if (!item || typeof item !== 'object') continue;
                const subUrl =
                  typeof item.url === 'string' && /^https?:\/\//i.test(item.url.trim())
                    ? item.url.trim()
                    : '';
                if (!subUrl) continue;
                const id =
                  typeof item.id === 'string' && item.id.trim()
                    ? item.id.trim()
                    : typeof item.id === 'number'
                      ? String(item.id)
                      : subUrl;
                const label =
                  typeof item.label === 'string' && item.label.trim()
                    ? item.label.trim()
                    : typeof item.title === 'string' && item.title.trim()
                      ? item.title.trim()
                      : undefined;
                const rawLang = typeof item.lang === 'string' ? item.lang : undefined;
                const lang = normalizeSubtitleLanguageCode(rawLang, label);
                fixer.capturedSubUrlById.set(id, subUrl);
                if (!fixer.capturedAddonSubtitles.has(subUrl)) {
                  fixer.capturedAddonSubtitles.set(subUrl, {
                    id,
                    kind: 'external',
                    lang,
                    label,
                    origin,
                    url: subUrl,
                    isAss: /\.(?:ass|ssa)(?:$|[?#])/i.test(subUrl),
                  });
                }
              }
            })
            .catch(() => {});
        }

        // 2. Capture active external subtitle file text (.srt / .vtt / .ass)
        const looksLikeSub =
          /\/subtitles\.vtt\b/i.test(url) ||
          /\.(?:vtt|srt|ass|ssa)(?:$|[?#])/i.test(url) ||
          ct.includes('text/vtt') ||
          ct.includes('x-subrip') ||
          ct.includes('text/x-ssa') ||
          (ct.includes('text/plain') && /sub|caption/i.test(url));
        if (looksLikeSub && res.ok) {
          void res
            .clone()
            .text()
            .then((text) => {
              if (fetchGen !== fixer.mediaGeneration) return;
              const cueHits = text ? (text.match(/-->|^\s*Dialogue\s*:/gim)?.length ?? 0) : 0;
              if (!text || cueHits < 5) return;

              let resolvedUrl = url;
              if (/^https?:\/\//i.test(url)) {
                // Unwrap local Stremio subtitles.vtt?from=... proxy URL when present
                try {
                  const parsed = new URL(url);
                  const origFrom = parsed.searchParams.get('from');
                  resolvedUrl = origFrom && /^https?:\/\//i.test(origFrom) ? origFrom : url;
                } catch {
                  resolvedUrl = url;
                }
              }

              // Always store in bounded URL-keyed cache so switching to this track later resolves immediately
              fixer.capturedSubTextByUrl.set(resolvedUrl, text);
              if (fixer.capturedSubTextByUrl.size > 20) {
                const oldest = fixer.capturedSubTextByUrl.keys().next().value;
                if (oldest !== undefined) fixer.capturedSubTextByUrl.delete(oldest);
              }

              // Do not clobber active embedded/retimed state or manual external delay on background prefetches
              if (fixer.hasRetimedMpvSub) return;
              const activeInfo = fixer.getActiveSelectedSubtitleInfo();
              if (activeInfo?.kind === 'embedded') return;

              if (activeInfo?.kind === 'external') {
                const activeUrl =
                  fixer.capturedSubUrlById.get(activeInfo.id) ||
                  (/^https?:\/\//i.test(activeInfo.id) ? activeInfo.id : '');
                const matchesActive =
                  !activeUrl ||
                  activeUrl === resolvedUrl ||
                  activeUrl === url ||
                  url.includes(encodeURIComponent(activeUrl));
                if (!matchesActive) return;
              }

              const isDifferentTrack =
                Boolean(fixer.lastCapturedExternalSubUrl) &&
                fixer.lastCapturedExternalSubUrl !== resolvedUrl;
              fixer.lastCapturedExternalSubText = text;
              if (/^https?:\/\//i.test(resolvedUrl)) {
                fixer.lastCapturedExternalSubUrl = resolvedUrl;
              }
              if (isDifferentTrack || activeInfo?.kind === 'external') {
                fixer.externalSubDelaySec = 0;
              }
              fixer.onExternalSubtitleCaptured?.(text);
            })
            .catch(() => {});
        }
      } catch {
        // Never break Stremio fetch
      }
      return res;
    }) as typeof window.fetch;
  }

  private captureOriginalMetadata(cue: VTTCue): OriginalCueMetadata {
    const existing = this.originalMeta.get(cue);
    if (existing) return existing;

    const origLine = (this.origLineDesc?.get?.call(cue) ?? cue.line) as number | 'auto';
    const origSnap = Boolean(this.origSnapDesc?.get?.call(cue) ?? cue.snapToLines);
    const origPos = (this.origPosDesc?.get?.call(cue) ?? cue.position) as number | 'auto';
    const origAlign = (this.origAlignDesc?.get?.call(cue) ?? cue.align) as CueAlign | undefined;

    const parsedAss = parseAssPositionTag(cue.text || '');
    if (parsedAss.cleanedText !== cue.text) {
      try {
        cue.text = parsedAss.cleanedText;
      } catch {
        // Ignore read-only text errors
      }
    }

    const meta: OriginalCueMetadata = {
      line: origLine,
      snapToLines: origSnap,
      position: origPos,
      align: origAlign,
      assZone: parsedAss.zone,
      assAlign: parsedAss.align,
      assLinePercent: parsedAss.linePercent,
      assPosPercent: parsedAss.posPercent,
    };

    this.originalMeta.set(cue, meta);
    return meta;
  }

  private applyCleanLayout(cue: VTTCue, offsetPercent: number): void {
    const meta = this.captureOriginalMetadata(cue);
    const layout = computeCueLayout(meta, offsetPercent);

    try {
      this.origSnapDesc?.set?.call(cue, layout.snapToLines);
      this.origLineDesc?.set?.call(cue, layout.line);
      if (layout.position !== undefined && this.origPosDesc?.set) {
        this.origPosDesc.set.call(cue, layout.position);
      }
      if (layout.align !== undefined && this.origAlignDesc?.set) {
        this.origAlignDesc.set.call(cue, layout.align);
      }
    } catch {
      // Ignore invalid cue state writes
    }
  }

  private reapplyAllVideos(): void {
    const videos = Array.from(document.querySelectorAll('video'));
    for (const video of videos) {
      const tracks = Array.from(video.textTracks || []);
      for (const track of tracks) {
        const cues = Array.from(track.cues || []);
        for (const cue of cues) {
          if (!(cue instanceof window.VTTCue)) continue;
          if (this.enabled) {
            this.applyCleanLayout(cue, this.lastOffsetPercent);
          } else {
            try {
              this.origSnapDesc?.set?.call(cue, false);
              this.origLineDesc?.set?.call(cue, 100 - this.lastOffsetPercent);
            } catch {
              // Ignore
            }
          }
        }
      }
    }
  }
}
