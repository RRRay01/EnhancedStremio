import { buildStremioPlayerHashUrl } from '../shared/streamScorer';
import type {
  EnhancedBridgeAPI,
  PlaybackSnapshot,
  RankedStream,
  WatchPartyRemoteAction,
  WatchPartyState,
} from '../shared/types';
import { computeExpectedPartyTime, evaluatePartyDriftAction } from '../shared/watchPartySync';
import type { PlaybackTracker } from './playbackTracker';
import { decodeStremioPlayerStreamFromHash } from './stremioHash';
import { escapeHtml, SE_ICONS, setOverlaySlotVar, UI_BASE_CSS } from './uiTheme';

interface ActiveSyncAnchor {
  imdbId: string;
  videoId: string;
  baseTimeSec: number;
  receivedAt: number;
  paused: boolean;
  baseRate: number;
  postSeekPending: boolean;
  postSeekStartedAt: number;
  postSeekTargetTime: number;
  postSeekAttempts: number;
  lastObservedTime: number;
}

interface ActiveStreamHint {
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  bingeGroup?: string;
}

interface PendingRemoteSync {
  imdbId: string;
  type: 'movie' | 'series';
  videoId: string;
  title?: string;
  timeSec: number;
  paused: boolean;
  playbackRate: number;
  sentAt: number;
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  bingeGroup?: string;
  appliedCount: number;
  lastApplyAt: number;
  createdAt: number;
}

async function decodeActiveStreamHintFromHash(hash: string): Promise<ActiveStreamHint> {
  const parsed = await decodeStremioPlayerStreamFromHash(hash);
  if (!parsed) return {};
  const hint: ActiveStreamHint = {};
  if (parsed.infoHash) {
    hint.infoHash = parsed.infoHash;
  }
  if (typeof parsed.fileIdx === 'number') {
    hint.fileIdx = parsed.fileIdx;
  }
  if (parsed.behaviorHints?.bingeGroup && parsed.behaviorHints.bingeGroup.trim()) {
    hint.bingeGroup = parsed.behaviorHints.bingeGroup.trim().slice(0, 160);
  }
  const rawFilename =
    parsed.behaviorHints?.filename && parsed.behaviorHints.filename.trim()
      ? parsed.behaviorHints.filename.trim()
      : parsed.title
        ? parsed.title.split('\n')[0]?.trim() || ''
        : '';
  if (rawFilename) {
    hint.filename = rawFilename.slice(0, 200);
  }
  return hint;
}

