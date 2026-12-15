import type {
  EnhancedBridgeAPI,
  PlaybackSnapshot,
  WatchPartyRemoteAction,
  WatchPartyState,
} from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Floating Watch Party status pill + collapsible in-player Chat & Quick Sync popover +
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
      'position:fixed;top:56px;right:20px;z-index:2147483643;pointer-events:none;font-family:"Segoe UI",system-ui,-apple-system,sans-serif;';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .stack {
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 8px;
        }
        .pill-wrap { pointer-events: auto; display: none; flex-direction: column; align-items: flex-end; gap: 8px; }
        .pill-wrap.visible { display: flex; }
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 7px 12px;
          border-radius: 999px;
          background: rgba(15, 14, 24, 0.92);
          border: 1px solid rgba(167, 139, 250, 0.5);
          color: #f3f4f6;
          font-size: 12px;
          font-weight: 700;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #4ade80;
          box-shadow: 0 0 8px rgba(74, 222, 128, 0.75);
        }
        .dot.connecting { background: #fbbf24; }
        .dot.error { background: #f87171; }
        .mini-btn {
          border: 1px solid rgba(255, 255, 255, 0.16);
          background: rgba(255, 255, 255, 0.08);
          color: #fff;
          border-radius: 7px;
          padding: 3px 8px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
        }
        .mini-btn:hover { background: rgba(124, 91, 245, 0.35); }
        .chat-box {
          width: 310px;
          border-radius: 12px;
          background: rgba(14, 13, 22, 0.96);
          border: 1px solid rgba(167, 139, 250, 0.35);
          box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
          overflow: hidden;
        }
        .chat-list {
          max-height: 210px;
          overflow-y: auto;
          padding: 10px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .msg {
          font-size: 12px;
          line-height: 1.35;
          color: #e5e7eb;
          word-break: break-word;
        }
        .msg.sys { color: #fde68a; font-style: italic; font-size: 11px; }
        .msg b { color: #c4b5fd; }
        .chat-form {
          display: flex;
          gap: 6px;
          padding: 8px;
          border-top: 1px solid rgba(255, 255, 255, 0.08);
        }
        .chat-input {
          flex: 1;
          background: rgba(255, 255, 255, 0.07);
          border: 1px solid rgba(255, 255, 255, 0.14);
          border-radius: 8px;
          color: #fff;
          padding: 6px 9px;
          font-size: 12px;
          outline: none;
        }
        .toast {
          pointer-events: none;
          padding: 8px 13px;
          border-radius: 10px;
          background: rgba(15, 14, 24, 0.94);
          border: 1px solid rgba(251, 191, 36, 0.45);
          color: #fef3c7;
          font-size: 12px;
          font-weight: 600;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
          opacity: 0;
          transform: translateY(-4px);
          transition: opacity 180ms ease, transform 180ms ease;
        }
        .toast.visible { opacity: 1; transform: translateY(0); }
      </style>
      <div class="stack">
        <div class="pill-wrap">
          <div class="pill">
            <span class="dot" data-dot></span>
            <span data-summary></span>
            <button class="mini-btn" type="button" data-toggle-chat>Chat</button>
            <button class="mini-btn" type="button" data-open-panel>Controls</button>
          </div>
          <div class="chat-box" style="display:none;" data-chat-box>
            <div class="chat-list" data-chat-list></div>
            <form class="chat-form" data-chat-form>
              <input class="chat-input" type="text" placeholder="Message party..." maxlength="240" />
              <button class="mini-btn" type="submit">Send</button>
            </form>
          </div>
        </div>
        <div class="toast"></div>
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
    this.shadow.querySelector('[data-open-panel]')?.addEventListener('click', () => {
      this.onOpenPartyTab();
    });

    const stopKeyLeak = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') e.stopPropagation();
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
      // Keep tracking local time while suppressed so we don't fire a false jump echo when suppression ends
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
    this.summaryEl.textContent = `Party ${this.state.roomCode || ''} · ${this.state.members.length}`;
    this.toggleChatBtn.textContent = this.chatOpen ? 'Hide Chat' : 'Chat';
    this.chatBoxEl.style.display = this.chatOpen ? 'block' : 'none';

    if (this.chatOpen) {
      const recent = this.state.chat.slice(-20);
      const chatSig = recent.map((m) => m.id).join(',');
      if (chatSig !== this.lastChatSig) {
        this.lastChatSig = chatSig;
        this.chatListEl.innerHTML = recent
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
