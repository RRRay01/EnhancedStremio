import type {
  DownloadItem,
  EnhancedBridgeAPI,
  MpvMediaTrack,
  MpvPlaybackState,
} from '../shared/types';
import { escapeHtml, UI_BASE_CSS } from './uiTheme';

const OFFLINE_STYLE_ID = 'se-offline-transparent-style';
const OFFLINE_ROOT_CLASS = 'se-offline-playing';
const IDLE_HIDE_MS = 2800;

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatTrackLabel(track: MpvMediaTrack, fallbackPrefix: string): string {
  const parts: string[] = [];
  if (track.lang) parts.push(track.lang.toUpperCase());
  if (track.title && track.title.toLowerCase() !== (track.lang ?? '').toLowerCase()) {
    parts.push(track.title);
  }
  if (parts.length === 0) {
    parts.push(`${fallbackPrefix} #${track.id}`);
  }
  if (track.external) parts.push('Sidecar');
  else if (track.codec) parts.push(track.codec.toUpperCase());
  return parts.join(' · ');
}

export class OfflinePlayerOverlay {
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly rootEl: HTMLDivElement;
  private readonly titleEl: HTMLDivElement;
  private readonly metaEl: HTMLDivElement;
  private readonly centerBadgeEl: HTMLDivElement;
  private readonly progressTrackEl: HTMLDivElement;
  private readonly progressFillEl: HTMLDivElement;
  private readonly progressThumbEl: HTMLDivElement;
  private readonly progressHoverEl: HTMLDivElement;
  private readonly playPauseBtn: HTMLButtonElement;
  private readonly timeEl: HTMLDivElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly volumeSlider: HTMLInputElement;
  private readonly subBtn: HTMLButtonElement;
  private readonly audioBtn: HTMLButtonElement;
  private readonly fsBtn: HTMLButtonElement;
  private readonly popoverEl: HTMLDivElement;

