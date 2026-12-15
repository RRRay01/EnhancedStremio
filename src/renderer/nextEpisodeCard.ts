import type {
  AppSettings,
  EnhancedBridgeAPI,
  NextEpisodePreloadState,
  PlaybackSnapshot,
} from '../shared/types';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
      'position:fixed;right:24px;bottom:96px;z-index:2147483643;pointer-events:none;font-family:"Segoe UI",system-ui,-apple-system,sans-serif;';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .card {
          pointer-events: auto;
          width: 336px;
          border-radius: 13px;
          background: rgba(14, 13, 22, 0.96);
          border: 1px solid rgba(167, 139, 250, 0.45);
          box-shadow: 0 14px 34px rgba(0, 0, 0, 0.68);
          color: #fff;
          overflow: hidden;
          display: none;
        }
        .card.visible { display: block; }
        .top {
          display: flex;
          gap: 10px;
          padding: 11px 12px;
          align-items: center;
        }
        .thumb {
          width: 82px;
          height: 50px;
          border-radius: 7px;
          object-fit: cover;
          background: rgba(255, 255, 255, 0.08);
          flex-shrink: 0;
        }
        .meta {
          min-width: 0;
          flex: 1;
        }
        .kicker {
          font-size: 10.5px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          color: #c4b5fd;
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .status-pill {
          font-size: 10px;
          font-weight: 700;
          padding: 1px 6px;
          border-radius: 999px;
          background: rgba(34, 197, 94, 0.22);
          color: #86efac;
          border: 1px solid rgba(74, 222, 128, 0.45);
          text-transform: none;
          letter-spacing: 0;
        }
        .status-pill.loading {
          background: rgba(245, 158, 11, 0.2);
          color: #fde68a;
          border-color: rgba(251, 191, 36, 0.4);
        }
        .ep-title {
          margin-top: 3px;
          font-size: 13px;
          font-weight: 700;
          color: #fff;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .ep-sub {
          margin-top: 2px;
          font-size: 11px;
          color: rgba(255, 255, 255, 0.65);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .actions {
          display: flex;
          gap: 7px;
          padding: 0 12px 11px;
        }
        .btn {
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.07);
          color: #e5e7eb;
          border-radius: 8px;
          padding: 7px 11px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
        }
        .btn:hover { background: rgba(255, 255, 255, 0.14); }
        .btn.primary {
          flex: 1;
          border: none;
          background: linear-gradient(135deg, #7c5bf5, #6366f1);
          color: #fff;
          font-weight: 700;
        }
        .btn.primary:hover { filter: brightness(1.1); }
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

  onPlaybackUpdate(snap: PlaybackSnapshot): void {
    this.attachToViewport();
    this.lastPaused = snap.paused;
    if (!this.settings.player.preloadNextEpisode || !snap.isPlayerRoute || !snap.media) {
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
      this.hideAndCancel();
      return;
    }

    const currentVideoId = `${m.imdbId}:${m.season}:${m.episode}`;
    if (currentVideoId !== this.lastCurrentVideoId) {
      this.lastCurrentVideoId = currentVideoId;
      this.lastRenderedSig = '';
      this.clearAutoPlayTimer();
    }

    const remaining = Math.max(0, snap.duration - snap.currentTime);
    const progress = snap.duration > 0 ? snap.currentTime / snap.duration : 0;
    const inOutro = snap.activeSegment?.type === 'outro';

    // Trigger background preload at outro OR last 95s OR >= 88% watched
    const shouldPreload = inOutro || remaining <= 95 || progress >= 0.88;
    if (shouldPreload && this.triggeredVideoId !== currentVideoId) {
      this.triggeredVideoId = currentVideoId;
      void this.bridge.preloadNextEpisode({
        imdbId: m.imdbId,
        season: m.season,
        episode: m.episode,
        seriesTitle: m.title,
      });
    }

    // Show "Up Next" card during outro or final 25s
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
    playBtn.textContent =
      this.autoPlayRemaining > 0
        ? `▶ Play Next (${this.autoPlayRemaining}s)`
        : '▶ Play Next Episode';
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
        ? ` · ${(this.preloadState.bytesPreloaded / (1024 * 1024)).toFixed(1)} MB`
        : '';
    const statusBadge = isReady
      ? `<span class="status-pill">⚡ Preloaded${mb}</span>`
      : `<span class="status-pill loading">Preloading...</span>`;

    const playLabel =
      this.autoPlayRemaining > 0
        ? `▶ Play Next (${this.autoPlayRemaining}s)`
        : '▶ Play Next Episode';

    this.cardEl.innerHTML = `
      <div class="top">
        ${ep.thumbnail ? `<img class="thumb" src="${escapeHtml(ep.thumbnail)}" alt="" />` : ''}
        <div class="meta">
          <div class="kicker">Up Next · ${escapeHtml(epCode)} ${statusBadge}</div>
          <div class="ep-title">${escapeHtml(ep.episodeTitle || `${ep.seriesTitle} ${epCode}`)}</div>
          <div class="ep-sub">${escapeHtml(this.preloadState.stream?.displayName || ep.seriesTitle)}</div>
        </div>
      </div>
      <div class="actions">
        <button class="btn primary" data-action="play-next" ${hasTarget ? '' : 'disabled'}>${escapeHtml(playLabel)}</button>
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
