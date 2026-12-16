import type {
  EnhancedBridgeAPI,
  PlaybackSnapshot,
  WatchPartyRemoteAction,
  WatchPartyState,
} from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';
import { escapeHtml, SE_ICONS, UI_BASE_CSS } from './uiTheme';

/**
 * Floating Watch Party status bar + collapsible in-player Chat popover +
 * real-time playback synchronization controller for both libmpv and HTML5 playback.
 */
export class WatchPartyUI {
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly pillEl: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;
  private readonly dotEl: HTMLSpanElement;
  private readonly summaryEl: HTMLSpanElement;
  private readonly toggleChatBtn: HTMLButtonElement;
  private readonly chatBoxEl: HTMLDivElement;
  private readonly chatListEl: HTMLDivElement;
  private readonly chatInputEl: HTMLInputElement;

  private state: WatchPartyState;
  private chatOpen = false;
  private toastTimer: number | null = null;
  private lastBroadcastPaused: boolean | null = null;
  private lastBroadcastTime = 0;
  private lastBroadcastMediaKey = '';
  private suppressLocalPublishUntil = 0;
  private lastChatSig = '';
  private readonly onFullscreenChange = () => this.attachToViewport();

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    private readonly tracker: PlaybackTracker,
    initialState: WatchPartyState,
    private readonly onOpenPartyTab: () => void,
  ) {
    this.state = initialState;

    this.host = document.createElement('div');
    this.host.id = 'stremio-enhanced-watch-party';
    this.host.style.cssText =
      'position:fixed;top:64px;right:20px;z-index:2147483643;pointer-events:none;';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        ${UI_BASE_CSS}

        .stack {
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 8px;
        }
        .pill-wrap {
          pointer-events: none;
          display: none;
          flex-direction: column;
          align-items: flex-end;
          gap: 8px;
        }
        .pill-wrap.visible {
          display: flex;
          pointer-events: auto;
        }
        .bar {
          height: 36px;
          display: inline-flex;
          align-items: center;
          gap: 10px;
          padding: 0 8px 0 12px;
          border-radius: var(--se-radius-md);
          background: rgba(18, 22, 31, 0.94);
          border: 1px solid var(--se-border-strong);
          backdrop-filter: blur(12px);
          color: var(--se-text);
          font-size: 12px;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
          box-shadow: var(--se-shadow-md);
        }
        .dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: var(--se-ok);
          flex-shrink: 0;
        }
        .dot.connecting { background: var(--se-warn); }
        .dot.error { background: var(--se-err); }
        .summary {
          font-family: var(--se-font-mono);
          font-size: 11.5px;
          color: var(--se-text);
          white-space: nowrap;
        }
        .mini-btn {
          height: 26px;
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text-secondary);
          border-radius: var(--se-radius-sm);
          padding: 0 9px;
          font-size: 11.5px;
          font-weight: 600;
          white-space: nowrap;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          cursor: pointer;
          transition: background 140ms var(--se-ease), color 140ms var(--se-ease);
        }
        .mini-btn:hover {
          background: rgba(255, 255, 255, 0.12);
          color: var(--se-text);
        }
        .mini-btn.primary {
          background: var(--se-accent);
          border-color: var(--se-accent);
          color: var(--se-accent-ink);
          font-weight: 700;
        }
        .mini-btn.primary:hover {
          background: var(--se-accent-hover);
        }

        .chat-box {
          width: 324px;
          max-width: calc(100vw - 36px);
          border-radius: var(--se-radius-lg);
          background: rgba(18, 22, 31, 0.97);
          border: 1px solid var(--se-border-strong);
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(14px);
          overflow: hidden;
        }
        .chat-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 12px;
          border-bottom: 1px solid var(--se-border);
          font-family: var(--se-font-display);
          font-size: 12.5px;
          font-weight: 700;
          color: var(--se-text);
        }
        .chat-list {
          max-height: 220px;
          overflow-y: auto;
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .msg {
          font-size: 12.5px;
          line-height: 1.4;
          color: var(--se-text-secondary);
          word-break: break-word;
        }
        .msg.sys {
          color: var(--se-warn-text);
          font-size: 11.5px;
        }
        .msg b {
          color: var(--se-text);
          font-weight: 600;
        }
        .chat-form {
          display: flex;
          gap: 6px;
          padding: 8px 10px;
          border-top: 1px solid var(--se-border);
        }
        .chat-input {
          flex: 1;
          height: 30px;
          background: var(--se-bg-canvas);
          border: 1px solid var(--se-border-strong);
          border-radius: var(--se-radius-sm);
          color: var(--se-text);
          padding: 0 9px;
          font-size: 12px;
          outline: none;
        }
        .chat-input:focus {
          border-color: var(--se-accent);
        }

        .toast {
          pointer-events: none;
          padding: 9px 13px;
          border-radius: var(--se-radius-md);
          background: rgba(18, 22, 31, 0.96);
          border: 1px solid var(--se-accent-border);
          color: var(--se-text);
          font-size: 12.5px;
          font-weight: 600;
          box-shadow: var(--se-shadow-md);
          opacity: 0;
          transform: translateY(-4px);
          transition: opacity 160ms var(--se-ease), transform 180ms var(--se-ease);
        }
        .toast.visible {
          opacity: 1;
          transform: translateY(0);
        }
      </style>
      <div class="stack">
        <div class="pill-wrap">
          <div class="bar">
            <span class="dot" data-dot></span>
            <span class="summary" data-summary></span>
            <button class="mini-btn" type="button" data-toggle-chat>${SE_ICONS.message} <span>Chat</span></button>
            <button class="mini-btn" type="button" data-open-panel>Controls</button>
          </div>
          <div class="chat-box" style="display:none;" data-chat-box>
            <div class="chat-head">
              <span>Party Chat</span>
              <button class="mini-btn" type="button" data-close-chat aria-label="Close chat">${SE_ICONS.close}</button>
            </div>
            <div class="chat-list" data-chat-list></div>
            <form class="chat-form" data-chat-form>
              <input class="chat-input" type="text" placeholder="Message party..." maxlength="240" />
              <button class="mini-btn primary" type="submit">Send</button>
            </form>
          </div>
        </div>
        <div class="toast" role="status" aria-live="polite"></div>
      </div>
    `;
    this.pillEl = this.shadow.querySelector('.pill-wrap')!;
    this.toastEl = this.shadow.querySelector('.toast')!;
    this.dotEl = this.shadow.querySelector('[data-dot]')!;
    this.summaryEl = this.shadow.querySelector('[data-summary]')!;
    this.toggleChatBtn = this.shadow.querySelector('[data-toggle-chat]')!;
    this.chatBoxEl = this.shadow.querySelector('[data-chat-box]')!;
    this.chatListEl = this.shadow.querySelector('[data-chat-list]')!;
    this.chatInputEl = this.shadow.querySelector('.chat-input')!;

    this.toggleChatBtn.addEventListener('click', () => {
      this.chatOpen = !this.chatOpen;
      this.render();
      if (this.chatOpen) this.chatInputEl.focus();
    });
    this.shadow.querySelector('[data-close-chat]')?.addEventListener('click', () => {
      this.chatOpen = false;
      this.render();
    });
    this.shadow.querySelector('[data-open-panel]')?.addEventListener('click', () => {
      this.onOpenPartyTab();
    });

    const stopKeyLeak = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        this.chatOpen = false;
        this.render();
        return;
      }
      e.stopPropagation();
    };
    this.chatInputEl.addEventListener('keydown', stopKeyLeak);
    this.chatInputEl.addEventListener('keyup', stopKeyLeak);
    this.chatInputEl.addEventListener('keypress', stopKeyLeak);

    this.shadow.querySelector<HTMLFormElement>('[data-chat-form]')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.chatInputEl.value.trim();
      if (!text) return;
      this.chatInputEl.value = '';
      void this.bridge.sendWatchPartyChat(text);
    });
  }

  private attachToViewport(): void {
    const parent = document.fullscreenElement || document.documentElement;
    if (parent && this.host.parentElement !== parent) {
      parent.appendChild(this.host);
    }
  }

  mount(): void {
    this.attachToViewport();
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    this.render();
  }

  setState(next: WatchPartyState): void {
    this.state = next;
    if (next.status === 'idle') {
      this.chatOpen = false;
      this.lastBroadcastMediaKey = '';
      this.lastBroadcastPaused = null;
      this.lastBroadcastTime = 0;
      this.lastChatSig = '';
      this.chatInputEl.value = '';
    }
    this.render();
  }

  showToast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.add('visible');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, 3400);
  }

  onPlaybackUpdate(snap: PlaybackSnapshot): void {
    if (this.state.status !== 'connected' || !this.state.roomCode) return;
    if (!snap.isPlayerRoute || !snap.media?.imdbId) return;
    if (this.state.hostOnlyControl && !this.state.isHost) return;
    if (Date.now() < this.suppressLocalPublishUntil) {
      this.lastBroadcastTime = snap.currentTime;
      this.lastBroadcastPaused = snap.paused;
      return;
    }

    const mediaKey = `${snap.media.imdbId}:${snap.media.season ?? ''}:${snap.media.episode ?? ''}`;
    const mediaChanged = mediaKey !== this.lastBroadcastMediaKey;
    const pauseChanged = this.lastBroadcastPaused !== null && snap.paused !== this.lastBroadcastPaused;
    const jumped = Math.abs(snap.currentTime - this.lastBroadcastTime) > 2.2;

    if (!mediaChanged && !pauseChanged && !jumped) {
      this.lastBroadcastTime = snap.currentTime;
      return;
    }

    this.lastBroadcastMediaKey = mediaKey;
    this.lastBroadcastPaused = snap.paused;
    this.lastBroadcastTime = snap.currentTime;

    const videoId =
      snap.media.type === 'series' &&
      snap.media.season !== undefined &&
      snap.media.episode !== undefined
        ? `${snap.media.imdbId}:${snap.media.season}:${snap.media.episode}`
        : snap.media.imdbId;

    void this.bridge.publishWatchPartyPlayback({
      imdbId: snap.media.imdbId,
      type: snap.media.type === 'movie' ? 'movie' : 'series',
      videoId,
      season: snap.media.season,
      episode: snap.media.episode,
      title: snap.media.title,
      timeSec: snap.currentTime,
      paused: snap.paused,
      force: mediaChanged || pauseChanged || jumped,
    });
  }

  async handleRemoteAction(action: WatchPartyRemoteAction): Promise<void> {
    if (action.message) {
      this.showToast(action.message);
    }

    if (action.kind === 'navigate' && action.imdbId) {
      const type = action.type === 'movie' ? 'movie' : 'series';
      const targetHash =
        type === 'series' && action.videoId && action.videoId.includes(':')
          ? `#/detail/series/${encodeURIComponent(action.imdbId)}/${encodeURIComponent(action.videoId)}`
          : `#/detail/${encodeURIComponent(type)}/${encodeURIComponent(action.imdbId)}`;
      if (window.location.hash !== targetHash) {
        window.location.hash = targetHash;
      }
      return;
    }

    if (action.kind === 'sync') {
      const snap = this.tracker.getSnapshot();
      if (!snap.isPlayerRoute) return;

      this.suppressLocalPublishUntil = Date.now() + 1800;

      if (typeof action.timeSec === 'number' && Math.abs(snap.currentTime - action.timeSec) > 0.75) {
        this.tracker.seek(action.timeSec);
        this.lastBroadcastTime = action.timeSec;
      }

      if (typeof action.paused === 'boolean' && snap.paused !== action.paused) {
        this.lastBroadcastPaused = action.paused;
        this.tracker.setPaused(action.paused);
      }
    }
  }

  private render(): void {
    if (this.state.status === 'idle') {
      this.pillEl.classList.remove('visible');
      return;
    }

    this.pillEl.classList.add('visible');
    const dotCls =
      this.state.status === 'connected'
        ? ''
        : this.state.status === 'connecting'
          ? 'connecting'
          : 'error';
    this.dotEl.className = dotCls ? `dot ${dotCls}` : 'dot';
    this.summaryEl.textContent = `${this.state.roomCode || 'Party'} · ${this.state.members.length}`;
    this.toggleChatBtn.innerHTML = `${SE_ICONS.message} <span>${this.chatOpen ? 'Hide' : 'Chat'}</span>`;
    this.chatBoxEl.style.display = this.chatOpen ? 'block' : 'none';

    if (this.chatOpen) {
      const recent = this.state.chat.slice(-20);
      const chatSig = recent.map((m) => m.id).join(',');
      if (chatSig !== this.lastChatSig) {
        this.lastChatSig = chatSig;
        this.chatListEl.innerHTML =
          recent.length === 0
            ? `<div class="msg sys">No messages yet.</div>`
            : recent
                .map((m) =>
                  m.system
                    ? `<div class="msg sys">${escapeHtml(m.text)}</div>`
                    : `<div class="msg"><b>${escapeHtml(m.nickname)}:</b> ${escapeHtml(m.text)}</div>`,
                )
                .join('');
        this.chatListEl.scrollTop = this.chatListEl.scrollHeight;
      }
    }
  }

  dispose(): void {
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.host.remove();
  }
}