  private activeItem: DownloadItem | null = null;
  private active = false;
  private playback: MpvPlaybackState = {
    active: false,
    playing: false,
    paused: false,
    buffering: false,
    currentTime: 0,
    duration: 0,
    chapters: [],
    isLocalFile: false,
  };
  private isFullscreen = false;
  private isScrubbing = false;
  private isDraggingVolume = false;
  private lastNonZeroVolume = 100;
  private startingPlay = false;
  private viewportTransparent = false;
  private lastIconStateKey = '';
  private lastPopoverSig = '';
  private progressWrapEl: HTMLDivElement | null = null;
  private scrubRatio = 0;
  private openPopover: 'sub' | 'audio' | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private badgeTimer: ReturnType<typeof setTimeout> | null = null;
  private clickTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubMpv: (() => void) | null = null;
  private styleEl: HTMLStyleElement | null = null;

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    private readonly callbacks: {
      isPanelOpen: () => boolean;
      onOpenSettings: () => void;
      onStateChanged?: (activeFilePath: string | null) => void;
    },
  ) {
    this.host = document.createElement('div');
    this.host.id = 'se-offline-player-host';
    Object.assign(this.host.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483640',
      pointerEvents: 'none',
      display: 'none',
    });

    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.shadow.innerHTML = `
      <style>
        ${UI_BASE_CSS}

        .root {
          position: fixed;
          inset: 0;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          background: transparent;
          pointer-events: auto;
          user-select: none;
          cursor: default;
        }
        .root.idle {
          cursor: none;
        }

        .top-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 16px;
          padding: 18px 24px 36px;
          background: linear-gradient(180deg, rgba(6, 8, 12, 0.86) 0%, rgba(6, 8, 12, 0.35) 65%, rgba(6, 8, 12, 0) 100%);
          transition: opacity 200ms var(--se-ease), transform 200ms var(--se-ease);
        }
        .root.idle .top-bar {
          opacity: 0;
          transform: translateY(-6px);
          pointer-events: none;
        }

        .top-left {
          display: flex;
          align-items: center;
          gap: 14px;
          min-width: 0;
          flex: 1;
        }
        .title-wrap {
          min-width: 0;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .title {
          font-family: var(--se-font-display);
          font-size: 16px;
          font-weight: 700;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          text-shadow: 0 1px 6px rgba(0, 0, 0, 0.7);
        }
        .meta {
          font-size: 12px;
          color: var(--se-text-secondary);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          text-shadow: 0 1px 4px rgba(0, 0, 0, 0.7);
        }

        .top-actions {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-shrink: 0;
        }

        .canvas-hit {
          flex: 1;
          position: relative;
          display: flex;
          align-items: center;
          justify-content: center;
          background: transparent;
        }

        .center-badge {
          width: 68px;
          height: 68px;
          border-radius: 999px;
          display: flex;
          align-items: center;
          justify-content: center;
          background: rgba(11, 13, 18, 0.78);
          border: 1px solid rgba(255, 255, 255, 0.18);
          color: var(--se-text);
          backdrop-filter: blur(10px);
          opacity: 0;
          transform: scale(0.86);
          pointer-events: none;
          transition: opacity 180ms var(--se-ease), transform 180ms var(--se-ease);
        }
        .center-badge.show {
          opacity: 1;
          transform: scale(1);
        }

        .bottom-bar {
          position: relative;
          padding: 40px 24px 20px;
          background: linear-gradient(0deg, rgba(6, 8, 12, 0.9) 0%, rgba(6, 8, 12, 0.45) 68%, rgba(6, 8, 12, 0) 100%);
          display: flex;
          flex-direction: column;
          gap: 12px;
          transition: opacity 200ms var(--se-ease), transform 200ms var(--se-ease);
        }
        .root.idle .bottom-bar {
          opacity: 0;
          transform: translateY(8px);
          pointer-events: none;
        }

        .progress-wrap {
          position: relative;
          height: 20px;
          display: flex;
          align-items: center;
          cursor: pointer;
        }
        .progress-track {
          position: relative;
          width: 100%;
          height: 5px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.22);
          transition: height 120ms var(--se-ease);
        }
        .progress-wrap:hover .progress-track,
        .progress-wrap.scrubbing .progress-track {
          height: 7px;
        }
        .progress-fill {
          position: absolute;
          left: 0;
          top: 0;
          bottom: 0;
          width: 0%;
          border-radius: 999px;
          background: var(--se-accent);
        }
        .progress-thumb {
          position: absolute;
          top: 50%;
          left: 0%;
          width: 14px;
          height: 14px;
          border-radius: 999px;
          background: var(--se-text);
          border: 2px solid var(--se-accent);
          transform: translate(-50%, -50%) scale(0);
          transition: transform 120ms var(--se-ease);
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.6);
        }
        .progress-wrap:hover .progress-thumb,
        .progress-wrap.scrubbing .progress-thumb {
          transform: translate(-50%, -50%) scale(1);
        }
        .progress-hover {
          position: absolute;
          bottom: 24px;
          transform: translateX(-50%);
          padding: 3px 8px;
          border-radius: 6px;
          background: rgba(11, 13, 18, 0.92);
          border: 1px solid var(--se-border-strong);
          color: var(--se-text);
          font-size: 11.5px;
          font-weight: 600;
          pointer-events: none;
          opacity: 0;
          transition: opacity 100ms ease;
        }
        .progress-hover.show {
          opacity: 1;
        }

        .controls-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
        }
        .controls-group {
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .icon-btn {
          height: 36px;
          min-width: 36px;
          padding: 0 10px;
          border-radius: var(--se-radius-md);
          border: 1px solid transparent;
          background: rgba(18, 22, 31, 0.62);
          color: var(--se-text);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          font-size: 12.5px;
          font-weight: 600;
          cursor: pointer;
          backdrop-filter: blur(8px);
          transition: background 140ms var(--se-ease), border-color 140ms var(--se-ease), color 140ms var(--se-ease);
        }
        .icon-btn:hover {
          background: rgba(255, 255, 255, 0.14);
          border-color: var(--se-border-strong);
        }
        .icon-btn.active {
          background: var(--se-accent-soft);
          border-color: var(--se-accent-border);
          color: var(--se-accent);
        }
        .icon-btn.back-btn {
          padding: 0 13px;
          background: rgba(18, 22, 31, 0.84);
          border-color: var(--se-border-strong);
        }
        .icon-btn.primary-play {
          background: var(--se-accent);
          color: var(--se-accent-ink);
          border-color: transparent;
          width: 40px;
          padding: 0;
        }
        .icon-btn.primary-play:hover {
          background: var(--se-accent-hover);
        }

        .time-display {
          font-size: 13px;
          font-weight: 600;
          color: var(--se-text);
          padding: 0 6px;
          text-shadow: 0 1px 4px rgba(0, 0, 0, 0.7);
        }

        .vol-wrap {
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }
        .vol-slider {
          width: 82px;
          accent-color: var(--se-accent);
          cursor: pointer;
        }

        .popover {
          position: absolute;
          right: 24px;
          bottom: 84px;
          width: 280px;
          max-height: 320px;
          overflow-y: auto;
          background: rgba(14, 17, 24, 0.96);
          border: 1px solid var(--se-border-strong);
          border-radius: var(--se-radius-lg);
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(16px);
          padding: 10px;
          display: none;
          flex-direction: column;
          gap: 4px;
        }
        .popover.open {
          display: flex;
        }
        .pop-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 4px 6px 8px;
          border-bottom: 1px solid var(--se-border);
          margin-bottom: 4px;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0.04em;
          text-transform: uppercase;
          color: var(--se-text-muted);
        }
        .pop-item {
          width: 100%;
          text-align: left;
          padding: 8px 10px;
          border-radius: var(--se-radius-sm);
          border: 1px solid transparent;
          background: transparent;
          color: var(--se-text);
          font-size: 12.5px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        .pop-item:hover {
          background: var(--se-bg-hover);
        }
        .pop-item.selected {
          background: var(--se-accent-soft);
          border-color: var(--se-accent-border);
          color: var(--se-accent);
          font-weight: 600;
        }
        .pop-delay {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          margin-top: 6px;
          padding-top: 8px;
          border-top: 1px solid var(--se-border);
          font-size: 12px;
          color: var(--se-text-secondary);
        }
        .delay-btns {
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .mini-btn {
          height: 26px;
          padding: 0 8px;
          border-radius: 6px;
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text);
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
        }
        .mini-btn:hover {
          background: rgba(255, 255, 255, 0.14);
        }
      </style>

      <div class="root" data-root>
        <div class="top-bar" data-controls>
          <div class="top-left">
            <button class="icon-btn back-btn" type="button" data-back title="Exit offline playback (Esc)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg>
              <span>Back</span>
            </button>
            <div class="title-wrap">
              <div class="title" data-title>Offline Video</div>
              <div class="meta se-tabular" data-meta>Offline playback</div>
            </div>
          </div>
          <div class="top-actions">
            <button class="icon-btn" type="button" data-settings title="Enhanced Settings (Alt+S)">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
              <span>Settings</span>
            </button>
          </div>
        </div>

        <div class="canvas-hit" data-canvas>
          <div class="center-badge" data-center-badge></div>
        </div>

        <div class="bottom-bar" data-controls>
          <div class="popover" data-popover></div>

          <div class="progress-wrap" data-progress-wrap>
            <div class="progress-hover se-tabular" data-progress-hover>0:00</div>
            <div class="progress-track" data-progress-track>
              <div class="progress-fill" data-progress-fill></div>
              <div class="progress-thumb" data-progress-thumb></div>
            </div>
          </div>

          <div class="controls-row">
            <div class="controls-group">
              <button class="icon-btn primary-play" type="button" data-play-pause title="Play / Pause (Space)" aria-label="Play or pause"></button>
              <button class="icon-btn" type="button" data-seek-back title="Back 10s (Left Arrow)">-10s</button>
              <button class="icon-btn" type="button" data-seek-fwd title="Forward 10s (Right Arrow)">+10s</button>
              <div class="time-display se-tabular" data-time>0:00 / 0:00</div>
            </div>

            <div class="controls-group">
              <div class="vol-wrap">
                <button class="icon-btn" type="button" data-mute title="Mute / Unmute (M)" aria-label="Mute or unmute"></button>
                <input class="vol-slider" type="range" min="0" max="150" step="1" value="100" data-volume aria-label="Volume" />
              </div>
              <button class="icon-btn" type="button" data-sub-menu title="Subtitles">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 15h4"/><path d="M15 15h2"/><path d="M7 11h2"/><path d="M13 11h4"/></svg>
                <span>Subs</span>
              </button>
              <button class="icon-btn" type="button" data-audio-menu title="Audio Track">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
                <span>Audio</span>
              </button>
              <button class="icon-btn" type="button" data-fullscreen title="Fullscreen (F)" aria-label="Toggle fullscreen"></button>
            </div>
          </div>
        </div>
      </div>
    `;

    this.rootEl = this.shadow.querySelector('[data-root]')!;
    this.titleEl = this.shadow.querySelector('[data-title]')!;
    this.metaEl = this.shadow.querySelector('[data-meta]')!;
    this.centerBadgeEl = this.shadow.querySelector('[data-center-badge]')!;
    this.progressTrackEl = this.shadow.querySelector('[data-progress-track]')!;
    this.progressFillEl = this.shadow.querySelector('[data-progress-fill]')!;
    this.progressThumbEl = this.shadow.querySelector('[data-progress-thumb]')!;
    this.progressHoverEl = this.shadow.querySelector('[data-progress-hover]')!;
    this.playPauseBtn = this.shadow.querySelector('[data-play-pause]')!;
    this.timeEl = this.shadow.querySelector('[data-time]')!;
    this.muteBtn = this.shadow.querySelector('[data-mute]')!;
    this.volumeSlider = this.shadow.querySelector('[data-volume]')!;
    this.subBtn = this.shadow.querySelector('[data-sub-menu]')!;
    this.audioBtn = this.shadow.querySelector('[data-audio-menu]')!;
    this.fsBtn = this.shadow.querySelector('[data-fullscreen]')!;
    this.popoverEl = this.shadow.querySelector('[data-popover]')!;

    this.bindEvents();
    this.renderControlIcons();
  }

  mount(): void {
    const parent = document.documentElement;
    if (this.host.parentElement !== parent) {
      parent.appendChild(this.host);
    }
    this.unsubMpv?.();
    this.unsubMpv = this.bridge.onMpvPlaybackChanged((state) => {
      this.onPlaybackState(state);
    });
    window.addEventListener('keydown', this.handleKeyDown, true);
  }

  isActive(): boolean {
    return this.active;
  }

  getActiveFilePath(): string | null {
    return this.active && this.activeItem ? this.activeItem.filePath : null;
  }

  async playItem(item: DownloadItem): Promise<{ ok: boolean; error?: string }> {
    if (this.startingPlay) {
      return { ok: false, error: 'Starting another offline video...' };
    }
    this.startingPlay = true;
    try {
      const res = await this.bridge.mpvPlayLocalFile(item.filePath, item.subtitlePaths);
      if (!res.ok) {
        return res;
      }

      this.activeItem = item;
      this.active = true;
      this.isScrubbing = false;
      this.openPopover = null;
      this.lastPopoverSig = '';
      this.popoverEl.classList.remove('open');
      this.progressWrapEl?.classList.remove('scrubbing');
      this.progressHoverEl.classList.remove('show');
      this.progressFillEl.style.width = '0%';
      this.progressThumbEl.style.left = '0%';
      this.timeEl.textContent = '0:00 / 0:00';
      this.titleEl.textContent = item.title || item.fileName || 'Offline Video';
      this.metaEl.textContent = 'Offline · Starting libmpv...';
      this.enableTransparentViewport();
      this.host.style.display = 'block';
      this.renderControlIcons();
      this.pokeActivity();
      this.callbacks.onStateChanged?.(item.filePath);
      return res;
    } finally {
      this.startingPlay = false;
    }
  }

  stop(sendIpc = true): void {
    if (!this.active && !this.activeItem) {
      if (sendIpc) void this.bridge.mpvStopLocalFile();
      return;
    }
    this.active = false;
    this.activeItem = null;
    this.isScrubbing = false;
    this.isDraggingVolume = false;
    this.openPopover = null;
    this.lastPopoverSig = '';
    this.popoverEl.classList.remove('open');
    this.progressWrapEl?.classList.remove('scrubbing');
    this.progressHoverEl.classList.remove('show');
    this.centerBadgeEl.classList.remove('show');
    if (this.clickTimer) {
      clearTimeout(this.clickTimer);
      this.clickTimer = null;
    }
    if (this.badgeTimer) {
      clearTimeout(this.badgeTimer);
      this.badgeTimer = null;
    }
    if (this.isFullscreen) {
      this.isFullscreen = false;
      void this.bridge.mpvSetFullscreen(false);
    }
    this.disableTransparentViewport();
    this.host.style.display = 'none';
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (sendIpc) {
      void this.bridge.mpvStopLocalFile();
    }
    this.callbacks.onStateChanged?.(null);
  }

  private prevHtmlBg = '';
  private prevHtmlBgColor = '';
  private prevBodyBg = '';
  private prevBodyBgColor = '';

  private enableTransparentViewport(): void {
    if (!this.styleEl) {
      const existing = document.getElementById(OFFLINE_STYLE_ID) as HTMLStyleElement | null;
      this.styleEl = existing ?? document.createElement('style');
      this.styleEl.id = OFFLINE_STYLE_ID;
      this.styleEl.textContent = `
        html.${OFFLINE_ROOT_CLASS},
        html.${OFFLINE_ROOT_CLASS} body {
          background: transparent !important;
          background-color: transparent !important;
          background-image: none !important;
          overflow: hidden !important;
        }
        html.${OFFLINE_ROOT_CLASS} body {
          visibility: hidden !important;
          pointer-events: none !important;
        }
        html.${OFFLINE_ROOT_CLASS} body > * {
          display: none !important;
        }
      `;
    }
    if (!this.viewportTransparent) {
      this.prevHtmlBg = document.documentElement.style.background;
      this.prevHtmlBgColor = document.documentElement.style.backgroundColor;
      this.prevBodyBg = document.body?.style.background ?? '';
      this.prevBodyBgColor = document.body?.style.backgroundColor ?? '';
      this.viewportTransparent = true;
    }
    document.documentElement.style.setProperty('background', 'transparent', 'important');
    document.documentElement.style.setProperty('background-color', 'transparent', 'important');
    if (document.body) {
      document.body.style.setProperty('background', 'transparent', 'important');
      document.body.style.setProperty('background-color', 'transparent', 'important');
    }
    // Always append at end of head/documentElement so it overrides any loaded theme CSS
    (document.head || document.documentElement).appendChild(this.styleEl);
    document.documentElement.classList.add(OFFLINE_ROOT_CLASS);
  }

  private disableTransparentViewport(): void {
    document.documentElement.classList.remove(OFFLINE_ROOT_CLASS);
    if (this.viewportTransparent) {
      this.viewportTransparent = false;
      document.documentElement.style.background = this.prevHtmlBg;
      document.documentElement.style.backgroundColor = this.prevHtmlBgColor;
      if (document.body) {
        document.body.style.background = this.prevBodyBg;
        document.body.style.backgroundColor = this.prevBodyBgColor;
      }
    }
    if (this.styleEl && this.styleEl.parentNode) {
      this.styleEl.parentNode.removeChild(this.styleEl);
    }
  }

  private onPlaybackState(state: MpvPlaybackState): void {
    this.playback = state;
    if (!this.active) return;

    // Exit overlay cleanly if libmpv stopped, reached EOF, or switched to an online stream
    if (!state.active || state.isLocalFile === false) {
      this.stop(false);
      return;
    }

    const metaParts: string[] = ['Offline'];
    if (state.height) {
      metaParts.push(state.height >= 2000 ? '4K' : `${state.height}p`);
    }
    if (state.videoCodec) metaParts.push(state.videoCodec.toUpperCase());
    if (state.audioCodec) metaParts.push(state.audioCodec.toUpperCase());
    if (state.hwdec && state.hwdec !== 'no') metaParts.push(`HW (${state.hwdec})`);
    this.metaEl.textContent = metaParts.join(' · ');

    if (!this.isScrubbing) {
      const dur = state.duration > 0 ? state.duration : 0;
      const cur = Math.max(0, Math.min(dur || state.currentTime, state.currentTime));
      const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
      this.progressFillEl.style.width = `${pct}%`;
      this.progressThumbEl.style.left = `${pct}%`;
      this.timeEl.textContent = `${formatClock(cur)} / ${formatClock(dur)}`;
    }

    if (typeof state.volume === 'number') {
      if (state.volume > 0) this.lastNonZeroVolume = state.volume;
      if (!this.isDraggingVolume && this.shadow.activeElement !== this.volumeSlider) {
        this.volumeSlider.value = String(state.volume);
      }
    }

    if (state.paused) {
      this.rootEl.classList.remove('idle');
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
    }

    this.renderControlIcons();
    if (this.openPopover) {
      this.renderPopover();
    }
  }

  private renderControlIcons(): void {
    const muted = Boolean(this.playback.muted) || (this.playback.volume ?? 100) === 0;
    const iconKey = `${this.playback.paused ? 1 : 0}|${muted ? 1 : 0}|${this.isFullscreen ? 1 : 0}|${this.openPopover ?? ''}`;
    if (iconKey === this.lastIconStateKey) return;
    this.lastIconStateKey = iconKey;

    this.playPauseBtn.innerHTML = this.playback.paused
      ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>`
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`;

    this.muteBtn.innerHTML = muted
      ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;

    this.fsBtn.innerHTML = this.isFullscreen
      ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/></svg>`
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>`;

    this.subBtn.classList.toggle('active', this.openPopover === 'sub');
    this.audioBtn.classList.toggle('active', this.openPopover === 'audio');
  }

  private flashCenterBadge(iconHtml: string): void {
    this.centerBadgeEl.innerHTML = iconHtml;
    this.centerBadgeEl.classList.add('show');
    if (this.badgeTimer) clearTimeout(this.badgeTimer);
    this.badgeTimer = setTimeout(() => {
      this.badgeTimer = null;
      this.centerBadgeEl.classList.remove('show');
    }, 520);
  }

  private pokeActivity(): void {
    this.rootEl.classList.remove('idle');
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.active || this.playback.paused || this.openPopover || this.isScrubbing) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active && !this.playback.paused && !this.openPopover && !this.isScrubbing) {
        this.rootEl.classList.add('idle');
      }
    }, IDLE_HIDE_MS);
  }

  private togglePlayPause(): void {
    const nextPaused = !this.playback.paused;
    this.playback = { ...this.playback, paused: nextPaused };
    void this.bridge.mpvSetPaused(nextPaused);
    this.renderControlIcons();
    this.flashCenterBadge(
      nextPaused
        ? `<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`
        : `<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
    );
    this.pokeActivity();
  }

  private seekBy(deltaSec: number): void {
    const dur = this.playback.duration > 0 ? this.playback.duration : 0;
    const base = this.playback.currentTime || 0;
    const target = dur > 0 ? Math.max(0, Math.min(dur, base + deltaSec)) : Math.max(0, base + deltaSec);
    void this.bridge.mpvSeek(target);
    this.pokeActivity();
  }

  private async toggleFullscreen(): Promise<void> {
    const next = !this.isFullscreen;
    const actual = await this.bridge.mpvSetFullscreen(next);
    this.isFullscreen = Boolean(actual);
    this.renderControlIcons();
    this.pokeActivity();
  }

  private togglePopover(kind: 'sub' | 'audio'): void {
    if (this.openPopover === kind) {
      this.openPopover = null;
      this.popoverEl.classList.remove('open');
    } else {
      this.openPopover = kind;
      this.renderPopover();
      this.popoverEl.classList.add('open');
    }
    this.renderControlIcons();
    this.pokeActivity();
  }

  private renderPopover(): void {
    if (this.openPopover === 'sub') {
      const tracks = this.playback.subTracks ?? [];
      const delay = this.playback.subDelay ?? 0;
      const sig = `sub|${delay.toFixed(2)}|${tracks.map((t) => `${t.id}:${t.selected ? 1 : 0}:${t.lang ?? ''}:${t.title ?? ''}:${t.codec ?? ''}:${t.external ? 1 : 0}`).join(',')}`;
      if (sig === this.lastPopoverSig) return;
      this.lastPopoverSig = sig;

      const anySelected = tracks.some((t) => t.selected);
      const delayText = `${delay >= 0 ? '+' : ''}${delay.toFixed(1)}s`;
      const rows = [
        `<button class="pop-item ${!anySelected ? 'selected' : ''}" type="button" data-pick-sub="no"><span>Off</span>${!anySelected ? '<span>✓</span>' : ''}</button>`,
        ...tracks.map(
          (t) => `
            <button class="pop-item ${t.selected ? 'selected' : ''}" type="button" data-pick-sub="${t.id}">
              <span>${escapeHtml(formatTrackLabel(t, 'Subtitle'))}</span>
              ${t.selected ? '<span>✓</span>' : ''}
            </button>
          `,
        ),
      ].join('');

      this.popoverEl.innerHTML = `
        <div class="pop-head"><span>Subtitles (${tracks.length})</span></div>
        ${rows}
        <div class="pop-delay">
          <span>Delay: <strong class="se-tabular">${escapeHtml(delayText)}</strong></span>
          <div class="delay-btns">
            <button class="mini-btn" type="button" data-sub-delay-delta="-0.2">-0.2s</button>
            <button class="mini-btn" type="button" data-sub-delay-reset="1">0</button>
            <button class="mini-btn" type="button" data-sub-delay-delta="0.2">+0.2s</button>
          </div>
        </div>
      `;
      return;
    }

    if (this.openPopover === 'audio') {
      const tracks = this.playback.audioTracks ?? [];
      const sig = `audio|${tracks.map((t) => `${t.id}:${t.selected ? 1 : 0}:${t.lang ?? ''}:${t.title ?? ''}:${t.codec ?? ''}`).join(',')}`;
      if (sig === this.lastPopoverSig) return;
      this.lastPopoverSig = sig;

      const rows =
        tracks.length === 0
          ? `<div style="padding:8px 6px; font-size:12px; color:var(--se-text-muted);">No selectable audio tracks found.</div>`
          : tracks
              .map(
                (t) => `
                  <button class="pop-item ${t.selected ? 'selected' : ''}" type="button" data-pick-audio="${t.id}">
                    <span>${escapeHtml(formatTrackLabel(t, 'Audio'))}</span>
                    ${t.selected ? '<span>✓</span>' : ''}
                  </button>
                `,
              )
              .join('');

      this.popoverEl.innerHTML = `
        <div class="pop-head"><span>Audio Tracks (${tracks.length})</span></div>
        ${rows}
      `;
    }
  }

  private toggleMute(): void {
    const currentlySilent = Boolean(this.playback.muted) || (this.playback.volume ?? 100) === 0;
    if (currentlySilent) {
      const restoreVol = this.lastNonZeroVolume > 0 ? this.lastNonZeroVolume : 100;
      this.playback = { ...this.playback, muted: false, volume: restoreVol };
      this.volumeSlider.value = String(restoreVol);
      void this.bridge.mpvSetVolume(restoreVol);
      void this.bridge.mpvSetMuted(false);
    } else {
      if ((this.playback.volume ?? 100) > 0) {
        this.lastNonZeroVolume = this.playback.volume ?? 100;
      }
      this.playback = { ...this.playback, muted: true };
      void this.bridge.mpvSetMuted(true);
    }
    this.renderControlIcons();
    this.pokeActivity();
  }

  private bindEvents(): void {
    this.rootEl.addEventListener('mousemove', () => this.pokeActivity());

    const canvas = this.shadow.querySelector<HTMLDivElement>('[data-canvas]')!;
    canvas.addEventListener('click', () => {
      if (this.openPopover) {
        this.openPopover = null;
        this.popoverEl.classList.remove('open');
        this.renderControlIcons();
        return;
      }
      if (this.clickTimer) {
        clearTimeout(this.clickTimer);
        this.clickTimer = null;
        void this.toggleFullscreen();
        return;
      }
      this.clickTimer = setTimeout(() => {
        this.clickTimer = null;
        this.togglePlayPause();
      }, 210);
    });

    this.shadow.querySelector('[data-back]')?.addEventListener('click', () => {
      this.stop(true);
    });

    this.shadow.querySelector('[data-settings]')?.addEventListener('click', () => {
      this.callbacks.onOpenSettings();
    });

    this.playPauseBtn.addEventListener('click', () => this.togglePlayPause());
    this.shadow.querySelector('[data-seek-back]')?.addEventListener('click', () => this.seekBy(-10));
    this.shadow.querySelector('[data-seek-fwd]')?.addEventListener('click', () => this.seekBy(10));

    this.popoverEl.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const pickSub = target.closest<HTMLButtonElement>('[data-pick-sub]');
      if (pickSub) {
        const val = pickSub.dataset.pickSub ?? 'no';
        void this.bridge.mpvSetSubtitleTrack(val === 'no' ? 'no' : Number(val));
        this.openPopover = null;
        this.lastPopoverSig = '';
        this.popoverEl.classList.remove('open');
        this.renderControlIcons();
        return;
      }
      const delayDelta = target.closest<HTMLButtonElement>('[data-sub-delay-delta]');
      if (delayDelta) {
        const delta = Number(delayDelta.dataset.subDelayDelta ?? 0);
        const nextDelay = Math.round(((this.playback.subDelay ?? 0) + delta) * 100) / 100;
        this.playback = { ...this.playback, subDelay: nextDelay };
        void this.bridge.mpvSetSubDelay(nextDelay);
        this.renderPopover();
        return;
      }
      if (target.closest('[data-sub-delay-reset]')) {
        this.playback = { ...this.playback, subDelay: 0 };
        void this.bridge.mpvSetSubDelay(0);
        this.renderPopover();
        return;
      }
      const pickAudio = target.closest<HTMLButtonElement>('[data-pick-audio]');
      if (pickAudio) {
        const val = Number(pickAudio.dataset.pickAudio);
        if (Number.isFinite(val)) {
          void this.bridge.mpvSetAudioTrack(val);
        }
        this.openPopover = null;
        this.lastPopoverSig = '';
        this.popoverEl.classList.remove('open');
        this.renderControlIcons();
      }
    });

    this.muteBtn.addEventListener('click', () => this.toggleMute());

    this.volumeSlider.addEventListener('pointerdown', () => {
      this.isDraggingVolume = true;
    });
    const endVolumeDrag = () => {
      this.isDraggingVolume = false;
    };
    this.volumeSlider.addEventListener('pointerup', endVolumeDrag);
    this.volumeSlider.addEventListener('pointercancel', endVolumeDrag);
    this.volumeSlider.addEventListener('change', endVolumeDrag);
    this.volumeSlider.addEventListener('input', () => {
      const vol = Number(this.volumeSlider.value);
      if (vol > 0) this.lastNonZeroVolume = vol;
      this.playback = { ...this.playback, volume: vol, muted: vol === 0 };
      void this.bridge.mpvSetVolume(vol);
      if (vol > 0) void this.bridge.mpvSetMuted(false);
      this.renderControlIcons();
      this.pokeActivity();
    });

    this.subBtn.addEventListener('click', () => this.togglePopover('sub'));
    this.audioBtn.addEventListener('click', () => this.togglePopover('audio'));
    this.fsBtn.addEventListener('click', () => {
      void this.toggleFullscreen();
    });

    const progressWrap = this.shadow.querySelector<HTMLDivElement>('[data-progress-wrap]')!;
    this.progressWrapEl = progressWrap;
    const computeRatio = (clientX: number): number => {
      const rect = this.progressTrackEl.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };

    const updateScrubVisual = (ratio: number) => {
      const pct = ratio * 100;
      this.progressFillEl.style.width = `${pct}%`;
      this.progressThumbEl.style.left = `${pct}%`;
      const dur = this.playback.duration > 0 ? this.playback.duration : 0;
      this.timeEl.textContent = `${formatClock(dur * ratio)} / ${formatClock(dur)}`;
    };

    progressWrap.addEventListener('mousemove', (ev) => {
      const ratio = computeRatio(ev.clientX);
      const dur = this.playback.duration > 0 ? this.playback.duration : 0;
      this.progressHoverEl.textContent = formatClock(dur * ratio);
      this.progressHoverEl.style.left = `${ratio * 100}%`;
      this.progressHoverEl.classList.add('show');
    });

    progressWrap.addEventListener('mouseleave', () => {
      if (!this.isScrubbing) {
        this.progressHoverEl.classList.remove('show');
      }
    });

    progressWrap.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      this.isScrubbing = true;
      progressWrap.classList.add('scrubbing');
      progressWrap.setPointerCapture(ev.pointerId);
      this.scrubRatio = computeRatio(ev.clientX);
      updateScrubVisual(this.scrubRatio);
      this.pokeActivity();
    });

    progressWrap.addEventListener('pointermove', (ev) => {
      if (!this.isScrubbing) return;
      this.scrubRatio = computeRatio(ev.clientX);
      updateScrubVisual(this.scrubRatio);
    });

    const commitScrub = (ev: PointerEvent) => {
      if (!this.isScrubbing) return;
      this.isScrubbing = false;
      progressWrap.classList.remove('scrubbing');
      this.progressHoverEl.classList.remove('show');
      try {
        progressWrap.releasePointerCapture(ev.pointerId);
      } catch {
        // Ignore
      }
      const dur = this.playback.duration > 0 ? this.playback.duration : 0;
      if (dur > 0) {
        void this.bridge.mpvSeek(dur * this.scrubRatio);
      }
      this.pokeActivity();
    };

    progressWrap.addEventListener('pointerup', commitScrub);
    progressWrap.addEventListener('pointercancel', commitScrub);
    progressWrap.addEventListener('lostpointercapture', () => {
      if (this.isScrubbing) {
        this.isScrubbing = false;
        progressWrap.classList.remove('scrubbing');
        this.progressHoverEl.classList.remove('show');
      }
    });
  }

  private isEditableTarget(ev: KeyboardEvent): boolean {
    const shadowActive = this.shadow.activeElement as HTMLElement | null;
    if (
      shadowActive &&
      (shadowActive.tagName === 'INPUT' ||
        shadowActive.tagName === 'TEXTAREA' ||
        shadowActive.tagName === 'SELECT' ||
        shadowActive.isContentEditable)
    ) {
      return true;
    }
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
    for (const node of path) {
      if (
        node instanceof HTMLElement &&
        (node.tagName === 'INPUT' ||
          node.tagName === 'TEXTAREA' ||
          node.tagName === 'SELECT' ||
          node.isContentEditable)
      ) {
        return true;
      }
    }
    return false;
  }

  private readonly handleKeyDown = (ev: KeyboardEvent): void => {
    if (!this.active || ev.defaultPrevented || this.callbacks.isPanelOpen()) return;
    if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
    if (this.isEditableTarget(ev)) return;

    if (ev.key === ' ' || ev.key === 'k' || ev.key === 'K') {
      ev.preventDefault();
      ev.stopPropagation();
      this.togglePlayPause();
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      ev.stopPropagation();
      this.seekBy(ev.shiftKey ? -30 : -5);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      ev.stopPropagation();
      this.seekBy(ev.shiftKey ? 30 : 5);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      ev.stopPropagation();
      const nextVol = Math.min(150, (this.playback.volume ?? 100) + 5);
      void this.bridge.mpvSetVolume(nextVol);
      this.pokeActivity();
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      ev.stopPropagation();
      const nextVol = Math.max(0, (this.playback.volume ?? 100) - 5);
      void this.bridge.mpvSetVolume(nextVol);
      this.pokeActivity();
    } else if (ev.key === 'm' || ev.key === 'M') {
      ev.preventDefault();
      ev.stopPropagation();
      this.toggleMute();
    } else if (ev.key === 'f' || ev.key === 'F') {
      ev.preventDefault();
      ev.stopPropagation();
      void this.toggleFullscreen();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      if (this.openPopover) {
        this.openPopover = null;
        this.popoverEl.classList.remove('open');
        this.renderControlIcons();
      } else if (this.isFullscreen) {
        void this.toggleFullscreen();
      } else {
        this.stop(true);
      }
    }
  };
}
