import type {
  AppSettings,
  EnhancedBridgeAPI,
  NextEpisodePreloadState,
  PlaybackSnapshot,
} from '../shared/types';
import { escapeHtml, SE_ICONS, UI_BASE_CSS } from './uiTheme';

export const NEXT_EPISODE_PRELOAD_SETTLE_MS = 10_000;
export const NEXT_EPISODE_PRELOAD_URGENT_SETTLE_MS = 2_500;

/**
 * Prevents Next-Episode Preloader from firing BEFORE the current episode renders its first
 * frame (e.g., when resuming a Continue Watching episode at >=88% progress) and stealing
 * CDN/Debrid bandwidth during initial seek/decode.
 */
export function shouldTriggerNextEpisodePreload(params: {
  inOutro: boolean;
  remainingSec: number;
  progress: number;
  playing: boolean;
  paused: boolean;
  buffering: boolean;
  firstFrameReady?: boolean;
  elapsedSinceReadyMs: number;
}): boolean {
  const wantsPreload = params.inOutro || params.remainingSec <= 95 || params.progress >= 0.88;
  if (!wantsPreload) return false;
  if (!params.playing || params.paused || params.buffering) return false;
  if (params.firstFrameReady === false) return false;
  const minSettleMs =
    params.remainingSec <= 25
      ? NEXT_EPISODE_PRELOAD_URGENT_SETTLE_MS
      : NEXT_EPISODE_PRELOAD_SETTLE_MS;
  return params.elapsedSinceReadyMs >= minSettleMs;
}

export class NextEpisodeCard {
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly cardEl: HTMLDivElement;

