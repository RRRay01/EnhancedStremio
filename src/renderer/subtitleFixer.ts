import {
  computeCueLayout,
  parseAssPositionTag,
  scaleAssFontSizes,
  type CueAlign,
  type OriginalCueMetadata,
} from '../shared/subtitleLogic';
import { getSubtitlePreset, SUBTITLE_PRESET_LIST } from '../shared/subtitlePresets';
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
  private externalSubDelaySec = 0;
  private onExternalSubtitleCaptured?: (text: string) => void;
  private onRequestAutoSync?: () => Promise<{ ok: boolean; label: string }>;
  private onRequestCycleNextSub?: () => void;
  private onToggleTop5Picker?: () => void;
  private onToggleTapToSync?: () => void;
  private onSubtitleMenuRendered?: (menuRoot: Element) => void;
  private lastSyncStatusLabel = '';
  private sizeMenuSyncTimer: number | null = null;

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
          fixer.captureAndShiftCueTime(cue);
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
          if (fixer.assFontSizePercent !== 100 || fixer.externalSubDelaySec !== 0) {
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
          if (fixer.assFontSizePercent !== 100 || fixer.externalSubDelaySec !== 0) {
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
    return this.externalSubDelaySec !== 0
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

  /**
   * When the user opens Stremio's native Subtitles Settings menu while an ASS track is active,
   * replaces the disabled `Size` (`-  --  +`) stepper with an interactive `- 100% +` control
   * that live-resizes the active ASS subtitles immediately.
   */
  private installNativeSizeMenuPatcher(): void {
    const scheduleSync = () => {
      if (this.sizeMenuSyncTimer !== null) {
        window.clearTimeout(this.sizeMenuSyncTimer);
      }
      this.sizeMenuSyncTimer = window.setTimeout(() => {
        this.sizeMenuSyncTimer = null;
        this.syncNativeSizeMenuOverlay();
      }, 100);
    };
    window.addEventListener('click', scheduleSync, true);
    window.addEventListener('keyup', scheduleSync, true);
    window.addEventListener('resize', scheduleSync);
  }

  setSubtitleMenuCallbacks(callbacks: {
    onRequestAutoSync?: () => Promise<{ ok: boolean; label: string }>;
    onRequestCycleNextSub?: () => void;
    onToggleTop5Picker?: () => void;
    onToggleTapToSync?: () => void;
    onSubtitleMenuRendered?: (menuRoot: Element) => void;
  }): void {
    this.onRequestAutoSync = callbacks.onRequestAutoSync;
    this.onRequestCycleNextSub = callbacks.onRequestCycleNextSub;
    this.onToggleTop5Picker = callbacks.onToggleTop5Picker;
    this.onToggleTapToSync = callbacks.onToggleTapToSync;
    this.onSubtitleMenuRendered = callbacks.onSubtitleMenuRendered;
  }

  private async loadBundledFonts(): Promise<void> {
    if (this.bundledFontsLoaded || !this.bridge || typeof FontFace === 'undefined') return;
    this.bundledFontsLoaded = true;
    try {
      const fonts = await this.bridge.getBundledFonts();
      for (const f of fonts) {
        if (!f.bytes || f.bytes.byteLength === 0) continue;
        const copy = new Uint8Array(f.bytes);
        const face = new FontFace(f.family, copy.buffer, { weight: '400 800', style: 'normal' });
        await face.load();
        document.fonts.add(face);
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
    if (!this.presetStyleEl && document.head) {
      this.presetStyleEl = document.createElement('style');
      this.presetStyleEl.id = 'se-subtitle-preset-style';
      document.head.appendChild(this.presetStyleEl);
    }
    if (this.presetStyleEl) {
      this.presetStyleEl.textContent = css;
    }
  }

  private injectEnhancedSubtitlesControls(settingsContainer: HTMLElement): void {
    const menuRoot =
      settingsContainer.closest<HTMLElement>('[class*="subtitles-menu-container"]') ??
      settingsContainer.parentElement ??
      settingsContainer;
    this.onSubtitleMenuRendered?.(menuRoot);

    const rect = menuRoot.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 60) {
      this.removeFloatingSubToolbar();
      return;
    }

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
        gap: '6px',
        padding: '10px 14px',
        borderRadius: '12px',
        background: 'rgba(15, 13, 27, 0.96)',
        border: '1px solid rgba(167, 139, 250, 0.35)',
        boxShadow: '0 10px 28px rgba(0, 0, 0, 0.55)',
        backdropFilter: 'blur(12px)',
        fontFamily: '"Segoe UI", system-ui, -apple-system, sans-serif',
        boxSizing: 'border-box',
      });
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
      title.textContent = '✦ Enhanced Subtitles';
      Object.assign(title.style, {
        fontSize: '12px',
        fontWeight: '700',
        color: '#c4b5fd',
        letterSpacing: '0.02em',
        marginRight: '4px',
        whiteSpace: 'nowrap',
      });

      const controls = document.createElement('div');
      Object.assign(controls.style, {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        flexWrap: 'wrap',
        flex: '1 1 auto',
        justifyContent: 'flex-end',
      });

      const makeActionBtn = (label: string, primary = false): HTMLButtonElement => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        Object.assign(btn.style, {
          padding: '6px 12px',
          borderRadius: '8px',
          border: primary
            ? '1px solid rgba(167, 139, 250, 0.65)'
            : '1px solid rgba(255, 255, 255, 0.16)',
          background: primary ? 'rgba(123, 91, 245, 0.45)' : 'rgba(255, 255, 255, 0.08)',
          color: '#ffffff',
          fontSize: '12px',
          fontWeight: '600',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        });
        btn.addEventListener('mouseenter', () => {
          btn.style.background = primary ? 'rgba(123, 91, 245, 0.68)' : 'rgba(255, 255, 255, 0.16)';
        });
        btn.addEventListener('mouseleave', () => {
          btn.style.background = primary ? 'rgba(123, 91, 245, 0.45)' : 'rgba(255, 255, 255, 0.08)';
        });
        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        return btn;
      };

      const top5Btn = makeActionBtn('★ Top 5');
      const syncBtn = makeActionBtn('⚡ Auto-Sync', true);
      const tapBtn = makeActionBtn('🎯 Spoken Now');
      tapBtn.title = 'Tap-to-Sync (Shift+S)';
      const nextBtn = makeActionBtn('Next (V)');

      const select = document.createElement('select');
      select.className = 'se-preset-select';
      select.title = 'Subtitle Style Preset';
      Object.assign(select.style, {
        padding: '6px 10px',
        borderRadius: '8px',
        border: '1px solid rgba(255, 255, 255, 0.18)',
        background: '#19162d',
        color: '#ffffff',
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
        color: '#86efac',
        display: this.lastSyncStatusLabel ? 'block' : 'none',
      });
      statusEl.textContent = this.lastSyncStatusLabel;

      syncBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!this.onRequestAutoSync) return;
        syncBtn.disabled = true;
        syncBtn.textContent = 'Syncing…';
        statusEl.style.display = 'block';
        statusEl.style.color = '#fde68a';
        statusEl.textContent = 'Analyzing audio & subtitle cues…';
        void this.onRequestAutoSync()
          .then((res) => {
            this.lastSyncStatusLabel = res.label;
            statusEl.textContent = res.label;
            statusEl.style.color = res.ok ? '#86efac' : '#fca5a5';
          })
          .finally(() => {
            syncBtn.disabled = false;
            syncBtn.textContent = '⚡ Auto-Sync';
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

    // Position flush directly above Stremio's Subtitles popup with zero overlap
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
      statusEl.style.display = this.lastSyncStatusLabel ? 'block' : 'none';
    }
  }

  private removeFloatingSubToolbar(): void {
    document.getElementById('se-inline-sub-toolbar')?.remove();
  }

  private syncNativeSizeMenuOverlay(): void {
    const settingsContainer = document.querySelector<HTMLElement>(
      '[class*="subtitles-settings-container"]',
    );
    if (!settingsContainer) {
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

    // Locate the disabled Size stepper inside Stremio's Subtitles Settings panel
    const steppers = Array.from(settingsContainer.querySelectorAll<HTMLElement>('[class*="stepper"]'));
    const sizeStepper =
      steppers.find((el) => /\bsize\b/i.test(el.textContent || '')) ??
      (steppers.length >= 2 ? steppers[1] : null);
    if (!sizeStepper) return;

    // Only patch if Stremio's own Size stepper is currently disabled (`--`, `—`, or disabled class/attr)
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
      fontWeight: '500',
      color: 'rgba(255, 255, 255, 0.85)',
    });

    const bar = document.createElement('div');
    Object.assign(bar.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: '44px',
      borderRadius: '999px',
      background: 'rgba(255, 255, 255, 0.08)',
      border: '1px solid rgba(167, 139, 250, 0.45)',
      padding: '0 6px',
      userSelect: 'none',
    });

    const makeBtn = (symbol: string, title: string, delta: number): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = symbol;
      btn.title = title;
      Object.assign(btn.style, {
        width: '34px',
        height: '34px',
        borderRadius: '50%',
        border: 'none',
        background: 'rgba(255, 255, 255, 0.1)',
        color: '#ffffff',
        fontSize: '18px',
        fontWeight: '600',
        lineHeight: '1',
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      });
      btn.addEventListener('mouseenter', () => {
        btn.style.background = 'rgba(123, 91, 245, 0.85)';
      });
      btn.addEventListener('mouseleave', () => {
        btn.style.background = 'rgba(255, 255, 255, 0.1)';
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
    this.lastCapturedExternalSubText = null;
    this.externalSubDelaySec = 0;
    this.activeAssWorker = null;
    this.lastRawAssContent = null;
    this.lastSyncStatusLabel = '';
    this.removeFloatingSubToolbar();
  }

  getAvailableSubtitleTracks(): SubtitleTrackCandidate[] {
    const ctrl = this.findStremioVideoController();
    const state = ctrl.state;
    if (!state) return [];

    const result: SubtitleTrackCandidate[] = [];
    const embedded = state.subtitlesTracks;
    if (Array.isArray(embedded)) {
      for (const raw of embedded) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const id = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id) : '';
        if (!id) continue;
        const label = typeof r.label === 'string' ? r.label : undefined;
        const codec = typeof r.codec === 'string' ? r.codec : undefined;
        result.push({
          id,
          kind: 'embedded',
          lang: typeof r.lang === 'string' ? r.lang : 'und',
          label,
          origin: typeof r.origin === 'string' ? r.origin : 'Embedded',
          codec,
          isAss:
            /\bass\b|\bssa\b/i.test(codec ?? '') ||
            /\bass\b/i.test(label ?? '') ||
            Boolean(r.embedded && r.isAss),
        });
      }
    }

    const extra = state.extraSubtitlesTracks;
    if (Array.isArray(extra)) {
      for (const raw of extra) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const id = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id) : '';
        if (!id) continue;
        const url = typeof r.url === 'string' ? r.url : undefined;
        result.push({
          id,
          kind: 'external',
          lang: typeof r.lang === 'string' ? r.lang : 'und',
          label: typeof r.label === 'string' ? r.label : undefined,
          origin: typeof r.origin === 'string' ? r.origin : 'External',
          url,
          isAss: Boolean(url && /\.(?:ass|ssa)(?:$|[?#])/i.test(url)),
        });
      }
    }

    return result;
  }

  getActiveSelectedSubtitleId(): string | null {
    const ctrl = this.findStremioVideoController();
    const state = ctrl.state;
    if (!state) return null;
    if (typeof state.selectedSubtitlesTrackId === 'string' && state.selectedSubtitlesTrackId) {
      return state.selectedSubtitlesTrackId;
    }
    if (
      typeof state.selectedExtraSubtitlesTrackId === 'string' &&
      state.selectedExtraSubtitlesTrackId
    ) {
      return state.selectedExtraSubtitlesTrackId;
    }
    return null;
  }

  selectSubtitleTrack(kind: 'embedded' | 'external', trackId: string): boolean {
    const ctrl = this.findStremioVideoController();
    if (ctrl.dispatch) {
      try {
        if (kind === 'embedded') {
          ctrl.dispatch({ type: 'setProp', propName: 'selectedExtraSubtitlesTrackId', propValue: null });
          ctrl.dispatch({ type: 'setProp', propName: 'selectedSubtitlesTrackId', propValue: trackId });
        } else {
          ctrl.dispatch({ type: 'setProp', propName: 'selectedSubtitlesTrackId', propValue: null });
          ctrl.dispatch({ type: 'setProp', propName: 'selectedExtraSubtitlesTrackId', propValue: trackId });
        }
        return true;
      } catch {
        // Fallback below
      }
    }
    if (kind === 'embedded' && ctrl.setSelectedSubtitlesTrack) {
      try {
        ctrl.setSelectedSubtitlesTrack(trackId);
        return true;
      } catch {
        return false;
      }
    }
    if (kind === 'external' && ctrl.setSelectedExtraSubtitlesTrack) {
      try {
        ctrl.setSelectedExtraSubtitlesTrack(trackId);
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
        return true;
      } catch {
        // Fallback below
      }
    }
    if (ctrl.setSelectedExtraSubtitlesTrack) {
      try {
        ctrl.setSelectedExtraSubtitlesTrack(null);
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

  getExternalSubtitleDelaySec(): number {
    return this.externalSubDelaySec;
  }

  /**
   * Returns the active external subtitle text (from intercepted fetch, ASS worker, or active VTT cues)
   * so SubtitleSyncService can cross-correlate cue timestamps against the playing video.
   */
  getCapturedSubtitleText(): string | null {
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
      ? Math.max(-60, Math.min(60, Math.round(offsetSec * 100) / 100))
      : 0;
    this.externalSubDelaySec = Object.is(clean, -0) ? 0 : clean;

    const appliedViaStremio = this.applyDelayToStremioVideo(this.externalSubDelaySec);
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
    if (!state) return null;
    const selectedId = state.selectedExtraSubtitlesTrackId;
    if (typeof selectedId !== 'string' || !selectedId) return null;
    const tracks = Array.isArray(state.extraSubtitlesTracks)
      ? (state.extraSubtitlesTracks as Array<{ id?: string; url?: string; fallbackUrl?: string }>)
      : [];
    const active = tracks.find((t) => t && t.id === selectedId);
    const url = active?.url || active?.fallbackUrl;
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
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
    if (ctrl.setSubtitlesDelay) {
      try {
        ctrl.setSubtitlesDelay(delayMs);
        return true;
      } catch {
        // Try next handle
      }
    }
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

  private findStremioVideoController(): {
    onExtraSubtitlesDelayChanged?: (ms: number) => void;
    setSubtitlesDelay?: (ms: number) => void;
    setSelectedSubtitlesTrack?: (id: string | null) => void;
    setSelectedExtraSubtitlesTrack?: (id: string | null) => void;
    dispatch?: (action: Record<string, unknown>) => void;
    state?: Record<string, unknown>;
  } {
    const result: {
      onExtraSubtitlesDelayChanged?: (ms: number) => void;
      setSubtitlesDelay?: (ms: number) => void;
      setSelectedSubtitlesTrack?: (id: string | null) => void;
      setSelectedExtraSubtitlesTrack?: (id: string | null) => void;
      dispatch?: (action: Record<string, unknown>) => void;
      state?: Record<string, unknown>;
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
      if (!result.onExtraSubtitlesDelayChanged && props && typeof props.onExtraSubtitlesDelayChanged === 'function') {
        result.onExtraSubtitlesDelayChanged = props.onExtraSubtitlesDelayChanged as (ms: number) => void;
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
            typeof candidate.setSubtitlesDelay === 'function' &&
            candidate.state &&
            typeof candidate.state === 'object' &&
            'extraSubtitlesDelay' in (candidate.state as Record<string, unknown>)
          ) {
            result.setSubtitlesDelay = candidate.setSubtitlesDelay as (ms: number) => void;
            if (typeof candidate.setSelectedSubtitlesTrack === 'function') {
              result.setSelectedSubtitlesTrack = candidate.setSelectedSubtitlesTrack as (
                id: string | null,
              ) => void;
            }
            if (typeof candidate.setSelectedExtraSubtitlesTrack === 'function') {
              result.setSelectedExtraSubtitlesTrack = candidate.setSelectedExtraSubtitlesTrack as (
                id: string | null,
              ) => void;
            }
            result.state = candidate.state as Record<string, unknown>;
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

      if (result.setSubtitlesDelay && result.state) {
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

  private installExternalSubtitleCaptureHook(): void {
    if (typeof window.fetch !== 'function') return;
    const origFetch = window.fetch.bind(window);
    const fixer = this;

    window.fetch = (async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const res = await origFetch(input, init);
      try {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const ct = (res.headers.get('content-type') || '').toLowerCase();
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
              const cueHits = text ? (text.match(/-->|^\s*Dialogue\s*:/gim)?.length ?? 0) : 0;
              if (text && cueHits >= 5) {
                fixer.lastCapturedExternalSubText = text;
                fixer.externalSubDelaySec = 0;
                fixer.onExternalSubtitleCaptured?.(text);
              }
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
