import {
  buildMediaEpisodeKey,
  resolveSubtitleDelayAction,
} from '../shared/subtitleDelayPolicy';
import {
  decideSubtitleAutoPick,
  rankSubtitleTracks,
  type RankedSubtitleTrack,
} from '../shared/subtitleRanker';
import { applyTransformToTime } from '../shared/subtitleRetimer';
import type {
  AnimeUpscalePreset,
  AppSettings,
  EnhancedBridgeAPI,
  MediaContext,
  SubtitleBatchVerifyResponse,
  SubtitleCueItem,
  VerifiedSubtitleCandidate,
} from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';
import { decodeStremioPlayerStreamFromHash } from './stremioHash';
import type { SubtitleFixer } from './subtitleFixer';
import { escapeHtml, SE_ICONS, UI_BASE_CSS } from './uiTheme';

const PREFS_STORAGE_KEY = 'se_sub_series_prefs_v1';
const MAX_SAVED_SERIES_PREFS = 200;

interface SeriesSubPref {
  kind: 'embedded' | 'external';
  origin?: string;
  updatedAt: number;
}

const ANIME_PRESET_CYCLE: AnimeUpscalePreset[] = ['off', 'mode_a', 'mode_aa', 'mode_b', 'mode_ca'];
const ANIME_PRESET_LABELS: Record<AnimeUpscalePreset, string> = {
  off: 'Off',
  mode_a: 'Mode A (Fast)',
  mode_aa: 'Mode A+A (Quality)',
  mode_b: 'Mode B (Soft/Deblur)',
  mode_ca: 'Mode C+A (Denoise)',
};

function formatSyncBadge(c: VerifiedSubtitleCandidate): { text: string; kind: 'ok' | 'fps' | 'shift' } {
  const pct = Math.round(c.confidence * 100);
  if (c.syncMode === 'in-sync') {
    return { text: `${pct}% In Sync`, kind: 'ok' };
  }
  if (c.syncMode === 'fps-fixed') {
    return { text: `${c.fpsLabel ?? 'FPS Fixed'} · ${pct}%`, kind: 'fps' };
  }
  if (c.syncMode === 'piecewise') {
    return { text: `Cut-Fixed · ${pct}%`, kind: 'fps' };
  }
  if (c.syncMode === 'shifted') {
    const sign = c.offsetSec >= 0 ? '+' : '';
    return { text: `${sign}${c.offsetSec.toFixed(1)}s · ${pct}%`, kind: 'shift' };
  }
  return { text: 'Preview Ready', kind: 'fps' };
}

function formatClockSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function isEditableTarget(e: KeyboardEvent): boolean {
  for (const node of e.composedPath()) {
    if (node instanceof HTMLElement) {
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable) {
        return true;
      }
    }
  }
  return false;
}

// Release metadata is decoded asynchronously via `decodeStremioPlayerStreamFromHash` (handles Stremio's zlib+base64 hashes).

/**
 * 1. Smart Auto-Pick + Batch Auto-Verify (parallel fetch top 10 external subtitles, dedup, CP1256 & FPS fix).
 * 2. Top-5 Verified Subtitle Picker Popover with live RTL Arabic preview lines & sync indicators.
 * 3. Instant Quick Sync HUD (`Shift+S` or `[` / `]` hotkeys) for live subtitle offset adjustment.
 * 4. One-key `V` subtitle cycling + per-series memory + Anime4K GPU hotkey (`Ctrl+Shift+U`).
 */
export class SubtitleAssist {
  private settings: AppSettings;
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly toastEl: HTMLDivElement;
  private readonly popoverEl: HTMLDivElement;
  private readonly tapHudEl: HTMLDivElement;
  private toastTimer: number | null = null;

  private currentMediaKey = '';
  private currentMedia: MediaContext | null = null;
  private autoPickedEmbeddedForMedia = false;
  private autoPickedExternalForMedia = false;
  private externalBatchVerifiedCount = -1;
  private userManuallySelectedSub = false;
  private readonly triedTrackIds = new Set<string>();
  private autoPickPollTimer: number | null = null;
  private readonly embeddedGuardTimers: number[] = [];
  private readonly externalGuardTimers: number[] = [];
  private activeAnimePreset: AnimeUpscalePreset = 'off';

  private batchVerifying = false;
  private batchVerifySeq = 0;
  private batchVerifyMediaKey = '';
  private cachedBatchMediaKey = '';
  private cachedBatchResult: SubtitleBatchVerifyResponse | null = null;
  private popoverOpen = false;
  private activeVerifiedTrackId = '';

  private quickSyncOpen = false;
  private currentDelaySec = 0;
  private linePickerCues: SubtitleCueItem[] = [];
  private linePickerLoading = false;
  private linePickerSeq = 0;
  private linePickerSourceKey = '';
  private linePickerWindowOffset = 0;
  private visibleLinePickerCues: SubtitleCueItem[] = [];
  private lastSyncedCueStartSec: number | null = null;
  private cachedReleaseHash = '';
  private cachedReleaseText = '';