  private settings: AppSettings;
  private preloadState: NextEpisodePreloadState = { status: 'idle' };
  private triggeredVideoId = '';
  private dismissedVideoId = '';
  private autoPlayTimer: number | null = null;
  private autoPlayRemaining = 0;
  private unsubState: (() => void) | null = null;
  private lastPaused = false;
  private lastRenderedSig = '';
  private readonly onFullscreenChange = () => this.attachToViewport();

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    initialSettings: AppSettings,
  ) {
    this.settings = initialSettings;

    this.host = document.createElement('div');
    this.host.id = 'stremio-enhanced-next-episode';
    this.host.style.cssText =
      'position:fixed;right:28px;bottom:calc(108px + var(--se-skip-offset, 0px));z-index:2147483643;pointer-events:none;transition:bottom 180ms cubic-bezier(0.16, 1, 0.3, 1);';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        ${UI_BASE_CSS}

        .card {
          pointer-events: none;
          width: 348px;
          max-width: calc(100vw - 40px);
          border-radius: var(--se-radius-lg);
          background: rgba(18, 22, 31, 0.96);
          border: 1px solid var(--se-border-strong);
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(14px);
          color: var(--se-text);
          overflow: hidden;
          opacity: 0;
          visibility: hidden;
          transform: translateY(10px);
          transition: opacity 180ms var(--se-ease), transform 200ms var(--se-ease), visibility 180ms;
        }
        .card.visible {
          visibility: visible;
          opacity: 1;
          transform: translateY(0);
          pointer-events: auto;
        }
        .top {
          display: flex;
          gap: 12px;
          padding: 14px 14px 12px;
          align-items: center;
        }
        .thumb {
          width: 88px;
          height: 52px;
          border-radius: var(--se-radius-sm);
          object-fit: cover;
          background: var(--se-bg-elevated);
          border: 1px solid var(--se-border);
          flex-shrink: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          color: var(--se-text-muted);
          font-family: var(--se-font-mono);
          font-size: 11px;
          font-weight: 600;
        }
        .meta {
          min-width: 0;
          flex: 1;
        }
        .kicker {
          font-size: 11.5px;
          font-weight: 600;
          color: var(--se-text-muted);
          display: flex;
          align-items: center;
          gap: 6px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          font-variant-numeric: tabular-nums;
        }
        .ep-title {
          margin-top: 3px;
          font-family: var(--se-font-display);
          font-size: 13.5px;
          font-weight: 700;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .ep-sub {
          margin-top: 2px;
          font-size: 11.5px;
          color: var(--se-text-muted);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .actions {
          display: flex;
          gap: 8px;
          padding: 0 14px 14px;
        }
        .btn {
          height: 34px;
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text);
          border-radius: var(--se-radius-sm);
          padding: 0 12px;
          font-size: 12px;
          font-weight: 600;
          white-space: nowrap;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          cursor: pointer;
          transition: background 140ms var(--se-ease), border-color 140ms var(--se-ease);
        }
        .btn:hover:not(:disabled) {
          background: rgba(255, 255, 255, 0.1);
        }
        .btn:disabled {
          opacity: 0.45;
          cursor: not-allowed;
        }
        .btn.primary {
          flex: 1;
          border-color: var(--se-accent);
          background: var(--se-accent);
          color: var(--se-accent-ink);
          font-weight: 700;
          font-variant-numeric: tabular-nums;
        }
        .btn.primary:hover:not(:disabled) {
          background: var(--se-accent-hover);
          border-color: var(--se-accent-hover);
        }
      </style>
      <div class="card" id="card"></div>
    `;
    this.cardEl = this.shadow.getElementById('card') as HTMLDivElement;

    this.attachToViewport();
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    this.unsubState = this.bridge.onNextEpisodeChanged((state) => {
      this.preloadState = state;
      this.syncAutoPlayCountdown();
      this.renderIfVisible();
    });
  }

  private attachToViewport(): void {
    const parent = document.fullscreenElement || document.documentElement;
    if (parent && this.host.parentElement !== parent) {
      parent.appendChild(this.host);
    }
  }

  updateSettings(settings: AppSettings): void {
    this.settings = settings;
    if (!settings.player.preloadNextEpisode) {
      this.hideAndCancel();
      return;
    }
    this.syncAutoPlayCountdown();
    this.updatePlayButtonLabel();
  }

  private lastShouldShow = false;
  private lastCurrentVideoId = '';
  private currentVideoReadyAt = 0;

  onPlaybackUpdate(snap: PlaybackSnapshot): void {
    this.attachToViewport();
    this.lastPaused = snap.paused;
    if (!this.settings.player.preloadNextEpisode || !snap.isPlayerRoute || !snap.media) {
      this.currentVideoReadyAt = 0;
      this.hideAndCancel();
      return;
    }

    const m = snap.media;
    if (
      m.type !== 'series' ||
      !m.imdbId ||
      typeof m.season !== 'number' ||
      typeof m.episode !== 'number' ||
      snap.duration < 120
    ) {
      this.currentVideoReadyAt = 0;
      this.hideAndCancel();
      return;
    }

    const currentVideoId = `${m.imdbId}:${m.season}:${m.episode}`;
    if (currentVideoId !== this.lastCurrentVideoId) {
      this.lastCurrentVideoId = currentVideoId;
      this.currentVideoReadyAt = 0;
      this.lastRenderedSig = '';
      this.clearAutoPlayTimer();
    }

    const isActivelyPlayingFirstFrame =
      snap.playing &&
      !snap.paused &&
      !snap.buffering &&
      snap.firstFrameReady !== false;
    if (isActivelyPlayingFirstFrame && this.currentVideoReadyAt === 0) {
      this.currentVideoReadyAt = Date.now();
    }

    const remaining = Math.max(0, snap.duration - snap.currentTime);
    const progress = snap.duration > 0 ? snap.currentTime / snap.duration : 0;
    const inOutro = snap.activeSegment?.type === 'outro';
    const elapsedSinceReadyMs =
      this.currentVideoReadyAt > 0 ? Math.max(0, Date.now() - this.currentVideoReadyAt) : 0;

    const shouldPreload = shouldTriggerNextEpisodePreload({
      inOutro,
      remainingSec: remaining,
      progress,
      playing: snap.playing,
      paused: snap.paused,
      buffering: Boolean(snap.buffering),
      firstFrameReady: snap.firstFrameReady,
      elapsedSinceReadyMs,
    });
    if (shouldPreload && this.triggeredVideoId !== currentVideoId) {
      this.triggeredVideoId = currentVideoId;
      void this.bridge.preloadNextEpisode({
        imdbId: m.imdbId,
        season: m.season,
        episode: m.episode,
        seriesTitle: m.title,
      });
    }

    const shouldShow =
      this.dismissedVideoId !== currentVideoId &&
      (inOutro || remaining <= 25) &&
      (this.preloadState.status === 'preloading' || this.preloadState.status === 'ready') &&
      Boolean(this.preloadState.nextEpisode) &&
      this.preloadState.forVideoId === currentVideoId;

    const visibilityChanged = shouldShow !== this.lastShouldShow;
    this.lastShouldShow = shouldShow;
    this.syncAutoPlayCountdown();
    if (visibilityChanged) {
      this.renderIfVisible();
    }
  }

  private syncAutoPlayCountdown(): void {
    const canAutoPlay =
      this.lastShouldShow &&
      this.settings.player.autoPlayNextEpisode &&
      this.preloadState.status === 'ready' &&
      Boolean(this.preloadState.playerHashUrl) &&
      !this.lastPaused;

    if (canAutoPlay) {
      if (this.autoPlayTimer === null) {
        this.startAutoPlayCountdown();
      }
    } else if (this.autoPlayTimer !== null) {
      this.clearAutoPlayTimer();
      this.updatePlayButtonLabel();
    }
  }

  private startAutoPlayCountdown(): void {
    if (this.autoPlayTimer !== null) return;
    this.autoPlayRemaining = 10;
    this.updatePlayButtonLabel();
    this.autoPlayTimer = window.setInterval(() => {
      if (this.lastPaused || !this.lastShouldShow) {
        this.clearAutoPlayTimer();
        this.updatePlayButtonLabel();
        return;
      }
      this.autoPlayRemaining--;
      if (this.autoPlayRemaining <= 0) {
        this.clearAutoPlayTimer();
        this.playNext();
      } else {
        this.updatePlayButtonLabel();
      }
    }, 1000);
  }

  private updatePlayButtonLabel(): void {
    const playBtn = this.cardEl.querySelector<HTMLButtonElement>('[data-action="play-next"]');
    if (!playBtn) return;
    const label =
      this.autoPlayRemaining > 0
        ? `Play Next (${this.autoPlayRemaining}s)`
        : 'Play Next Episode';
    playBtn.innerHTML = `${SE_ICONS.play} <span>${escapeHtml(label)}</span>`;
  }

  private clearAutoPlayTimer(): void {
    if (this.autoPlayTimer !== null) {
      window.clearInterval(this.autoPlayTimer);
      this.autoPlayTimer = null;
    }
    this.autoPlayRemaining = 0;
  }

  private hideAndCancel(): void {
    this.lastShouldShow = false;
    this.lastRenderedSig = '';
    this.clearAutoPlayTimer();
    this.cardEl.classList.remove('visible');
    if (this.triggeredVideoId) {
      this.triggeredVideoId = '';
      void this.bridge.cancelNextEpisodePreload();
    }
  }

  private playNext(): void {
    const target = this.preloadState.playerHashUrl;
    if (!target) return;
    this.clearAutoPlayTimer();
    this.dismissedVideoId = this.lastCurrentVideoId;
    this.lastShouldShow = false;
    this.lastRenderedSig = '';
    this.cardEl.classList.remove('visible');
    window.location.hash = target;
  }

  private renderIfVisible(): void {
    if (!this.lastShouldShow || !this.preloadState.nextEpisode) {
      this.cardEl.classList.remove('visible');
      return;
    }

    const ep = this.preloadState.nextEpisode;
    const epCode = `S${String(ep.season).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}`;
    const isReady = this.preloadState.status === 'ready';
    const hasTarget = Boolean(this.preloadState.playerHashUrl);
    const sig = `${ep.videoId}|${this.preloadState.status}|${this.preloadState.bytesPreloaded ?? 0}|${hasTarget}`;

    this.cardEl.classList.add('visible');
    if (sig === this.lastRenderedSig) {
      this.updatePlayButtonLabel();
      return;
    }
    this.lastRenderedSig = sig;

    const mb =
      this.preloadState.bytesPreloaded && this.preloadState.bytesPreloaded > 0
        ? ` ${(this.preloadState.bytesPreloaded / (1024 * 1024)).toFixed(1)} MB`
        : '';
    const statusHtml = isReady
      ? `<span class="se-status ok">Ready${escapeHtml(mb)}</span>`
      : `<span class="se-status warn">Preloading...</span>`;

    const playLabel =
      this.autoPlayRemaining > 0
        ? `Play Next (${this.autoPlayRemaining}s)`
        : 'Play Next Episode';

    const thumbHtml = ep.thumbnail
      ? `<img class="thumb" src="${escapeHtml(ep.thumbnail)}" alt="${escapeHtml(ep.episodeTitle || epCode)}" referrerpolicy="no-referrer" />`
      : `<div class="thumb" aria-hidden="true">${escapeHtml(epCode)}</div>`;

    this.cardEl.innerHTML = `
      <div class="top">
        ${thumbHtml}
        <div class="meta">
          <div class="kicker"><span>Up Next · ${escapeHtml(epCode)}</span><span>·</span>${statusHtml}</div>
          <div class="ep-title">${escapeHtml(ep.episodeTitle || `${ep.seriesTitle} ${epCode}`)}</div>
          <div class="ep-sub">${escapeHtml(this.preloadState.stream?.displayName || ep.seriesTitle)}</div>
        </div>
      </div>
      <div class="actions">
        <button class="btn primary" data-action="play-next" ${hasTarget ? '' : 'disabled'}>${SE_ICONS.play} <span>${escapeHtml(playLabel)}</span></button>
        <button class="btn" data-action="dismiss">Dismiss</button>
      </div>
    `;

    this.cardEl.querySelector('[data-action="play-next"]')?.addEventListener('click', () => {
      this.playNext();
    });
    this.cardEl.querySelector('[data-action="dismiss"]')?.addEventListener('click', () => {
      this.dismissedVideoId = this.lastCurrentVideoId;
      this.lastShouldShow = false;
      this.lastRenderedSig = '';
      this.clearAutoPlayTimer();
      this.cardEl.classList.remove('visible');
    });
  }

  dispose(): void {
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.clearAutoPlayTimer();
    this.unsubState?.();
    this.host.remove();
  }
}