function normalizeMatchToken(val?: string): string {
  return (val || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function pickBestMatchingPartyStream(
  streams: RankedStream[],
  recommended: RankedStream | null,
  hint: ActiveStreamHint,
): RankedStream | null {
  if (streams.length === 0) return recommended;

  if (hint.infoHash) {
    const targetHash = hint.infoHash.toLowerCase();
    const exactWithIdx = streams.find(
      (s) =>
        s.stream.infoHash?.toLowerCase() === targetHash &&
        (hint.fileIdx === undefined || s.stream.fileIdx === hint.fileIdx),
    );
    if (exactWithIdx) return exactWithIdx;
    const hashMatch = streams.find((s) => s.stream.infoHash?.toLowerCase() === targetHash);
    if (hashMatch) return hashMatch;
  }

  if (hint.bingeGroup) {
    const bgMatch = streams.find((s) => s.stream.behaviorHints?.bingeGroup === hint.bingeGroup);
    if (bgMatch) return bgMatch;
  }

  const targetFile = normalizeMatchToken(hint.filename);
  if (targetFile.length >= 8) {
    const fileMatch = streams.find((s) => {
      const cand = normalizeMatchToken(s.stream.behaviorHints?.filename || s.displayTitle);
      return cand.length >= 8 && (cand === targetFile || cand.includes(targetFile) || targetFile.includes(cand));
    });
    if (fileMatch) return fileMatch;
  }

  return recommended ?? streams[0] ?? null;
}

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
  private lastBroadcastSentAt = 0;
  private suppressLocalPublishUntil = 0;
  private lastChatSig = '';
  private pendingRemoteSync: PendingRemoteSync | null = null;
  private syncAnchor: ActiveSyncAnchor | null = null;
  private activeCatchupRate: number | null = null;
  private lastObservedBuffering = false;
  private launchingMediaKey = '';
  private launchSeq = 0;
  private detailAutoClickTimer: number | null = null;
  private launchStuckTimer: number | null = null;
  private cachedHintHash = '';
  private cachedStreamHint: ActiveStreamHint = {};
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
      'position:fixed;top:64px;right:20px;z-index:2147483647;pointer-events:none;';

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
          max-width: calc(100vw - 40px);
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
          overflow: hidden;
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
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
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
          min-width: 0;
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
          max-width: min(360px, calc(100vw - 40px));
          padding: 9px 13px;
          border-radius: var(--se-radius-md);
          background: rgba(18, 22, 31, 0.96);
          border: 1px solid var(--se-accent-border);
          color: var(--se-text);
          font-size: 12.5px;
          font-weight: 600;
          line-height: 1.4;
          overflow-wrap: break-word;
          word-break: break-word;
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
        e.preventDefault();
        e.stopPropagation();
        if (e.type === 'keydown' && this.chatOpen) {
          this.chatOpen = false;
          this.render();
        }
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
    const prevStatus = this.state.status;
    const prevMembersCount = this.state.members.length;
    this.state = next;
    if (next.status === 'idle') {
      this.launchSeq++;
      this.chatOpen = false;
      this.lastBroadcastMediaKey = '';
      this.lastBroadcastPaused = null;
      this.lastBroadcastTime = 0;
      this.lastBroadcastSentAt = 0;
      this.lastChatSig = '';
      this.pendingRemoteSync = null;
      this.syncAnchor = null;
      this.lastObservedBuffering = false;
      this.resetCatchupSpeed(1);
      this.launchingMediaKey = '';
      this.clearDetailAutoClick();
      this.clearLaunchStuckTimer();
      this.chatInputEl.value = '';
    } else if (next.status === 'connected' && next.isHost) {
      // If Host created a room while already watching OR a new guest joined, immediately push fresh playback state
      const justConnected = prevStatus !== 'connected';
      const memberJoined = next.members.length > prevMembersCount;
      if (justConnected || memberJoined) {
        const snap = this.tracker.getSnapshot();
        if (snap.isPlayerRoute && snap.media?.imdbId) {
          this.publishSnapshotNow(snap, true);
        }
      }
    }
    this.render();
  }

  showToast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.add('visible');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, 3600);
  }

  private getSnapshotVideoId(snap: PlaybackSnapshot): string {
    if (!snap.media?.imdbId) return '';
    return snap.media.type === 'series' &&
      snap.media.season !== undefined &&
      snap.media.episode !== undefined
      ? `${snap.media.imdbId}:${snap.media.season}:${snap.media.episode}`
      : snap.media.imdbId;
  }

  private async resolveActiveStreamHint(hash: string): Promise<ActiveStreamHint> {
    if (!hash || !hash.startsWith('#/player/')) return {};
    if (hash === this.cachedHintHash) return this.cachedStreamHint;
    const decoded = await decodeActiveStreamHintFromHash(hash);
    this.cachedHintHash = hash;
    this.cachedStreamHint = decoded;
    return decoded;
  }

  private applyPlaybackRate(targetRate: number, baseRate = 1): void {
    const cleanBase = Number.isFinite(baseRate) && baseRate > 0 ? baseRate : 1;
    const isRestoringBase = Math.abs(targetRate - cleanBase) < 0.002;
    if (isRestoringBase) {
      if (this.activeCatchupRate !== null) {
        this.tracker.setPlaybackRate(cleanBase);
        this.activeCatchupRate = null;
      }
      return;
    }
    if (
      this.activeCatchupRate === null ||
      Math.abs(this.activeCatchupRate - targetRate) >= 0.008
    ) {
      if (this.tracker.setPlaybackRate(targetRate)) {
        this.activeCatchupRate = targetRate;
      }
    }
  }

  private resetCatchupSpeed(restoreRate = 1): void {
    if (this.activeCatchupRate !== null) {
      this.tracker.setPlaybackRate(restoreRate);
      this.activeCatchupRate = null;
    }
  }

  private publishSnapshotNow(snap: PlaybackSnapshot, force: boolean, isHeartbeat = false): void {
    if (!snap.media?.imdbId) return;
    const videoId = this.getSnapshotVideoId(snap);
    const mediaKey = `${snap.media.imdbId}:${snap.media.season ?? ''}:${snap.media.episode ?? ''}`;
    const currentHash = window.location.hash;
    const publishedRate =
      this.activeCatchupRate !== null
        ? (this.syncAnchor?.baseRate ?? 1)
        : (snap.playbackRate ?? 1);

    this.lastBroadcastMediaKey = mediaKey;
    this.lastBroadcastPaused = snap.paused;
    this.lastBroadcastTime = snap.currentTime;
    this.lastBroadcastSentAt = Date.now();

    const payloadBase = {
      inPlayer: true as const,
      imdbId: snap.media.imdbId,
      type: (snap.media.type === 'movie' ? 'movie' : 'series') as 'movie' | 'series',
      videoId,
      season: snap.media.season,
      episode: snap.media.episode,
      title: snap.media.title,
      timeSec: snap.currentTime,
      paused: snap.paused,
      playbackRate: publishedRate,
      isHeartbeat,
      force,
    };

    if (currentHash === this.cachedHintHash) {
      void this.bridge.publishWatchPartyPlayback({
        ...payloadBase,
        infoHash: this.cachedStreamHint.infoHash,
        fileIdx: this.cachedStreamHint.fileIdx,
        filename: this.cachedStreamHint.filename,
        bingeGroup: this.cachedStreamHint.bingeGroup,
      });
      return;
    }

    const expectedImdbId = snap.media.imdbId;
    void this.resolveActiveStreamHint(currentHash).then((hint) => {
      if (this.state.status !== 'connected') return;
      // Re-read the live playback snapshot after awaiting hash decoding so timeSec is never stale
      const fresh = this.tracker.getSnapshot();
      if (!fresh.isPlayerRoute || fresh.media?.imdbId !== expectedImdbId) return;
      const freshRate =
        this.activeCatchupRate !== null
          ? (this.syncAnchor?.baseRate ?? 1)
          : (fresh.playbackRate ?? publishedRate);
      this.lastBroadcastPaused = fresh.paused;
      this.lastBroadcastTime = fresh.currentTime;
      this.lastBroadcastSentAt = Date.now();
      void this.bridge.publishWatchPartyPlayback({
        ...payloadBase,
        timeSec: fresh.currentTime,
        paused: fresh.paused,
        playbackRate: freshRate,
        infoHash: hint.infoHash,
        fileIdx: hint.fileIdx,
        filename: hint.filename,
        bingeGroup: hint.bingeGroup,
      });
    });
  }

  private clearDetailAutoClick(): void {
    if (this.detailAutoClickTimer !== null) {
      window.clearInterval(this.detailAutoClickTimer);
      this.detailAutoClickTimer = null;
    }
  }

  private clearLaunchStuckTimer(): void {
    if (this.launchStuckTimer !== null) {
      window.clearTimeout(this.launchStuckTimer);
      this.launchStuckTimer = null;
    }
  }

  private applyPendingRemoteSyncIfReady(snap: PlaybackSnapshot): void {
    const pending = this.pendingRemoteSync;
    if (!pending) return;

    // Expire stale pending sync after 90s
    if (Date.now() - pending.createdAt > 90_000) {
      this.pendingRemoteSync = null;
      return;
    }

    if (!snap.isPlayerRoute || !snap.media?.imdbId) return;
    const currentVideoId = this.getSnapshotVideoId(snap);
    if (snap.media.imdbId !== pending.imdbId || currentVideoId !== pending.videoId) {
      return;
    }

    // Wait until the video stream has initialized so seeks aren't ignored by mpv/HTML5
    const playerReady =
      snap.duration > 0 || snap.currentTime > 0.15 || (!snap.paused && pending.appliedCount === 0);
    if (!playerReady) return;

    const now = Date.now();
    if (pending.lastApplyAt > 0 && now - pending.lastApplyAt < 750) return;

    const expectedTime = computeExpectedPartyTime(
      pending.timeSec,
      pending.paused,
      pending.sentAt,
      pending.playbackRate,
      now,
    );

    const decision = evaluatePartyDriftAction({
      localTimeSec: snap.currentTime,
      expectedTimeSec: expectedTime,
      paused: pending.paused,
      isHeartbeat: false,
      baseRate: pending.playbackRate,
      catchupActive: this.activeCatchupRate !== null,
    });

    this.suppressLocalPublishUntil = now + 2600;
    pending.lastApplyAt = now;

    if (decision.action === 'seek' && decision.targetTimeSec !== undefined) {
      this.resetCatchupSpeed(pending.playbackRate);
      this.tracker.seek(decision.targetTimeSec, { exact: true });
      this.lastBroadcastTime = decision.targetTimeSec;
    } else if (decision.action === 'rate') {
      this.applyPlaybackRate(decision.targetRate, pending.playbackRate);
    } else {
      this.applyPlaybackRate(pending.playbackRate, pending.playbackRate);
    }

    if (snap.paused !== pending.paused) {
      this.lastBroadcastPaused = pending.paused;
      this.tracker.setPaused(pending.paused);
    }

    this.syncAnchor = {
      imdbId: pending.imdbId,
      videoId: pending.videoId,
      baseTimeSec: expectedTime,
      receivedAt: now,
      paused: pending.paused,
      baseRate: pending.playbackRate,
      postSeekPending: decision.action === 'seek' && !pending.paused,
      postSeekStartedAt: now,
      postSeekTargetTime: decision.targetTimeSec ?? expectedTime,
      postSeekAttempts: 0,
      lastObservedTime: decision.targetTimeSec ?? snap.currentTime,
    };

    if (snap.duration > 0) {
      pending.appliedCount++;
      if (Math.abs(decision.driftSec) <= 0.35 || pending.appliedCount >= 3) {
        this.pendingRemoteSync = null;
      }
    }
  }

  private maintainLiveSync(snap: PlaybackSnapshot): void {
    const anchor = this.syncAnchor;
    if (!anchor || this.pendingRemoteSync || !snap.media?.imdbId) return;

    const currentVideoId = this.getSnapshotVideoId(snap);
    if (snap.media.imdbId !== anchor.imdbId || currentVideoId !== anchor.videoId) {
      this.syncAnchor = null;
      this.resetCatchupSpeed(1);
      return;
    }

    const now = Date.now();
    if (now - anchor.receivedAt > 12_000) {
      this.syncAnchor = null;
      this.resetCatchupSpeed(anchor.baseRate);
      return;
    }

    if (anchor.paused || snap.paused) {
      this.resetCatchupSpeed(anchor.baseRate);
      anchor.postSeekPending = false;
      anchor.lastObservedTime = snap.currentTime;
      return;
    }

    // In shared-control mode, stop overriding if the local user manually scrubbed away
    const canControl = this.state.isHost || !this.state.hostOnlyControl;
    if (
      canControl &&
      now > this.suppressLocalPublishUntil &&
      Math.abs(snap.currentTime - anchor.lastObservedTime) > 1.5
    ) {
      this.syncAnchor = null;
      this.resetCatchupSpeed(anchor.baseRate);
      return;
    }

    if (anchor.postSeekPending) {
      const elapsedSinceSeek = now - anchor.postSeekStartedAt;
      if (elapsedSinceSeek > 6500) {
        anchor.postSeekPending = false;
      } else if (snap.buffering || elapsedSinceSeek < 350) {
        anchor.lastObservedTime = snap.currentTime;
        return;
      } else {
        const playbackAdvancing =
          snap.currentTime > anchor.postSeekTargetTime + 0.08 || elapsedSinceSeek >= 2000;
        if (!playbackAdvancing) {
          anchor.lastObservedTime = snap.currentTime;
          return;
        }
        anchor.postSeekPending = false;
        const expectedTime = computeExpectedPartyTime(
          anchor.baseTimeSec,
          false,
          anchor.receivedAt,
          anchor.baseRate,
          now,
        );
        const decision = evaluatePartyDriftAction({
          localTimeSec: snap.currentTime,
          expectedTimeSec: expectedTime,
          paused: false,
          isHeartbeat: true,
          baseRate: anchor.baseRate,
          catchupActive: this.activeCatchupRate !== null,
        });
        if (decision.action === 'seek' && decision.targetTimeSec !== undefined) {
          if (anchor.postSeekAttempts < 1) {
            // One fast exact catchup jump (usually served from libmpv's in-RAM demuxer cache)
            anchor.postSeekAttempts++;
            this.resetCatchupSpeed(anchor.baseRate);
            this.suppressLocalPublishUntil = now + 2000;
            this.tracker.seek(decision.targetTimeSec, { exact: true });
            this.lastBroadcastTime = decision.targetTimeSec;
            anchor.postSeekPending = true;
            anchor.postSeekStartedAt = now;
            anchor.postSeekTargetTime = decision.targetTimeSec;
          } else {
            // Never loop seeks on slow connections — glide the remainder smoothly via speed
            const fallbackRate =
              decision.driftSec > 0 ? anchor.baseRate * 1.06 : anchor.baseRate * 0.94;
            this.applyPlaybackRate(fallbackRate, anchor.baseRate);
          }
        } else if (decision.action === 'rate') {
          this.applyPlaybackRate(decision.targetRate, anchor.baseRate);
        } else {
          this.applyPlaybackRate(anchor.baseRate, anchor.baseRate);
        }
      }
      anchor.lastObservedTime = snap.currentTime;
      return;
    }

    if (this.activeCatchupRate !== null && !snap.buffering) {
      const expectedTime = computeExpectedPartyTime(
        anchor.baseTimeSec,
        false,
        anchor.receivedAt,
        anchor.baseRate,
        now,
      );
      const decision = evaluatePartyDriftAction({
        localTimeSec: snap.currentTime,
        expectedTimeSec: expectedTime,
        paused: false,
        isHeartbeat: true,
        baseRate: anchor.baseRate,
        catchupActive: true,
      });
      if (decision.action === 'none') {
        this.applyPlaybackRate(anchor.baseRate, anchor.baseRate);
      } else if (decision.action === 'rate') {
        this.applyPlaybackRate(decision.targetRate, anchor.baseRate);
      }
    }

    anchor.lastObservedTime = snap.currentTime;
  }

  onPlaybackUpdate(snap: PlaybackSnapshot): void {
    if (this.state.status !== 'connected' || !this.state.roomCode) return;

    if (!snap.isPlayerRoute || !snap.media?.imdbId) {
      this.syncAnchor = null;
      this.lastObservedBuffering = false;
      this.resetCatchupSpeed(1);
      if (this.lastBroadcastMediaKey) {
        this.lastBroadcastMediaKey = '';
        this.lastBroadcastPaused = null;
        this.lastBroadcastTime = 0;
        void this.bridge.publishWatchPartyPlayback({ inPlayer: false });
      }
      return;
    }

    if (snap.duration > 0 || snap.currentTime > 0.2) {
      this.clearLaunchStuckTimer();
    }

    // Apply any pending initial join/navigate sync as soon as the video finishes loading
    this.applyPendingRemoteSyncIfReady(snap);

    // Compensate post-seek CDN buffering lag and release smooth speed catchup cleanly
    this.maintainLiveSync(snap);

    const mediaKey = `${snap.media.imdbId}:${snap.media.season ?? ''}:${snap.media.episode ?? ''}`;
    const mediaChanged = mediaKey !== this.lastBroadcastMediaKey;
    const wasBuffering = this.lastObservedBuffering;
    const isBuffering = Boolean(snap.buffering);
    this.lastObservedBuffering = isBuffering;

    // Guests in host-only mode still update local media state in main process (without broadcasting)
    // so WatchPartyService knows we're watching the same title and emits 'sync' instead of 'navigate'!
    if (this.state.hostOnlyControl && !this.state.isHost) {
      if (mediaChanged) {
        this.publishSnapshotNow(snap, false, false);
      } else {
        this.lastBroadcastTime = snap.currentTime;
        this.lastBroadcastPaused = snap.paused;
      }
      return;
    }

    if (Date.now() < this.suppressLocalPublishUntil) {
      this.lastBroadcastTime = snap.currentTime;
      this.lastBroadcastPaused = snap.paused;
      if (mediaChanged) {
        this.lastBroadcastMediaKey = mediaKey;
      }
      return;
    }

    const pauseChanged = this.lastBroadcastPaused !== null && snap.paused !== this.lastBroadcastPaused;
    const jumped = Math.abs(snap.currentTime - this.lastBroadcastTime) > 1.2;
    const finishedBuffering = wasBuffering && !isBuffering && !snap.paused;
    const periodicHeartbeatDue =
      !snap.paused && !isBuffering && Date.now() - this.lastBroadcastSentAt >= 4000;

    if (!mediaChanged && !pauseChanged && !jumped && !finishedBuffering && !periodicHeartbeatDue) {
      this.lastBroadcastTime = snap.currentTime;
      return;
    }

    if (mediaChanged || pauseChanged || jumped) {
      this.syncAnchor = null;
      this.resetCatchupSpeed(1);
    }

    const isHeartbeat = !mediaChanged && !pauseChanged && !jumped;
    const force = !isHeartbeat || finishedBuffering;
    this.publishSnapshotNow(snap, force, isHeartbeat);
  }

  async joinRemotePlayback(): Promise<void> {
    const rp = this.state.remotePlayback;
    if (!rp || !rp.imdbId) return;
    await this.handleRemoteAction({
      kind: 'navigate',
      imdbId: rp.imdbId,
      type: rp.type,
      videoId: rp.videoId,
      title: rp.title,
      timeSec: rp.timeSec,
      paused: rp.paused,
      playbackRate: rp.playbackRate,
      sentAt: rp.sentAt,
      infoHash: rp.infoHash,
      fileIdx: rp.fileIdx,
      filename: rp.filename,
      bingeGroup: rp.bingeGroup,
      message: `Joining ${rp.title || rp.imdbId}...`,
    });
  }

  private startDetailAutoClick(
    pending: PendingRemoteSync,
    detailHash: string,
    mySeq: number,
  ): void {
    this.clearDetailAutoClick();
    if (window.location.hash !== detailHash) {
      window.location.hash = detailHash;
    }
    let ticks = 0;
    let scanning = false;
    this.detailAutoClickTimer = window.setInterval(() => {
      ticks++;
      if (mySeq !== this.launchSeq || this.state.status === 'idle' || ticks > 28) {
        this.clearDetailAutoClick();
        if (ticks > 28 && !window.location.hash.startsWith('#/player/')) {
          this.showToast('Pick a stream to sync with Watch Party (or install an addon)');
        }
        return;
      }
      if (window.location.hash.startsWith('#/player/')) {
        this.clearDetailAutoClick();
        return;
      }
      if (scanning) return;
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="#/player/"]'));
      if (links.length === 0) return;

      scanning = true;
      void (async () => {
        try {
          let bestLink = links[0];
          if (pending.infoHash || pending.filename) {
            const targetFile = normalizeMatchToken(pending.filename);
            for (const link of links) {
              const href = link.getAttribute('href') || '';
              const decoded = await decodeActiveStreamHintFromHash(href);
              if (pending.infoHash && decoded.infoHash === pending.infoHash.toLowerCase()) {
                bestLink = link;
                break;
              }
              if (targetFile.length >= 8) {
                const cand = normalizeMatchToken(decoded.filename || link.textContent || '');
                if (cand.length >= 8 && (cand.includes(targetFile) || targetFile.includes(cand))) {
                  bestLink = link;
                  break;
                }
              }
            }
          }
          if (mySeq !== this.launchSeq || this.state.status === 'idle') return;
          const href = bestLink.getAttribute('href');
          if (href && href.startsWith('#/player/')) {
            this.clearDetailAutoClick();
            this.suppressLocalPublishUntil = Date.now() + 3000;
            window.location.hash = href;
          }
        } finally {
          scanning = false;
        }
      })();
    }, 250);
  }

  private armLaunchStuckWatchdog(
    pending: PendingRemoteSync,
    detailHash: string,
    mySeq: number,
  ): void {
    this.clearLaunchStuckTimer();
    this.launchStuckTimer = window.setTimeout(() => {
      this.launchStuckTimer = null;
      if (mySeq !== this.launchSeq || this.state.status === 'idle') return;
      const snap = this.tracker.getSnapshot();
      if (!snap.isPlayerRoute || snap.media?.imdbId !== pending.imdbId) return;
      // If Stremio Web is still stuck on the infinite loading spinner (--:--:--), fall back
      // to the detail page and let Stremio Web open a stream natively.
      if (snap.duration === 0 && snap.currentTime < 0.2) {
        this.showToast('Stream did not start — selecting from page...');
        this.startDetailAutoClick(pending, detailHash, mySeq);
      }
    }, 8500);
  }

  private async launchPartyMedia(pending: PendingRemoteSync): Promise<void> {
    const targetKey = `${pending.imdbId}:${pending.videoId}`;
    if (this.launchingMediaKey === targetKey) return;

    this.launchingMediaKey = targetKey;
    const mySeq = ++this.launchSeq;
    this.clearDetailAutoClick();
    this.clearLaunchStuckTimer();

    const detailHash =
      pending.type === 'series' && pending.videoId.includes(':')
        ? `#/detail/series/${encodeURIComponent(pending.imdbId)}/${encodeURIComponent(pending.videoId)}`
        : `#/detail/${encodeURIComponent(pending.type)}/${encodeURIComponent(pending.imdbId)}`;

    try {
      this.showToast(`Starting ${pending.title || pending.imdbId} with party...`);

      // 1. Try the guest's own addons first (matching Host's exact file/group when available)
      let res = await this.bridge.getRecommendedStreams({
        type: pending.type,
        imdbId: pending.imdbId,
        videoId: pending.videoId,
        probeTop: false,
      });

      // If no stream addons were cached yet (e.g. fresh guest session), sync addons from localStorage and retry once
      if (res.streams.length === 0 && res.queriedAddons === 0) {
        await this.bridge.syncLibrary().catch(() => {});
        if (mySeq !== this.launchSeq || this.state.status === 'idle') return;
        res = await this.bridge.getRecommendedStreams({
          type: pending.type,
          imdbId: pending.imdbId,
          videoId: pending.videoId,
          probeTop: false,
        });
      }

      if (mySeq !== this.launchSeq || this.state.status === 'idle') return;

      const chosen = pickBestMatchingPartyStream(res.streams, res.recommended, {
        infoHash: pending.infoHash,
        fileIdx: pending.fileIdx,
        filename: pending.filename,
        bingeGroup: pending.bingeGroup,
      });

      if (chosen?.playerHashUrl) {
        if (!chosen.isUncachedDebrid) {
          void this.bridge.prewarmStream(chosen.stream, { userInitiated: true });
        }
        this.suppressLocalPublishUntil = Date.now() + 3000;
        window.location.hash = chosen.playerHashUrl;
        this.armLaunchStuckWatchdog(pending, detailHash, mySeq);
        return;
      }

      // 2. If guest has no addons returning streams, but Host shared a public P2P infoHash, play directly via local server!
      if (pending.infoHash) {
        const directHash = buildStremioPlayerHashUrl({
          stream: {
            name: 'Watch Party',
            title: pending.filename || pending.title || 'Watch Party Stream',
            infoHash: pending.infoHash,
            fileIdx: pending.fileIdx,
          },
          type: pending.type,
          imdbId: pending.imdbId,
          videoId: pending.videoId,
        });
        this.suppressLocalPublishUntil = Date.now() + 3000;
        window.location.hash = directHash;
        this.armLaunchStuckWatchdog(pending, detailHash, mySeq);
        return;
      }

      // 3. Fallback: open detail page and auto-select the first matching stream link Stremio Web renders
      this.startDetailAutoClick(pending, detailHash, mySeq);
    } catch {
      if (mySeq === this.launchSeq && this.state.status !== 'idle' && window.location.hash !== detailHash) {
        window.location.hash = detailHash;
      }
    } finally {
      if (this.launchingMediaKey === targetKey) {
        this.launchingMediaKey = '';
      }
    }
  }

  async handleRemoteAction(action: WatchPartyRemoteAction): Promise<void> {
    if (action.kind === 'navigate' && action.imdbId) {
      const type = action.type === 'movie' ? 'movie' : 'series';
      const videoId = action.videoId || action.imdbId;
      const snap = this.tracker.getSnapshot();
      const currentVideoId = this.getSnapshotVideoId(snap);
      const alreadyWatchingSame =
        snap.isPlayerRoute && snap.media?.imdbId === action.imdbId && currentVideoId === videoId;

      if (alreadyWatchingSame) {
        // Already inside the player on this exact video — sync playback instead of re-navigating!
        await this.handleRemoteAction({
          kind: 'sync',
          imdbId: action.imdbId,
          type,
          videoId,
          timeSec: action.timeSec,
          paused: action.paused,
          playbackRate: action.playbackRate,
          sentAt: action.sentAt,
          message: action.message,
        });
        return;
      }

      const pending: PendingRemoteSync = {
        imdbId: action.imdbId,
        type,
        videoId,
        title: action.title,
        timeSec: action.timeSec ?? 0,
        paused: Boolean(action.paused),
        playbackRate: action.playbackRate ?? 1,
        sentAt: action.sentAt ?? Date.now(),
        infoHash: action.infoHash,
        fileIdx: action.fileIdx,
        filename: action.filename,
        bingeGroup: action.bingeGroup,
        appliedCount: 0,
        lastApplyAt: 0,
        createdAt: Date.now(),
      };
      this.pendingRemoteSync = pending;
      await this.launchPartyMedia(pending);
      return;
    }

    if (action.kind === 'toast') {
      if (action.message) {
        this.showToast(action.message);
      }
      return;
    }

    if (action.kind === 'sync') {
      const now = Date.now();
      const baseRate =
        typeof action.playbackRate === 'number' &&
        Number.isFinite(action.playbackRate) &&
        action.playbackRate > 0
          ? action.playbackRate
          : 1;
      const expectedTime =
        typeof action.timeSec === 'number'
          ? computeExpectedPartyTime(
              action.timeSec,
              Boolean(action.paused),
              action.sentAt ?? now,
              baseRate,
              now,
            )
          : undefined;

      // Always keep pendingRemoteSync updated if we're still loading into the player
      if (this.pendingRemoteSync && expectedTime !== undefined) {
        this.pendingRemoteSync.timeSec = expectedTime;
        this.pendingRemoteSync.sentAt = now;
        this.pendingRemoteSync.playbackRate = baseRate;
        if (typeof action.paused === 'boolean') {
          this.pendingRemoteSync.paused = action.paused;
        }
      }

      const snap = this.tracker.getSnapshot();
      if (!snap.isPlayerRoute) return;

      const targetPaused = typeof action.paused === 'boolean' ? action.paused : snap.paused;
      const needsPauseToggle = typeof action.paused === 'boolean' && snap.paused !== action.paused;

      if (needsPauseToggle && typeof action.paused === 'boolean') {
        this.suppressLocalPublishUntil = now + 2200;
        this.lastBroadcastPaused = action.paused;
        this.tracker.setPaused(action.paused);
      }

      if (expectedTime !== undefined) {
        const decision = evaluatePartyDriftAction({
          localTimeSec: snap.currentTime,
          expectedTimeSec: expectedTime,
          paused: targetPaused,
          isHeartbeat: Boolean(action.isHeartbeat),
          baseRate,
          catchupActive: this.activeCatchupRate !== null,
        });

        const sameAnchorVideo =
          this.syncAnchor !== null &&
          this.syncAnchor.imdbId === (action.imdbId || snap.media?.imdbId || '') &&
          this.syncAnchor.videoId === (action.videoId || this.getSnapshotVideoId(snap));
        const nextPostSeekAttempts =
          action.isHeartbeat && sameAnchorVideo ? this.syncAnchor!.postSeekAttempts : 0;

        if (decision.action === 'seek' && decision.targetTimeSec !== undefined) {
          this.resetCatchupSpeed(baseRate);
          this.suppressLocalPublishUntil = now + 2200;
          this.tracker.seek(decision.targetTimeSec, { exact: true });
          this.lastBroadcastTime = decision.targetTimeSec;
        } else if (decision.action === 'rate') {
          this.applyPlaybackRate(decision.targetRate, baseRate);
        } else {
          this.applyPlaybackRate(baseRate, baseRate);
        }

        if (snap.media?.imdbId) {
          this.syncAnchor = {
            imdbId: action.imdbId || snap.media.imdbId,
            videoId: action.videoId || this.getSnapshotVideoId(snap),
            baseTimeSec: expectedTime,
            receivedAt: now,
            paused: targetPaused,
            baseRate,
            postSeekPending: decision.action === 'seek' && !targetPaused,
            postSeekStartedAt: now,
            postSeekTargetTime: decision.targetTimeSec ?? expectedTime,
            postSeekAttempts: nextPostSeekAttempts,
            lastObservedTime: decision.targetTimeSec ?? snap.currentTime,
          };
        }
      } else if (targetPaused) {
        this.resetCatchupSpeed(baseRate);
      }

      if (action.message) {
        this.showToast(action.message);
      }
    }
  }

  private render(): void {
    if (this.state.status !== 'connected' && this.state.status !== 'connecting') {
      this.chatOpen = false;
      this.pillEl.classList.remove('visible');
      setOverlaySlotVar('--se-party-offset', '0px');
      return;
    }

    this.pillEl.classList.add('visible');
    setOverlaySlotVar('--se-party-offset', '48px');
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
    this.launchSeq++;
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.clearDetailAutoClick();
    this.clearLaunchStuckTimer();
    this.syncAnchor = null;
    this.resetCatchupSpeed(1);
    setOverlaySlotVar('--se-party-offset', '0px');
    this.host.remove();
  }
}