  private onRunAutoSync?: () => Promise<void>;

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    private readonly tracker: PlaybackTracker,
    private readonly subtitleFixer: SubtitleFixer,
    initialSettings: AppSettings,
  ) {
    this.settings = initialSettings;
    this.activeAnimePreset = initialSettings.player.animeUpscalePreset;

    this.host = document.createElement('div');
    this.host.id = 'se-subtitle-assist-toast';
    Object.assign(this.host.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483645',
      pointerEvents: 'none',
    });

    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.shadow.innerHTML = `
      <style>
        ${UI_BASE_CSS}

        .toast {
          position: fixed;
          left: 24px;
          bottom: 28px;
          pointer-events: none;
          display: inline-flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px 10px;
          padding: 9px 13px;
          border-radius: var(--se-radius-md);
          background: rgba(18, 22, 31, 0.96);
          border: 1px solid var(--se-border-strong);
          box-shadow: var(--se-shadow-lg);
          color: var(--se-text);
          font-size: 12.5px;
          backdrop-filter: blur(12px);
          max-width: calc(100vw - 48px);
          opacity: 0;
          visibility: hidden;
          transform: translateY(8px);
          transition: opacity 160ms var(--se-ease), transform 180ms var(--se-ease), visibility 160ms;
        }
        .toast.visible {
          visibility: visible;
          opacity: 1;
          transform: translateY(0);
          pointer-events: auto;
        }
        .kicker {
          font-family: var(--se-font-mono);
          font-size: 11px;
          font-weight: 600;
          color: var(--se-accent-hover);
          white-space: nowrap;
          flex-shrink: 0;
        }
        .text {
          font-weight: 600;
          color: var(--se-text);
          min-width: 0;
          max-width: 300px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .btn {
          height: 28px;
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text);
          border-radius: var(--se-radius-sm);
          padding: 0 10px;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
          white-space: nowrap;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          transition: background 140ms var(--se-ease), border-color 140ms var(--se-ease);
        }
        .btn:hover:not(:disabled) {
          background: rgba(255, 255, 255, 0.12);
        }
        .btn:disabled {
          opacity: 0.48;
          cursor: wait;
        }
        .btn.primary {
          background: var(--se-accent);
          border-color: var(--se-accent);
          color: var(--se-accent-ink);
          font-weight: 700;
        }
        .btn.primary:hover:not(:disabled) {
          background: var(--se-accent-hover);
          border-color: var(--se-accent-hover);
        }

        .popover {
          position: fixed;
          right: 28px;
          bottom: 108px;
          width: 444px;
          max-width: calc(100vw - 40px);
          max-height: 70vh;
          display: flex;
          flex-direction: column;
          pointer-events: none;
          border-radius: var(--se-radius-lg);
          background: rgba(18, 22, 31, 0.97);
          border: 1px solid var(--se-border-strong);
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(14px);
          color: var(--se-text);
          overflow: hidden;
          opacity: 0;
          visibility: hidden;
          transform: translateY(10px);
          transition: opacity 170ms var(--se-ease), transform 190ms var(--se-ease), visibility 170ms;
        }
        .popover.open {
          visibility: visible;
          opacity: 1;
          transform: translateY(0);
          pointer-events: auto;
        }
        .pop-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 13px 16px;
          border-bottom: 1px solid var(--se-border);
          min-width: 0;
        }
        .pop-head > div:first-child {
          min-width: 0;
          flex: 1;
        }
        .pop-title {
          font-family: var(--se-font-display);
          font-size: 13.5px;
          font-weight: 700;
          color: var(--se-text);
          overflow-wrap: break-word;
        }
        .pop-sub {
          font-size: 11.5px;
          color: var(--se-text-muted);
          margin-top: 2px;
          overflow-wrap: break-word;
        }
        .pop-body {
          padding: 12px 16px;
          overflow-y: auto;
          overflow-x: hidden;
          display: flex;
          flex-direction: column;
        }
        .v-row {
          padding: 11px 0;
          border-top: 1px solid var(--se-border);
          display: flex;
          flex-direction: column;
          gap: 7px;
          min-width: 0;
        }
        .v-row:first-child { border-top: none; padding-top: 2px; }
        .v-row:last-child { padding-bottom: 2px; }
        .v-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          min-width: 0;
        }
        .v-name {
          font-size: 13px;
          font-weight: 600;
          color: var(--se-text);
          overflow-wrap: anywhere;
          word-break: break-word;
        }
        .v-meta {
          font-size: 11.5px;
          color: var(--se-text-muted);
          margin-top: 2px;
          font-variant-numeric: tabular-nums;
          overflow-wrap: break-word;
        }
        .v-preview-row {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 8px;
          background: var(--se-bg-canvas);
          border: 1px solid var(--se-border);
          padding: 7px 10px;
          border-radius: var(--se-radius-sm);
        }
        .v-preview-text {
          flex: 1;
          min-width: 0;
          font-family: "SE Cairo", "Cairo", var(--se-font-sans);
          font-size: 13.5px;
          font-weight: 600;
          color: var(--se-text-secondary);
          line-height: 1.5;
          unicode-bidi: plaintext;
          text-align: start;
          overflow-wrap: break-word;
          word-break: break-word;
        }
        .v-preview-ts {
          font-family: var(--se-font-mono);
          font-size: 10.5px;
          color: var(--se-text-subtle);
          white-space: nowrap;
          flex-shrink: 0;
          padding-top: 3px;
          font-variant-numeric: tabular-nums;
        }
        .pop-foot {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 10px 16px;
          border-top: 1px solid var(--se-border);
          background: rgba(12, 15, 22, 0.72);
          font-size: 11.5px;
          color: var(--se-text-muted);
        }

        .tap-hud {
          position: fixed;
          left: 50%;
          bottom: 92px;
          transform: translateX(-50%) translateY(8px);
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 10px 12px;
          border-radius: var(--se-radius-md);
          background: rgba(18, 22, 31, 0.97);
          border: 1px solid var(--se-accent-border);
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(14px);
          pointer-events: none;
          width: min(650px, calc(100vw - 32px));
          color: var(--se-text);
          opacity: 0;
          visibility: hidden;
          transition: opacity 160ms var(--se-ease), transform 180ms var(--se-ease), visibility 160ms;
        }
        .tap-hud.open {
          visibility: visible;
          opacity: 1;
          transform: translateX(-50%) translateY(0);
          pointer-events: auto;
        }
        .sync-bar {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          justify-content: center;
          gap: 6px;
        }
        .sync-label {
          font-size: 11.5px;
          font-weight: 700;
          color: var(--se-text-muted);
          margin-right: 4px;
          white-space: nowrap;
        }
        .sync-val {
          font-family: var(--se-font-mono);
          font-size: 12.5px;
          font-weight: 700;
          color: var(--se-accent-hover);
          min-width: 64px;
          text-align: center;
          padding: 0 8px;
          height: 28px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-accent-border);
          background: rgba(245, 158, 11, 0.1);
          cursor: pointer;
          font-variant-numeric: tabular-nums;
        }
        .sync-val:hover {
          background: rgba(245, 158, 11, 0.2);
        }
        .sync-sep {
          width: 1px;
          height: 18px;
          background: var(--se-border-strong);
          margin: 0 2px;
        }
        .line-picker {
          border-top: 1px solid var(--se-border);
          padding-top: 8px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .line-picker-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 11.5px;
          color: var(--se-text-muted);
        }
        .line-picker-actions {
          display: flex;
          align-items: center;
          gap: 5px;
          flex-shrink: 0;
        }
        .line-list {
          display: flex;
          flex-direction: column;
          gap: 4px;
          max-height: 210px;
          overflow-y: auto;
        }
        .line-item {
          width: 100%;
          display: flex;
          align-items: center;
          gap: 9px;
          padding: 7px 10px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border);
          background: var(--se-bg-canvas);
          color: var(--se-text);
          cursor: pointer;
          text-align: start;
          transition: background 130ms var(--se-ease), border-color 130ms var(--se-ease);
        }
        .line-item:hover {
          background: rgba(245, 158, 11, 0.12);
          border-color: var(--se-accent-border);
        }
        .line-item.synced {
          background: rgba(34, 197, 94, 0.12);
          border-color: rgba(134, 239, 172, 0.45);
        }
        .line-key {
          font-family: var(--se-font-mono);
          font-size: 11px;
          font-weight: 700;
          color: var(--se-accent-hover);
          width: 18px;
          height: 18px;
          border-radius: 4px;
          background: rgba(245, 158, 11, 0.14);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .line-ts {
          font-family: var(--se-font-mono);
          font-size: 11px;
          color: var(--se-text-subtle);
          white-space: nowrap;
          flex-shrink: 0;
          font-variant-numeric: tabular-nums;
        }
        .line-text {
          flex: 1;
          min-width: 0;
          font-family: "SE Cairo", "Cairo", var(--se-font-sans);
          font-size: 13px;
          font-weight: 600;
          color: var(--se-text);
          line-height: 1.4;
          unicode-bidi: plaintext;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .line-empty {
          font-size: 12px;
          color: var(--se-text-muted);
          padding: 8px 4px;
          text-align: center;
        }
      </style>
      <div class="toast" id="toast" role="status" aria-live="polite"></div>
      <div class="popover" id="popover" role="dialog" aria-label="Verified Subtitles"></div>
      <div class="tap-hud" id="taphud" role="dialog" aria-label="Quick Subtitle Sync"></div>
    `;
    this.toastEl = this.shadow.getElementById('toast') as HTMLDivElement;
    this.popoverEl = this.shadow.getElementById('popover') as HTMLDivElement;
    this.tapHudEl = this.shadow.getElementById('taphud') as HTMLDivElement;

    for (const box of [this.popoverEl, this.tapHudEl, this.toastEl]) {
      box.addEventListener('mousedown', (e) => e.stopPropagation());
      box.addEventListener('click', (e) => e.stopPropagation());
    }
  }

  setOnRunAutoSync(cb: () => Promise<void>): void {
    this.onRunAutoSync = cb;
  }

  mount(): void {
    document.documentElement.appendChild(this.host);

    document.addEventListener('fullscreenchange', () => {
      const target = document.fullscreenElement || document.documentElement;
      if (this.host.parentElement !== target) {
        target.appendChild(this.host);
      }
    });

    window.addEventListener('keydown', this.handleKeyDown, true);
    window.addEventListener('mousedown', this.handleOutsideMouseDown, true);
    window.addEventListener('click', this.handleNativeSubMenuClick, true);

    this.tracker.on('media', (snap) => {
      this.onMediaChanged(snap.media, snap.isPlayerRoute);
    });
    this.tracker.on('state', (snap) => {
      if (!snap.isPlayerRoute) {
        this.clearAutoPickPoll();
        this.currentMediaKey = '';
        this.closePopover();
        this.closeTapHud();
        this.clearRetimedAndResetDelay();
      }
    });
  }

  private clearRetimedAndResetDelay(): void {
    this.subtitleFixer.setHasRetimedMpvSub(false);
    this.currentDelaySec = 0;
    this.lastSyncedCueStartSec = null;
    this.subtitleFixer.setExternalSubtitleDelaySec(0);
    void this.bridge.mpvClearRetimedSub();
    void this.bridge.mpvSetSubDelay(0);
  }

  private readonly handleNativeSubMenuClick = (e: MouseEvent): void => {
    if (!this.currentMediaKey) return;
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (target.closest('#se-inline-sub-toolbar')) return;
    const subOption = target.closest(
      '[class*="subtitles-menu-container"] [class*="option"], [class*="subtitles-menu-container"] [class*="track"], [class*="subtitles-menu-container"] [class*="variant"]',
    );
    if (!subOption) return;

    const optionText = (subOption.textContent ?? '').trim();
    const isEnhancedOption = /\(enhanced\)/i.test(optionText) || /enhanced synced/i.test(optionText);
    if (isEnhancedOption) {
      // User clicked our own synced track — keep it active, do not remove it
      return;
    }

    const isOffOption = /^off$/i.test(optionText);
    const inVariantsList = Boolean(
      subOption.closest('[class*="variants"], [class*="subtitles-tracks"], [class*="track-list"]'),
    );
    const inLanguagesList = Boolean(subOption.closest('[class*="languages"]')) && !isOffOption;

    // Browsing the Languages column (e.g. clicking "العربية" to inspect variants) should NOT
    // cancel or delete the currently active Enhanced synced subtitle.
    if (inLanguagesList && !inVariantsList) {
      return;
    }

    this.userManuallySelectedSub = true;
    this.clearAutoPickPoll();
    const clickedMediaKey = this.currentMediaKey;
    const prevActiveId = this.subtitleFixer.getActiveSelectedSubtitleId();
    window.setTimeout(() => {
      if (this.currentMediaKey !== clickedMediaKey) return;
      const active = this.subtitleFixer.getActiveSelectedSubtitleInfo();
      const selectionChanged = (active?.id ?? null) !== prevActiveId;
      if (isOffOption || inVariantsList || selectionChanged || active?.kind === 'embedded') {
        if (active?.kind === 'embedded' || this.subtitleFixer.getHasRetimedMpvSub()) {
          this.clearRetimedAndResetDelay();
        }
      }
    }, 90);
  };

  private readonly handleOutsideMouseDown = (e: MouseEvent): void => {
    if (!this.popoverOpen && !this.quickSyncOpen) return;
    const path = e.composedPath();
    if (path.includes(this.host) || path.includes(this.popoverEl) || path.includes(this.tapHudEl)) {
      return;
    }
    const inlineToolbar = document.getElementById('se-inline-sub-toolbar');
    if (inlineToolbar && path.includes(inlineToolbar)) {
      return;
    }
    if (this.popoverOpen) {
      this.closePopover();
    }
  };

  updateSettings(next: AppSettings): void {
    this.settings = next;
    if (!next.player.animeUpscaleAutoForAnime) {
      this.activeAnimePreset = next.player.animeUpscalePreset;
    } else if (this.currentMedia) {
      void this.syncAnimeUpscaleForMedia(this.currentMedia);
    }
  }

  private onMediaChanged(media: MediaContext | null, isPlayerRoute: boolean): void {
    this.currentMedia = media;
    if (!media || !isPlayerRoute) {
      this.clearAutoPickPoll();
      this.currentMediaKey = '';
      this.closePopover();
      this.closeTapHud();
      return;
    }

    const episodeKey = buildMediaEpisodeKey(media);
    if (!episodeKey) return;
    const streamHash = window.location.hash || '';
    const key = `${episodeKey}|${streamHash}`;
    if (key === this.currentMediaKey) return;
    this.clearAutoPickPoll();
    this.currentMediaKey = key;
    this.autoPickedEmbeddedForMedia = false;
    this.autoPickedExternalForMedia = false;
    this.externalBatchVerifiedCount = -1;
    this.userManuallySelectedSub = false;
    this.triedTrackIds.clear();
    this.cachedBatchMediaKey = '';
    this.cachedBatchResult = null;
    this.activeVerifiedTrackId = '';
    this.linePickerCues = [];
    this.linePickerSourceKey = '';
    this.linePickerWindowOffset = 0;
    this.visibleLinePickerCues = [];
    this.closePopover();
    this.closeTapHud();
    this.clearRetimedAndResetDelay();
    this.refreshReleaseTextCache();

    void this.syncAnimeUpscaleForMedia(media);

    if (this.settings.subtitles.smartAutoPick || this.settings.subtitles.autoVerifyExternalBatch) {
      let attempts = 0;
      const runPollTick = () => {
        attempts++;
        if (
          attempts > 54 ||
          this.autoPickedEmbeddedForMedia ||
          this.userManuallySelectedSub ||
          this.currentMediaKey !== key
        ) {
          this.clearAutoPickPoll();
          return;
        }

        const allRanked = this.getAllRankedTracks();
        const externalPreferred = allRanked.filter(
          (r) => r.track.kind === 'external' && r.isPreferredLang && Boolean(r.track.url),
        );
        const embeddedLoaded = this.subtitleFixer.getEmbeddedTrackCount() > 0;
        const snap = this.tracker.getSnapshot();
        const videoReady = snap.duration > 0 || snap.firstFrameReady === true;
        const hasAddonQueryContext = Boolean(this.getMediaAddonQueryContext().videoId);
        const alreadyVerifiedExternal =
          this.batchVerifying ||
          (this.externalBatchVerifiedCount >= 0 &&
            externalPreferred.length <= this.externalBatchVerifiedCount);

        const decision = decideSubtitleAutoPick({
          ranked: allRanked,
          embeddedLoaded,
          videoReady,
          hasAddonQueryContext,
          attempts,
          alreadyPickedEmbedded: this.autoPickedEmbeddedForMedia,
          alreadyPickedExternal: this.autoPickedExternalForMedia,
          alreadyVerifiedExternal,
          smartAutoPick: this.settings.subtitles.smartAutoPick,
          autoVerifyExternalBatch: this.settings.subtitles.autoVerifyExternalBatch,
        });

        if (decision.action === 'pick-embedded') {
          this.autoPickedEmbeddedForMedia = true;
          this.clearAutoPickPoll();
          this.applyEmbeddedAutoPick(decision.track, decision.preferredCount, key);
          return;
        }

        if (decision.action === 'pick-external') {
          this.autoPickedExternalForMedia = true;
          this.applyExternalAutoPick(decision.track, decision.preferredCount, key);
          if (!embeddedLoaded && attempts < 52) {
            this.autoPickPollTimer = window.setTimeout(runPollTick, 420);
          } else {
            this.clearAutoPickPoll();
          }
          return;
        }

        if (decision.action === 'verify-external-batch') {
          const hadPrevVerify = this.externalBatchVerifiedCount >= 0;
          this.externalBatchVerifiedCount = decision.preferredExternalCount;
          void this.runBatchVerification(hadPrevVerify).then((res) => {
            if (
              this.currentMediaKey !== key ||
              this.autoPickedEmbeddedForMedia ||
              this.userManuallySelectedSub
            ) {
              return;
            }
            const winner = res?.verified[0];
            if (winner) {
              this.autoPickedExternalForMedia = true;
              void this.applyVerifiedCandidate(winner, false);
              return;
            }
            // Only fall back to an unverified external track if it actually matches the user's preferred language
            const latestPreferredExternal = this.getAllRankedTracks().filter(
              (r) => r.track.kind === 'external' && r.isPreferredLang && Boolean(r.track.url),
            );
            if (this.settings.subtitles.smartAutoPick && latestPreferredExternal.length > 0) {
              this.autoPickedExternalForMedia = true;
              this.applyExternalAutoPick(
                latestPreferredExternal[0],
                latestPreferredExternal.length,
                key,
              );
            }
          });
        }

        if (decision.action === 'done') {
          this.clearAutoPickPoll();
          return;
        }

        const delayMs = attempts <= 16 ? 170 : 420;
        this.autoPickPollTimer = window.setTimeout(runPollTick, delayMs);
      };
      this.autoPickPollTimer = window.setTimeout(runPollTick, 140);
    }
  }

  private applyExternalAutoPick(
    best: RankedSubtitleTrack,
    totalPreferredCount: number,
    mediaKey: string,
  ): void {
    let reapplyCount = 0;
    const MAX_GUARD_REAPPLIES = 2;

    const selectNow = (): boolean => {
      if (
        this.currentMediaKey !== mediaKey ||
        this.userManuallySelectedSub ||
        this.autoPickedEmbeddedForMedia
      ) {
        return false;
      }
      this.clearRetimedAndResetDelay();
      if (this.subtitleFixer.getActiveSelectedSubtitleId() === best.track.id) {
        return true;
      }
      return this.subtitleFixer.selectSubtitleTrack('external', best.track.id);
    };

    selectNow();
    this.showToast(
      'Auto Sub',
      `${best.displayLabel} (1/${totalPreferredCount})`,
      totalPreferredCount > 1,
      true,
      true,
    );

    // Guard against Stremio Web's late embedded track auto-selection (e.g. English/French)
    // overwriting our chosen preferred-language external subtitle.
    for (const guardDelay of [700, 2200, 5000]) {
      const guardTimer = window.setTimeout(() => {
        if (
          this.currentMediaKey !== mediaKey ||
          this.userManuallySelectedSub ||
          this.autoPickedEmbeddedForMedia ||
          reapplyCount >= MAX_GUARD_REAPPLIES
        ) {
          return;
        }
        const active = this.subtitleFixer.getActiveSelectedSubtitleInfo();
        const hijackedByNonPreferredEmbedded =
          active?.kind === 'embedded' && !this.isTrackPreferredLanguage('embedded', active.id);
        const clearedToNone =
          this.subtitleFixer.hasKnownSelectionState() &&
          active === null &&
          !this.subtitleFixer.getHasRetimedMpvSub();
        if (hijackedByNonPreferredEmbedded || clearedToNone) {
          reapplyCount++;
          selectNow();
        }
      }, guardDelay);
      this.externalGuardTimers.push(guardTimer);
    }
  }

  private isTrackPreferredLanguage(kind: 'embedded' | 'external', trackId: string): boolean {
    const all = this.getAllRankedTracks();
    const match = all.find((r) => r.track.kind === kind && r.track.id === trackId);
    return Boolean(match?.isPreferredLang);
  }

  private applyEmbeddedAutoPick(
    best: RankedSubtitleTrack,
    totalCount: number,
    mediaKey: string,
  ): void {
    let reapplyCount = 0;
    const MAX_GUARD_REAPPLIES = 2;

    const selectNow = (): boolean => {
      if (this.currentMediaKey !== mediaKey || this.userManuallySelectedSub) return false;
      this.clearRetimedAndResetDelay();
      if (
        this.subtitleFixer.isExclusivelyEmbeddedTrackSelected(best.track.id) &&
        !this.subtitleFixer.getHasRetimedMpvSub()
      ) {
        return true;
      }
      const ok = this.subtitleFixer.selectSubtitleTrack('embedded', best.track.id);
      if (!ok && this.settings.player.useLibmpv) {
        void this.bridge.mpvSelectEmbeddedSub(best.track.id);
      }
      return ok;
    };

    selectNow();
    this.showToast('Auto Sub', `${best.displayLabel} (1/${totalCount})`, totalCount > 1, false);

    // Guard against Stremio Web's video-ready `sid=no` reset or late-arriving external-subtitle
    // addons overwriting our embedded selection (capped at 2 retries max; cancelled immediately
    // if the user manually interacts with the subtitle menu).
    for (const guardDelay of [300, 900, 2400, 5000]) {
      const guardTimer = window.setTimeout(() => {
        if (
          this.currentMediaKey !== mediaKey ||
          this.userManuallySelectedSub ||
          reapplyCount >= MAX_GUARD_REAPPLIES
        ) {
          return;
        }
        const notSelected = !this.subtitleFixer.isExclusivelyEmbeddedTrackSelected(best.track.id);
        const externalHijacked =
          this.subtitleFixer.hasActiveExternalSubtitle() || this.subtitleFixer.getHasRetimedMpvSub();
        if (notSelected || externalHijacked) {
          reapplyCount++;
          selectNow();
        }
      }, guardDelay);
      this.embeddedGuardTimers.push(guardTimer);
    }
  }

  private clearAutoPickPoll(): void {
    if (this.autoPickPollTimer !== null) {
      clearTimeout(this.autoPickPollTimer);
      this.autoPickPollTimer = null;
    }
    while (this.embeddedGuardTimers.length > 0) {
      const id = this.embeddedGuardTimers.pop();
      if (id !== undefined) clearTimeout(id);
    }
    while (this.externalGuardTimers.length > 0) {
      const id = this.externalGuardTimers.pop();
      if (id !== undefined) clearTimeout(id);
    }
  }

  private getMediaAddonQueryContext(): { mediaType?: 'movie' | 'series'; videoId?: string } {
    const m = this.currentMedia;
    if (!m || !m.imdbId) return {};
    const mediaType = m.type === 'series' ? 'series' : 'movie';
    const videoId =
      mediaType === 'series' && typeof m.season === 'number' && typeof m.episode === 'number'
        ? `${m.imdbId}:${m.season}:${m.episode}`
        : m.imdbId;
    return { mediaType, videoId };
  }

  private async runBatchVerification(forceRefresh: boolean): Promise<SubtitleBatchVerifyResponse | null> {
    if (!forceRefresh && this.cachedBatchMediaKey === this.currentMediaKey && this.cachedBatchResult) {
      return this.cachedBatchResult;
    }
    if (this.batchVerifying && this.batchVerifyMediaKey === this.currentMediaKey) {
      return this.cachedBatchResult;
    }

    const ranked = this.getAllRankedTracks();
    const candidates = ranked
      .filter(
        (r) =>
          r.track.kind === 'external' &&
          r.isPreferredLang &&
          r.track.url &&
          /^https?:\/\//i.test(r.track.url),
      )
      .slice(0, 12)
      .map((r) => ({
        id: r.track.id,
        url: r.track.url!,
        lang: r.track.lang,
        origin: r.track.origin,
        label: r.track.label,
        releaseTags: r.tags.slice(0, 3),
      }));

    const mediaQuery = this.getMediaAddonQueryContext();
    if (candidates.length === 0 && !mediaQuery.videoId) return null;

    const targetKey = this.currentMediaKey;
    const seq = ++this.batchVerifySeq;
    this.batchVerifying = true;
    this.batchVerifyMediaKey = targetKey;
    if (this.popoverOpen) this.renderPopover();
    try {
      const snap = this.tracker.getSnapshot();
      const res = await this.bridge.verifySubtitlesBatch({
        candidates,
        currentTimeSec: snap.currentTime,
        durationSec: snap.duration > 0 ? snap.duration : undefined,
        preferredLang: this.settings.streamPicker.preferredSubLang || 'ara',
        activeReleaseText: this.cachedReleaseText || document.title || undefined,
        mediaType: mediaQuery.mediaType,
        videoId: mediaQuery.videoId,
      });
      if (seq === this.batchVerifySeq && this.currentMediaKey === targetKey) {
        this.cachedBatchMediaKey = targetKey;
        this.cachedBatchResult = res;
      }
      return res;
    } catch {
      return null;
    } finally {
      if (seq === this.batchVerifySeq) {
        this.batchVerifying = false;
        this.batchVerifyMediaKey = '';
      }
      if (this.popoverOpen) this.renderPopover();
    }
  }

  async applyVerifiedCandidate(
    candidate: VerifiedSubtitleCandidate,
    isManualSelection = false,
  ): Promise<void> {
    const mediaKeyAtStart = this.currentMediaKey;
    const isStaleAutoApply = () =>
      this.currentMediaKey !== mediaKeyAtStart ||
      (!isManualSelection && (this.autoPickedEmbeddedForMedia || this.userManuallySelectedSub));

    if (isStaleAutoApply()) return;

    this.activeVerifiedTrackId = candidate.trackId;
    this.linePickerSourceKey = '';

    const knownTracks = this.subtitleFixer.getAvailableSubtitleTracks();
    const existsInStremio = knownTracks.some(
      (t) => t.kind === 'external' && t.id === candidate.trackId,
    );
    const preferMpvDirect =
      this.settings.player.useLibmpv &&
      Boolean(candidate.retimedVttUrl) &&
      (candidate.needsRetimedVtt || !existsInStremio || Math.abs(candidate.offsetSec) >= 0.15);

    const loadIntoMpv = async (): Promise<boolean> => {
      if (!candidate.retimedVttUrl) return false;
      // Clear both embedded and external Stremio tracks BEFORE loading our VTT into libmpv
      // so Stremio doesn't display double subtitles or overwrite our track with embedded English/French.
      this.subtitleFixer.disableEmbeddedStremioSubtitle();
      this.subtitleFixer.disableExternalStremioSubtitle();
      const res = await this.bridge.mpvLoadRetimedSub(
        candidate.retimedVttUrl,
        `${candidate.origin} (Enhanced)`,
      );
      if (isStaleAutoApply()) {
        if (res.ok) {
          void this.bridge.mpvClearRetimedSub();
          void this.bridge.mpvSetSubDelay(0);
        }
        return false;
      }
      if (!res.ok) return false;
      this.subtitleFixer.setHasRetimedMpvSub(true);
      void this.bridge.mpvSetSubDelay(0);
      this.currentDelaySec = 0;
      return true;
    };

    let appliedOk = false;
    let loadedViaMpv = false;

    if (preferMpvDirect) {
      appliedOk = await loadIntoMpv();
      loadedViaMpv = appliedOk;
    }

    if (!appliedOk && existsInStremio) {
      await this.bridge.mpvClearRetimedSub();
      this.subtitleFixer.setHasRetimedMpvSub(false);
      if (isStaleAutoApply()) return;
      // Keep libmpv sub-delay clean at 0 when Stremio's external overlay handles delay
      void this.bridge.mpvSetSubDelay(0);
      const selected = this.subtitleFixer.selectSubtitleTrack('external', candidate.trackId);
      if (selected) {
        appliedOk = true;
        const appliedDelay = this.subtitleFixer.setExternalSubtitleDelaySec(candidate.offsetSec);
        if (!appliedDelay) {
          void this.bridge.mpvSetSubDelay(candidate.offsetSec);
        }
        this.currentDelaySec = candidate.offsetSec;
      }
    }

    if (!appliedOk && this.settings.player.useLibmpv && candidate.retimedVttUrl) {
      appliedOk = await loadIntoMpv();
      loadedViaMpv = appliedOk;
    }

    if (!appliedOk) {
      return;
    }

    if (!isManualSelection) {
      // Guard against Stremio Web switching back to a non-preferred embedded track (e.g. English/French)
      // right after FILE_LOADED while our auto-picked preferred-language external subtitle is active.
      let reapplyCount = 0;
      const MAX_GUARD_REAPPLIES = 2;
      for (const guardDelay of [700, 2200, 5000]) {
        const guardTimer = window.setTimeout(() => {
          if (isStaleAutoApply() || reapplyCount >= MAX_GUARD_REAPPLIES) return;
          const active = this.subtitleFixer.getActiveSelectedSubtitleInfo();
          const hijackedByNonPreferredEmbedded =
            active?.kind === 'embedded' && !this.isTrackPreferredLanguage('embedded', active.id);
          if (hijackedByNonPreferredEmbedded) {
            reapplyCount++;
            if (loadedViaMpv) {
              void loadIntoMpv();
            } else {
              this.subtitleFixer.selectSubtitleTrack('external', candidate.trackId);
            }
          }
        }, guardDelay);
        this.externalGuardTimers.push(guardTimer);
      }
    }

    if (this.currentMedia?.imdbId) {
      this.saveSeriesPref(this.currentMedia.imdbId, {
        kind: 'external',
        origin: candidate.origin,
        updatedAt: Date.now(),
      });
    }

    const badge = formatSyncBadge(candidate);
    this.showToast(
      'Verified Sub',
      `${candidate.origin} · ${badge.text}`,
      true,
      !loadedViaMpv,
      true,
    );
    if (this.popoverOpen) this.renderPopover();
    if (this.quickSyncOpen) {
      void this.loadLinePickerCues(true, candidate.url);
    }
  }

  toggleVerifiedPicker(): void {
    this.popoverOpen = !this.popoverOpen;
    if (!this.popoverOpen) {
      this.popoverEl.classList.remove('open');
      return;
    }
    this.popoverEl.classList.add('open');
    this.renderPopover();
    if (
      this.cachedBatchMediaKey !== this.currentMediaKey ||
      !this.cachedBatchResult ||
      this.cachedBatchResult.verified.length === 0
    ) {
      void this.runBatchVerification(true);
    }
  }

  private closePopover(): void {
    this.popoverOpen = false;
    this.popoverEl.classList.remove('open');
  }

  private renderPopover(): void {
    if (!this.popoverOpen) return;
    const res = this.cachedBatchResult;
    const summaryParts: string[] = [];
    if (res) {
      if (res.method === 'embedded-reference') summaryParts.push('Matched to embedded track');
      else if (res.method === 'audio-voice') summaryParts.push('Matched to speech audio');
      if (res.duplicatesCollapsed > 0) summaryParts.push(`${res.duplicatesCollapsed} duplicates hidden`);
      if (res.filteredOut > 0) summaryParts.push(`${res.filteredOut} invalid filtered`);
    }

    let bodyHtml = '';
    if (this.batchVerifying && (!res || res.verified.length === 0)) {
      bodyHtml = `<div style="padding:20px 8px; text-align:center; color:var(--se-text-muted); font-size:12.5px;">Checking external subtitles, previews & speech timing...</div>`;
    } else if (!res || res.verified.length === 0) {
      bodyHtml = `<div style="padding:14px 4px; color:var(--se-text-muted); font-size:12.5px;">${escapeHtml(res?.message || 'No external subtitles available for this title yet. Wait a second for subtitle addons to load, then click Refresh.')}</div>`;
    } else {
      bodyHtml = res.verified
        .map((c, idx) => {
          const badge = formatSyncBadge(c);
          const statusCls =
            badge.kind === 'ok' ? 'ok' : badge.kind === 'fps' ? 'info' : 'warn';
          const active = c.trackId === this.activeVerifiedTrackId;
          const tagBadges = (c.releaseTags ?? [])
            .filter((t) => t !== 'Embedded')
            .slice(0, 2)
            .map((t) => `<span style="color:var(--se-text-subtle);">${escapeHtml(t)}</span>`)
            .join(' · ');
          return `
            <div class="v-row">
              <div class="v-top">
                <div style="min-width:0; flex:1;">
                  <div class="v-name"><span class="se-mono" style="color:var(--se-text-muted);">#${idx + 1}</span> ${escapeHtml(c.origin)}</div>
                  <div class="v-meta">
                    <span class="se-status ${statusCls}">${escapeHtml(badge.text)}</span>${tagBadges ? ` · ${tagBadges}` : ''}${c.encodingRepaired ? ' · <span class="se-status info">CP1256 Repaired</span>' : ''}
                  </div>
                </div>
                <button class="btn ${active ? 'primary' : ''}" data-use-verified="${idx}">${active ? 'Active' : 'Use'}</button>
              </div>
              ${
                c.previewLine
                  ? `<div class="v-preview-row"><div class="v-preview-text" dir="auto">${escapeHtml(c.previewLine)}</div>${typeof c.previewTimestampSec === 'number' ? `<span class="v-preview-ts">${escapeHtml(formatClockSec(c.previewTimestampSec))}</span>` : ''}</div>`
                  : `<div style="font-size:11.5px; color:var(--se-text-subtle);">${c.cueCount} dialogue cues</div>`
              }
            </div>
          `;
        })
        .join('');
    }

    const showLineSyncFooter = Boolean(res && res.verified.length > 0);
    this.popoverEl.innerHTML = `
      <div class="pop-head">
        <div>
          <div class="pop-title">Top ${res?.verified.length || 5} External Subtitles</div>
          <div class="pop-sub">${escapeHtml(summaryParts.join(' · ') || 'Live dialogue previews & timing alignment')}</div>
        </div>
        <div style="display:flex; gap:6px;">
          <button class="btn" id="pop-refresh" ${this.batchVerifying ? 'disabled' : ''}>${this.batchVerifying ? 'Checking...' : 'Refresh'}</button>
          <button class="btn" id="pop-close" aria-label="Close">${SE_ICONS.close}</button>
        </div>
      </div>
      <div class="pop-body">${bodyHtml}</div>
      ${
        showLineSyncFooter
          ? `<div class="pop-foot">
              <span>Off by a second? Click the spoken line to lock timing.</span>
              <button class="btn" id="pop-line-sync">Line Sync (Shift+S)</button>
            </div>`
          : ''
      }
    `;

    this.popoverEl.querySelector('#pop-close')?.addEventListener('click', () => this.closePopover());
    this.popoverEl.querySelector('#pop-refresh')?.addEventListener('click', () => {
      void this.runBatchVerification(true);
    });
    this.popoverEl.querySelector('#pop-line-sync')?.addEventListener('click', () => {
      this.closePopover();
      if (!this.quickSyncOpen) {
        void this.triggerTapToSync();
      }
    });
    for (const btn of Array.from(this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-use-verified]'))) {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.useVerified);
        const cand = this.cachedBatchResult?.verified[idx];
        if (cand) {
          this.userManuallySelectedSub = true;
          this.clearAutoPickPoll();
          void this.applyVerifiedCandidate(cand, true);
        }
      });
    }
  }

  private async loadLinePickerCues(force = false, overrideUrl?: string): Promise<void> {
    const activeVerified = this.cachedBatchResult?.verified.find(
      (v) => v.trackId === this.activeVerifiedTrackId,
    );
    const hasRetimed = this.subtitleFixer.getHasRetimedMpvSub();
    const bakedTransform =
      hasRetimed && activeVerified?.retimedVttUrl ? activeVerified.transform : undefined;
    const subUrl =
      overrideUrl ||
      this.subtitleFixer.getActiveExternalSubtitleUrl() ||
      activeVerified?.url ||
      undefined;
    const subText = this.subtitleFixer.getCapturedSubtitleText() || undefined;
    const mediaKeyAtStart = this.currentMediaKey;
    const sourceKey = `${mediaKeyAtStart}|${subUrl ?? ''}|${subText ? subText.length : 0}|${bakedTransform ? JSON.stringify(bakedTransform) : ''}`;

    if (!force && this.linePickerSourceKey === sourceKey && this.linePickerCues.length > 0) {
      if (this.quickSyncOpen) this.renderQuickSyncHud();
      return;
    }

    const seq = ++this.linePickerSeq;
    this.linePickerLoading = true;
    if (this.quickSyncOpen) this.renderQuickSyncHud();

    try {
      const rawCues = await this.bridge.getSubtitleCueList({
        subtitleUrl: subUrl,
        subtitleText: subText,
      });
      if (seq !== this.linePickerSeq || this.currentMediaKey !== mediaKeyAtStart) return;
      const filtered = rawCues.filter((c) => c.text.trim().length > 0);
      // If a retimed VTT is active in libmpv, map cues into the retimed VTT's timeline so
      // 1-Click Line Sync computes the true incremental delta instead of double-applying offset/FPS.
      this.linePickerCues = bakedTransform
        ? filtered
            .map((c) => ({
              ...c,
              startSec: applyTransformToTime(c.startSec, bakedTransform),
              endSec: applyTransformToTime(c.endSec, bakedTransform),
            }))
            .sort((a, b) => a.startSec - b.startSec)
        : filtered;
      this.linePickerSourceKey = sourceKey;
      this.linePickerWindowOffset = 0;
    } catch {
      if (seq === this.linePickerSeq && this.currentMediaKey === mediaKeyAtStart) {
        this.linePickerCues = [];
      }
    } finally {
      if (seq === this.linePickerSeq) {
        this.linePickerLoading = false;
      }
      if (this.quickSyncOpen) this.renderQuickSyncHud();
    }
  }

  private getNearbyPickerCues(): SubtitleCueItem[] {
    if (this.linePickerCues.length === 0) return [];
    const nowVideoSec = this.tracker.getSnapshot().currentTime;
    // Search around the unshifted subtitle timestamp that corresponds to the current playback time
    const targetSubSec = Math.max(0, nowVideoSec - this.currentDelaySec);

    let nearestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < this.linePickerCues.length; i++) {
      const d = Math.abs(this.linePickerCues[i].startSec - targetSubSec);
      if (d < bestDist) {
        bestDist = d;
        nearestIdx = i;
      }
    }

    const windowSize = 5;
    const shiftedCenter = nearestIdx + this.linePickerWindowOffset * 4;
    const maxStart = Math.max(0, this.linePickerCues.length - windowSize);
    const startIdx = Math.max(0, Math.min(maxStart, shiftedCenter - 2));
    return this.linePickerCues.slice(startIdx, startIdx + windowSize);
  }

  private syncToCue(cue: SubtitleCueItem): void {
    const nowVideoSec = this.tracker.getSnapshot().currentTime;
    const exactDelay = nowVideoSec - cue.startSec;
    this.lastSyncedCueStartSec = cue.startSec;
    this.linePickerWindowOffset = 0;
    this.applyLiveDelaySec(exactDelay, false);
    const sign = this.currentDelaySec >= 0 ? '+' : '';
    this.showToast(
      'Synced to Line',
      `${sign}${this.currentDelaySec.toFixed(2)}s · ${cue.text.slice(0, 44)}`,
      false,
      false,
      false,
    );
  }

  async triggerTapToSync(): Promise<void> {
    if (!this.tracker.getSnapshot().isPlayerRoute) return;
    if (this.quickSyncOpen) {
      this.closeTapHud();
      return;
    }
    const activeInfo = this.subtitleFixer.getActiveSelectedSubtitleInfo();
    if (!this.subtitleFixer.getHasRetimedMpvSub() && activeInfo?.kind === 'external') {
      this.currentDelaySec = this.subtitleFixer.getExternalSubtitleDelaySec();
    }
    this.linePickerWindowOffset = 0;
    this.quickSyncOpen = true;
    this.renderQuickSyncHud();
    void this.loadLinePickerCues(false);
  }

  private applyLiveDelaySec(nextDelaySec: number, showToastFeedback = false): void {
    const activeInfo = this.subtitleFixer.getActiveSelectedSubtitleInfo();
    const action = resolveSubtitleDelayAction({
      activeSubKind: activeInfo?.kind ?? 'none',
      hasRetimedMpvSub: this.subtitleFixer.getHasRetimedMpvSub(),
      requestedDelaySec: nextDelaySec,
      isReset: nextDelaySec === 0,
    });
    this.currentDelaySec = action.delaySec;

    let appliedExternal = false;
    if (action.applyExternalDelay) {
      appliedExternal = this.subtitleFixer.setExternalSubtitleDelaySec(action.delaySec);
    }
    if (action.applyMpvSubDelay || (action.fallbackToMpvIfExternalUnapplied && !appliedExternal)) {
      void this.bridge.mpvSetSubDelay(action.delaySec);
    }
    if (this.quickSyncOpen) {
      this.renderQuickSyncHud();
    }
    if (showToastFeedback) {
      const sign = this.currentDelaySec > 0 ? '+' : '';
      this.showToast('Sub Sync', `${sign}${this.currentDelaySec.toFixed(2)}s`, false, false, false);
    }
  }

  private closeTapHud(): void {
    this.quickSyncOpen = false;
    this.visibleLinePickerCues = [];
    this.tapHudEl.classList.remove('open');
  }

  private renderQuickSyncHud(): void {
    if (!this.quickSyncOpen) {
      this.closeTapHud();
      return;
    }
    const sign = this.currentDelaySec > 0 ? '+' : '';
    const formatted = `${sign}${this.currentDelaySec.toFixed(2)}s`;
    const nearby = this.getNearbyPickerCues();
    this.visibleLinePickerCues = nearby;

    let linesHtml = '';
    if (this.linePickerLoading && nearby.length === 0) {
      linesHtml = `<div class="line-empty">Loading nearby dialogue lines...</div>`;
    } else if (nearby.length === 0) {
      linesHtml = `<div class="line-empty">Select an external subtitle (or open Top 5) to use 1-click line sync.</div>`;
    } else {
      linesHtml = `<div class="line-list">${nearby
        .map((cue, idx) => {
          const isSynced =
            this.lastSyncedCueStartSec !== null &&
            Math.abs(cue.startSec - this.lastSyncedCueStartSec) < 0.01;
          return `
            <button type="button" class="line-item ${isSynced ? 'synced' : ''}" data-sync-line="${idx}" title="Click right as this line is spoken (or press ${idx + 1})">
              <span class="line-key">${idx + 1}</span>
              <span class="line-ts">${escapeHtml(formatClockSec(cue.startSec))}</span>
              <span class="line-text" dir="auto">${escapeHtml(cue.text.replace(/\s+/g, ' ').trim())}</span>
            </button>
          `;
        })
        .join('')}</div>`;
    }

    this.tapHudEl.classList.add('open');
    this.tapHudEl.innerHTML = `
      <div class="sync-bar">
        <span class="sync-label">Sub Sync</span>
        <button class="btn" data-nudge="-1" title="Earlier by 1.0s">-1s</button>
        <button class="btn" data-nudge="-0.25" title="Earlier by 0.25s ([)">-0.25s</button>
        <button class="btn" data-nudge="-0.1" title="Earlier by 0.1s">-0.1s</button>
        <button class="sync-val" id="sync-reset" title="Click to reset delay to 0.00s">${escapeHtml(formatted)}</button>
        <button class="btn" data-nudge="0.1" title="Later by 0.1s">+0.1s</button>
        <button class="btn" data-nudge="0.25" title="Later by 0.25s (])">+0.25s</button>
        <button class="btn" data-nudge="1" title="Later by 1.0s">+1s</button>
        <span class="sync-sep" aria-hidden="true"></span>
        <button class="btn primary" id="sync-auto" title="Auto-align subtitles to speech audio">Auto-Sync</button>
        <button class="btn" id="tap-close" aria-label="Close">${SE_ICONS.close}</button>
      </div>
      <div class="line-picker">
        <div class="line-picker-head">
          <span>1-Click Line Sync · Click the line you just heard (keys 1–5)</span>
          <div class="line-picker-actions">
            <button class="btn" id="line-earlier" title="Show earlier lines">Earlier</button>
            <button class="btn" id="line-later" title="Show later lines">Later</button>
            <button class="btn" id="line-reload" title="Refresh lines around current time">Now</button>
          </div>
        </div>
        ${linesHtml}
      </div>
    `;

    for (const btn of Array.from(this.tapHudEl.querySelectorAll<HTMLButtonElement>('[data-nudge]'))) {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.nudge);
        if (Number.isFinite(delta)) {
          this.applyLiveDelaySec(this.currentDelaySec + delta);
        }
      });
    }
    this.tapHudEl.querySelector('#sync-reset')?.addEventListener('click', () => {
      this.lastSyncedCueStartSec = null;
      this.applyLiveDelaySec(0);
    });
    this.tapHudEl.querySelector('#sync-auto')?.addEventListener('click', () => {
      if (this.onRunAutoSync) {
        void this.onRunAutoSync().then(() => {
          if (this.subtitleFixer.getHasRetimedMpvSub()) {
            this.currentDelaySec = 0;
          } else {
            this.currentDelaySec = this.subtitleFixer.getExternalSubtitleDelaySec();
          }
          if (this.quickSyncOpen) this.renderQuickSyncHud();
        });
      }
    });
    this.tapHudEl.querySelector('#line-earlier')?.addEventListener('click', () => {
      this.linePickerWindowOffset -= 1;
      this.renderQuickSyncHud();
    });
    this.tapHudEl.querySelector('#line-later')?.addEventListener('click', () => {
      this.linePickerWindowOffset += 1;
      this.renderQuickSyncHud();
    });
    this.tapHudEl.querySelector('#line-reload')?.addEventListener('click', () => {
      this.linePickerWindowOffset = 0;
      void this.loadLinePickerCues(true);
    });
    for (const btn of Array.from(this.tapHudEl.querySelectorAll<HTMLButtonElement>('[data-sync-line]'))) {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.syncLine);
        const cue = this.visibleLinePickerCues[idx];
        if (cue) {
          this.syncToCue(cue);
        }
      });
    }
    this.tapHudEl.querySelector('#tap-close')?.addEventListener('click', () => this.closeTapHud());
  }

  private async syncAnimeUpscaleForMedia(media: MediaContext): Promise<void> {
    if (!this.settings.player.useLibmpv) return;
    if (!this.settings.player.animeUpscaleAutoForAnime) return;

    const isAnime = Boolean(media.malId || media.kitsuId || media.anilistId);
    const targetPreset: AnimeUpscalePreset = isAnime
      ? this.settings.player.animeUpscalePreset === 'off'
        ? 'mode_a'
        : this.settings.player.animeUpscalePreset
      : 'off';

    if (targetPreset !== this.activeAnimePreset) {
      const res = await this.bridge.mpvSetAnimeUpscale(targetPreset);
      if (res.ok) {
        this.activeAnimePreset = res.preset;
        if (isAnime && res.preset !== 'off') {
          this.showToast('Anime4K', `Enabled ${ANIME_PRESET_LABELS[res.preset]}`, false, false);
        }
      }
    }
  }

  async cycleAnimeUpscalePreset(): Promise<void> {
    if (!this.settings.player.useLibmpv) return;
    const idx = ANIME_PRESET_CYCLE.indexOf(this.activeAnimePreset);
    const next = ANIME_PRESET_CYCLE[(idx + 1) % ANIME_PRESET_CYCLE.length];
    const res = await this.bridge.mpvSetAnimeUpscale(next);
    if (res.ok) {
      this.activeAnimePreset = res.preset;
      this.showToast('Anime4K', ANIME_PRESET_LABELS[res.preset], false, false);
    }
  }

  private refreshReleaseTextCache(): void {
    const hash = window.location.hash || '';
    if (hash === this.cachedReleaseHash) return;
    this.cachedReleaseHash = hash;
    this.cachedReleaseText = '';
    if (!hash.startsWith('#/player/')) return;
    void decodeStremioPlayerStreamFromHash(hash).then((parsed) => {
      if (!parsed || this.cachedReleaseHash !== hash) return;
      const parts = [
        parsed.behaviorHints?.filename,
        parsed.title,
        parsed.description,
        parsed.name,
        parsed.behaviorHints?.bingeGroup,
      ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (parts.length > 0) {
        this.cachedReleaseText = parts.join(' ');
      }
    });
  }

  private getAllRankedTracks(): RankedSubtitleTrack[] {
    this.refreshReleaseTextCache();
    const all = this.subtitleFixer.getAvailableSubtitleTracks();
    if (all.length === 0) return [];
    const pref = this.loadSeriesPref(this.currentMedia?.imdbId);
    return rankSubtitleTracks(all, {
      preferredLang: this.settings.streamPicker.preferredSubLang || 'ara',
      activeReleaseText: this.cachedReleaseText || document.title || '',
      rememberedKind: pref?.kind,
      rememberedOrigin: pref?.origin,
      triedIds: this.triedTrackIds,
    });
  }

  getRankedPreferredTracks(): RankedSubtitleTrack[] {
    const ranked = this.getAllRankedTracks();
    if (ranked.length === 0) return [];
    const preferredOnly = ranked.filter((r) => r.isPreferredLang);
    return preferredOnly.length > 0 ? preferredOnly : ranked;
  }

  cycleNextSubtitle(): void {
    this.userManuallySelectedSub = true;
    this.clearAutoPickPoll();
    this.clearRetimedAndResetDelay();
    const currentId = this.subtitleFixer.getActiveSelectedSubtitleId();
    if (currentId) {
      this.triedTrackIds.add(currentId);
    }
    const ranked = this.getRankedPreferredTracks();
    if (ranked.length === 0) {
      this.showToast('Subtitles', 'No subtitles available yet', false, false);
      return;
    }

    let next = ranked.find((r) => r.track.id !== currentId && !r.isTried);
    if (!next) {
      this.triedTrackIds.clear();
      const fresh = this.getRankedPreferredTracks();
      next = fresh.find((r) => r.track.id !== currentId) ?? fresh[0];
    }
    if (!next) return;

    const ok = this.subtitleFixer.selectSubtitleTrack(next.track.kind, next.track.id);
    if (!ok && next.track.kind === 'embedded' && this.settings.player.useLibmpv) {
      void this.bridge.mpvSelectEmbeddedSub(next.track.id);
    }
    if (this.currentMedia?.imdbId) {
      this.saveSeriesPref(this.currentMedia.imdbId, {
        kind: next.track.kind,
        origin: next.track.origin,
        updatedAt: Date.now(),
      });
    }

    const pos = Math.max(1, ranked.findIndex((r) => r.track.id === next!.track.id) + 1);
    this.showToast(
      `Sub ${pos}/${ranked.length}`,
      next.displayLabel,
      ranked.length > 1,
      next.track.kind === 'external',
      ranked.length > 1,
    );
  }

  annotateNativeSubtitleVariants(menuContainer: Element): void {
    const ranked = this.getRankedPreferredTracks();
    if (ranked.length === 0) return;

    const variantButtons = Array.from(
      menuContainer.querySelectorAll<HTMLElement>(
        '[class*="variant-option"], [class*="track-option"], [class*="subtitles-option"]',
      ),
    );
    if (variantButtons.length === 0) return;

    const byOrigin = new Map<string, RankedSubtitleTrack[]>();
    for (const r of ranked) {
      const key = (r.track.origin ?? (r.track.kind === 'embedded' ? 'embedded' : 'external')).toLowerCase();
      const arr = byOrigin.get(key) ?? [];
      arr.push(r);
      byOrigin.set(key, arr);
    }
    const usedIds = new Set<string>();

    for (const btn of variantButtons) {
      if (btn.querySelector('.se-sub-variant-badge')) continue;
      const text = (btn.textContent || '').toLowerCase();
      let match: RankedSubtitleTrack | undefined;

      for (const [originKey, list] of byOrigin.entries()) {
        if (text.includes(originKey.replace(' subtitles', ''))) {
          match = list.find((r) => !usedIds.has(r.track.id));
          if (match) break;
        }
      }
      if (!match) continue;
      usedIds.add(match.track.id);

      const verifiedMatch = this.cachedBatchResult?.verified.find((v) => v.trackId === match!.track.id);
      const label = document.createElement('span');
      label.className = 'se-sub-variant-badge';
      const parts: string[] = [];
      if (verifiedMatch) {
        parts.push(formatSyncBadge(verifiedMatch).text);
      } else {
        if (ranked[0]?.track.id === match.track.id) parts.push('Best');
        for (const t of match.tags.slice(0, 2)) {
          if (t !== 'Embedded') parts.push(t);
        }
      }
      if (match.isTried) parts.push('Tried');
      if (parts.length === 0) continue;

      label.textContent = `· ${parts.join(' · ')}`;
      Object.assign(label.style, {
        display: 'inline-block',
        marginLeft: '6px',
        fontSize: '11px',
        fontWeight: '600',
        color: match.isTried
          ? '#94a3b8'
          : verifiedMatch || ranked[0]?.track.id === match.track.id
            ? '#86efac'
            : '#fbbf24',
        verticalAlign: 'middle',
      });
      btn.appendChild(label);
    }
  }

  private showToast(
    badge: string,
    text: string,
    showNext: boolean,
    showSync: boolean,
    showTop5 = false,
  ): void {
    this.toastEl.innerHTML = '';
    const b = document.createElement('span');
    b.className = 'kicker';
    b.textContent = badge;
    const t = document.createElement('span');
    t.className = 'text';
    t.textContent = text;
    this.toastEl.append(b, t);

    if (showTop5) {
      const topBtn = document.createElement('button');
      topBtn.className = 'btn primary';
      topBtn.type = 'button';
      topBtn.textContent = 'Top 5';
      topBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleVerifiedPicker();
      });
      this.toastEl.appendChild(topBtn);
    }

    if (showNext) {
      const nextBtn = document.createElement('button');
      nextBtn.className = 'btn';
      nextBtn.type = 'button';
      nextBtn.textContent = 'Next (V)';
      nextBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.cycleNextSubtitle();
      });
      this.toastEl.appendChild(nextBtn);
    }

    if (showSync && this.onRunAutoSync) {
      const syncBtn = document.createElement('button');
      syncBtn.className = 'btn';
      syncBtn.type = 'button';
      syncBtn.textContent = 'Auto-Sync';
      syncBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.onRunAutoSync?.();
      });
      this.toastEl.appendChild(syncBtn);
    }

    this.toastEl.classList.add('visible');
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, 3500);
  }

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      if (this.popoverOpen) {
        this.closePopover();
        return;
      }
      if (this.quickSyncOpen) {
        this.closeTapHud();
        return;
      }
    }

    if (isEditableTarget(e)) return;
    if (!this.tracker.getSnapshot().isPlayerRoute) return;

    if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'u') {
      e.preventDefault();
      void this.cycleAnimeUpscalePreset();
      return;
    }

    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void this.triggerTapToSync();
      return;
    }

    if (!e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (e.key === '[' || e.key === ']')) {
      e.preventDefault();
      const delta = e.key === '[' ? -0.25 : 0.25;
      this.applyLiveDelaySec(this.currentDelaySec + delta, !this.quickSyncOpen);
      return;
    }

    if (
      this.quickSyncOpen &&
      !e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      e.key >= '1' &&
      e.key <= '5'
    ) {
      const idx = Number(e.key) - 1;
      const cue = this.visibleLinePickerCues[idx];
      if (cue) {
        e.preventDefault();
        this.syncToCue(cue);
        return;
      }
    }

    if (!e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      this.cycleNextSubtitle();
    }
  };

  private loadSeriesPref(imdbId?: string): SeriesSubPref | null {
    if (!imdbId) return null;
    try {
      const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
      if (!raw) return null;
      const map = JSON.parse(raw) as Record<string, SeriesSubPref>;
      return map[imdbId] ?? null;
    } catch {
      return null;
    }
  }

  private saveSeriesPref(imdbId: string, pref: SeriesSubPref): void {
    try {
      const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
      const map = raw ? (JSON.parse(raw) as Record<string, SeriesSubPref>) : {};
      map[imdbId] = pref;
      const entries = Object.entries(map)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, MAX_SAVED_SERIES_PREFS);
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      // Ignore storage errors
    }
  }
}
