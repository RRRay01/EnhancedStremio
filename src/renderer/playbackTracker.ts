import { chaptersToSkipSegments, mergeChapterFallbackSegments } from '../shared/chapterParser';
import { parseStremioAddonUrl, parseStremioPlayerHash } from '../shared/mediaParser';
import { findActiveSegment } from '../shared/skipLogic';
import type {
  AppSettings,
  EnhancedBridgeAPI,
  MediaContext,
  MpvChapter,
  MpvPlaybackState,
  PlaybackSnapshot,
  SkipSegment,
} from '../shared/types';

export type PlaybackEventName = 'timeupdate' | 'media' | 'segment' | 'state';
export type PlaybackListener = (snapshot: PlaybackSnapshot) => void;

interface CachedMetaInfo {
  title?: string;
  episodes: Map<string, string>; // "season:episode" -> episode title
}

export class PlaybackTracker {
  private readonly bridge: EnhancedBridgeAPI;
  private settings: AppSettings;

  private isPlayerRoute = false;
  private media: MediaContext | null = null;
  private remoteSegments: SkipSegment[] = [];
  private segments: SkipSegment[] = [];
  private activeSegment: SkipSegment | null = null;
  private lastSourcesQueried: string[] = [];

  private videoEl: HTMLVideoElement | null = null;
  private mpvState: MpvPlaybackState | null = null;
  private mpvChapters: MpvChapter[] = [];
  private unsubMpv: (() => void) | null = null;
  private currentTime = 0;
  private duration = 0;
  private paused = true;
  private buffering = false;
  private firstFrameReady = false;
  private playbackRate = 1;

  private lastLookupKey = '';
  private lastHash = '';
  private lookupSeq = 0;
  private readonly metaTitleCache = new Map<string, CachedMetaInfo>();
  private lastObservedStreamMedia: MediaContext | null = null;
  private observerActive = false;

  private readonly listeners: Record<PlaybackEventName, Set<PlaybackListener>> = {
    timeupdate: new Set(),
    media: new Set(),
    segment: new Set(),
    state: new Set(),
  };

  private pollTimer: number | null = null;
  private mutationObserver: MutationObserver | null = null;
  private readonly onRouteChange = () => {
    this.syncRouteAndVideo();
  };
  private origFetch: typeof window.fetch | null = null;
  private origPushState: typeof history.pushState | null = null;
  private origReplaceState: typeof history.replaceState | null = null;

  constructor(bridge: EnhancedBridgeAPI, initialSettings: AppSettings) {
    this.bridge = bridge;
    this.settings = initialSettings;
  }

  start(): void {
    this.installFetchObserver();
    this.installNavigationHooks();
    this.installVideoObserver();
    this.unsubMpv = this.bridge.onMpvPlaybackChanged((state) => {
      this.onMpvPlaybackUpdate(state);
    });
    this.syncRouteAndVideo(true);

    // 500ms lightweight heartbeat (native <video> timeupdate & libmpv poll fire ~4-8x/sec)
    this.pollTimer = window.setInterval(() => {
      this.tick();
    }, 500);
  }

  private onMpvPlaybackUpdate(state: MpvPlaybackState): void {
    // Ignore local offline playback ticks so offline videos never pollute online playback/skip/party state
    const effectiveState: MpvPlaybackState = state.isLocalFile
      ? {
          active: false,
          playing: false,
          paused: true,
          buffering: false,
          currentTime: 0,
          duration: 0,
          chapters: [],
          isLocalFile: true,
        }
      : state;
    const wasActive = Boolean(this.mpvState?.active);
    this.mpvState = effectiveState;
    if (!effectiveState.active) {
      this.firstFrameReady = false;
      if (!this.videoEl && (wasActive || !this.paused || this.mpvChapters.length > 0)) {
        this.paused = true;
        this.mpvChapters = [];
        this.emit('state');
      }
      return;
    }

    // Native libmpv is active: disable the HTML5 <video> MutationObserver immediately
    this.setVideoObserverEnabled(false);

    const prevTime = this.currentTime;
    const prevDur = this.duration;
    const prevPaused = this.paused;
    const prevBuffering = this.buffering;
    const prevFirstFrameReady = this.firstFrameReady;

    this.currentTime = effectiveState.currentTime;
    this.duration = effectiveState.duration;
    this.paused = effectiveState.paused;
    this.buffering = Boolean(effectiveState.buffering);
    this.firstFrameReady = Boolean(effectiveState.firstFrameReady);
    if (
      typeof effectiveState.speed === 'number' &&
      Number.isFinite(effectiveState.speed) &&
      effectiveState.speed > 0
    ) {
      this.playbackRate = effectiveState.speed;
    }

    const chaptersChanged =
      effectiveState.chapters.length !== this.mpvChapters.length ||
      effectiveState.chapters.some(
        (c, i) => c.time !== this.mpvChapters[i]?.time || c.title !== this.mpvChapters[i]?.title,
      );
    const durationChangedSignificantly =
      effectiveState.duration > 0 &&
      (prevDur === 0 || Math.abs(effectiveState.duration - prevDur) >= 15);
    if (chaptersChanged) {
      this.mpvChapters = effectiveState.chapters;
    }
    if (chaptersChanged || (durationChangedSignificantly && this.mpvChapters.length > 0)) {
      this.recomputeMergedSegments();
    }

    if (durationChangedSignificantly) {
      void this.fetchSegmentsIfNeeded(false);
    }

    this.evaluateActiveSegment();

    if (Math.abs(this.currentTime - prevTime) >= 0.05 || Math.abs(this.duration - prevDur) >= 0.5) {
      this.emit('timeupdate');
    }
    if (
      this.paused !== prevPaused ||
      this.buffering !== prevBuffering ||
      this.firstFrameReady !== prevFirstFrameReady ||
      chaptersChanged ||
      durationChangedSignificantly
    ) {
      this.emit('state');
    }
  }

  private recomputeMergedSegments(): void {
    const chSegs = chaptersToSkipSegments(this.mpvChapters, this.duration);
    this.segments = mergeChapterFallbackSegments(this.remoteSegments, chSegs);
    this.evaluateActiveSegment();
  }

  updateSettings(next: AppSettings): void {
    this.settings = next;
    this.evaluateActiveSegment();
    this.emit('state');
  }

  getSnapshot(): PlaybackSnapshot {
    const mpvActive = Boolean(this.mpvState?.active);
    const firstFrameReady = mpvActive
      ? this.firstFrameReady
      : this.videoEl !== null && this.videoEl.readyState >= 2;
    return {
      isPlayerRoute: this.isPlayerRoute,
      playing: this.isPlayerRoute && !this.paused && (mpvActive || this.videoEl !== null),
      firstFrameReady,
      paused: this.paused,
      buffering: this.buffering,
      playbackRate: this.playbackRate,
      currentTime: this.currentTime,
      duration: this.duration,
      media: this.media ? { ...this.media } : null,
      segments: this.segments.map((s) => ({ ...s })),
      activeSegment: this.activeSegment ? { ...this.activeSegment } : null,
      engine: mpvActive ? 'libmpv' : 'html5',
    };
  }

  getLastSourcesQueried(): string[] {
    return [...this.lastSourcesQueried];
  }

  on(event: PlaybackEventName, listener: PlaybackListener): () => void {
    this.listeners[event].add(listener);
    return () => {
      this.listeners[event].delete(listener);
    };
  }

  seek(targetSeconds: number, options?: { exact?: boolean }): boolean {
    if (!Number.isFinite(targetSeconds)) return false;

    if (this.mpvState?.active) {
      const max = this.duration > 0 ? this.duration - 0.25 : targetSeconds;
      const clamped = Math.max(0, Math.min(targetSeconds, max));
      this.currentTime = clamped;
      void this.bridge.mpvSeek(clamped, options?.exact ? { exact: true } : undefined);
      this.evaluateActiveSegment();
      this.emit('timeupdate');
      this.emit('state');
      return true;
    }

    const video = this.findActiveVideo();
    if (!video) return false;

    const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration - 0.25 : targetSeconds;
    const clamped = Math.max(0, Math.min(targetSeconds, max));
    video.currentTime = clamped;
    this.currentTime = clamped;
    this.evaluateActiveSegment();
    this.emit('timeupdate');
    this.emit('state');
    return true;
  }

  setPaused(paused: boolean): boolean {
    if (this.mpvState?.active) {
      this.paused = paused;
      void this.bridge.mpvSetPaused(paused);
      this.emit('state');
      return true;
    }
    const video = this.findActiveVideo();
    if (!video) return false;
    if (paused) {
      video.pause();
    } else {
      void video.play().catch(() => {});
    }
    return true;
  }

  setPlaybackRate(rate: number): boolean {
    if (!Number.isFinite(rate) || rate <= 0) return false;
    const clamped = Math.round(Math.max(0.5, Math.min(2.0, rate)) * 1000) / 1000;
    if (this.mpvState?.active) {
      this.playbackRate = clamped;
      void this.bridge.mpvSetSpeed(clamped);
      return true;
    }
    const video = this.findActiveVideo();
    if (!video) return false;
    video.playbackRate = clamped;
    this.playbackRate = clamped;
    return true;
  }

  async refreshSegments(): Promise<void> {
    if (!this.media) return;
    this.lastLookupKey = '';
    await this.fetchSegmentsIfNeeded(true);
  }

  private emit(event: PlaybackEventName): void {
    const set = this.listeners[event];
    if (set.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const cb of set) {
      try {
        cb(snapshot);
      } catch (err) {
        console.error(`[StremioEnhanced] Playback listener error (${event}):`, err);
      }
    }
  }

  private installFetchObserver(): void {
    const originalFetch = window.fetch.bind(window);
    this.origFetch = window.fetch;
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const response = await originalFetch(input, init);
      try {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url && (url.includes('/meta/') || url.includes('/stream/'))) {
          this.inspectAddonFetch(url, response);
        }
      } catch {
        // Never interfere with Stremio's network requests
      }
      return response;
    };
  }

  private inspectAddonFetch(url: string, response: Response): void {
    const parsed = parseStremioAddonUrl(url);
    if (!parsed) return;

    if (url.includes('/stream/')) {
      this.lastObservedStreamMedia = parsed;
      if (this.isPlayerRoute && !this.media) {
        this.setMedia(parsed);
      }
      return;
    }

    if (url.includes('/meta/') && response.ok) {
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('json')) return;

      void response
        .clone()
        .json()
        .then((payload: unknown) => {
          const metaObj = (payload as { meta?: { id?: string; name?: string; videos?: Array<{ season?: number; episode?: number; title?: string; name?: string }> } })?.meta;
          if (!metaObj || typeof metaObj !== 'object') return;

          const idKey = (metaObj.id || parsed.imdbId || parsed.rawId).toLowerCase();
          const episodes = new Map<string, string>();
          if (Array.isArray(metaObj.videos)) {
            for (const v of metaObj.videos) {
              if (typeof v?.season === 'number' && typeof v?.episode === 'number') {
                const epTitle = v.title || v.name;
                if (epTitle) episodes.set(`${v.season}:${v.episode}`, epTitle);
              }
            }
          }

          this.metaTitleCache.delete(idKey);
          this.metaTitleCache.set(idKey, {
            title: typeof metaObj.name === 'string' ? metaObj.name : undefined,
            episodes,
          });
          while (this.metaTitleCache.size > 100) {
            const oldest = this.metaTitleCache.keys().next().value;
            if (oldest !== undefined) this.metaTitleCache.delete(oldest);
            else break;
          }

          if (this.media) {
            const prevTitle = this.media.title;
            const prevEp = this.media.episodeTitle;
            this.enrichMediaTitle(this.media);
            if (this.media.title !== prevTitle || this.media.episodeTitle !== prevEp) {
              this.emit('media');
              this.emit('state');
            }
          }
        })
        .catch(() => {
          // Ignore non-JSON or aborted responses
        });
    }
  }

  private enrichMediaTitle(media: MediaContext): void {
    const lookupKeys = [
      media.imdbId?.toLowerCase(),
      media.kitsuId ? `kitsu:${media.kitsuId}` : undefined,
      media.rawId.toLowerCase(),
    ].filter((k): k is string => Boolean(k));

    for (const key of lookupKeys) {
      const cached = this.metaTitleCache.get(key);
      if (cached) {
        if (cached.title) media.title = cached.title;
        if (media.season !== undefined && media.episode !== undefined) {
          const epTitle = cached.episodes.get(`${media.season}:${media.episode}`);
          if (epTitle) media.episodeTitle = epTitle;
        }
        return;
      }
    }

    // Fallback to document.title when Cinemeta cache hasn't been seen yet
    if (!media.title && document.title) {
      const cleaned = document.title.replace(/\s*[-–|]\s*Stremio.*$/i, '').trim();
      if (cleaned && cleaned.toLowerCase() !== 'stremio') {
        media.title = cleaned;
      }
    }
  }

  private installNavigationHooks(): void {
    window.addEventListener('hashchange', this.onRouteChange);
    window.addEventListener('popstate', this.onRouteChange);

    this.origPushState = history.pushState;
    const origPush = history.pushState.bind(history);
    history.pushState = (...args) => {
      origPush(...args);
      this.onRouteChange();
      window.dispatchEvent(new Event('se:routechange'));
    };

    this.origReplaceState = history.replaceState;
    const origReplace = history.replaceState.bind(history);
    history.replaceState = (...args) => {
      origReplace(...args);
      this.onRouteChange();
      window.dispatchEvent(new Event('se:routechange'));
    };
  }

  private installVideoObserver(): void {
    this.mutationObserver = new MutationObserver(() => {
      if (
        !this.isPlayerRoute ||
        this.mpvState?.active ||
        (this.videoEl && this.videoEl.isConnected)
      ) {
        this.setVideoObserverEnabled(false);
        return;
      }
      const found = this.findActiveVideo();
      if (found) {
        this.attachVideo(found);
        this.setVideoObserverEnabled(false);
      }
    });
  }

  private setVideoObserverEnabled(enabled: boolean): void {
    if (!this.mutationObserver) return;
    if (enabled && !this.observerActive && document.body) {
      this.mutationObserver.observe(document.body, { childList: true, subtree: true });
      this.observerActive = true;
    } else if (!enabled && this.observerActive) {
      this.mutationObserver.disconnect();
      this.observerActive = false;
    }
  }

  private findActiveVideo(): HTMLVideoElement | null {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;
    // Prefer a video with a loaded source or active playback
    return (
      videos.find((v) => v.readyState > 0 || v.currentSrc || v.src) ??
      videos[0] ??
      null
    );
  }

  private readonly onVideoTime = () => {
    this.readVideoMetrics();
  };

  private readonly onVideoState = () => {
    this.readVideoMetrics();
    this.emit('state');
  };

  private readonly onVideoDuration = () => {
    this.readVideoMetrics();
    void this.fetchSegmentsIfNeeded(false);
  };

  private attachVideo(next: HTMLVideoElement | null): void {
    if (this.videoEl) {
      this.videoEl.removeEventListener('timeupdate', this.onVideoTime);
      this.videoEl.removeEventListener('seeking', this.onVideoTime);
      this.videoEl.removeEventListener('seeked', this.onVideoTime);
      this.videoEl.removeEventListener('play', this.onVideoState);
      this.videoEl.removeEventListener('pause', this.onVideoState);
      this.videoEl.removeEventListener('waiting', this.onVideoState);
      this.videoEl.removeEventListener('playing', this.onVideoState);
      this.videoEl.removeEventListener('ended', this.onVideoState);
      this.videoEl.removeEventListener('loadedmetadata', this.onVideoDuration);
      this.videoEl.removeEventListener('durationchange', this.onVideoDuration);
    }

    this.videoEl = next;

    if (this.videoEl) {
      this.videoEl.addEventListener('timeupdate', this.onVideoTime);
      this.videoEl.addEventListener('seeking', this.onVideoTime);
      this.videoEl.addEventListener('seeked', this.onVideoTime);
      this.videoEl.addEventListener('play', this.onVideoState);
      this.videoEl.addEventListener('pause', this.onVideoState);
      this.videoEl.addEventListener('waiting', this.onVideoState);
      this.videoEl.addEventListener('playing', this.onVideoState);
      this.videoEl.addEventListener('ended', this.onVideoState);
      this.videoEl.addEventListener('loadedmetadata', this.onVideoDuration);
      this.videoEl.addEventListener('durationchange', this.onVideoDuration);
      this.readVideoMetrics();
      void this.fetchSegmentsIfNeeded(false);
    } else {
      this.currentTime = 0;
      this.duration = 0;
      this.paused = true;
      this.buffering = false;
      this.playbackRate = 1;
      this.activeSegment = null;
      this.emit('state');
    }
  }

  private syncRouteAndVideo(force = false): void {
    const currentHash = window.location.hash;
    if (!force && currentHash === this.lastHash) {
      if (this.isPlayerRoute && !this.mpvState?.active && (!this.videoEl || !this.videoEl.isConnected)) {
        const foundVideo = this.findActiveVideo();
        if (foundVideo !== this.videoEl) {
          this.attachVideo(foundVideo);
        }
        this.setVideoObserverEnabled(!foundVideo);
      } else if (this.mpvState?.active) {
        this.setVideoObserverEnabled(false);
      }
      return;
    }
    this.lastHash = currentHash;

    const parsed = parseStremioPlayerHash(currentHash);
    const routeChanged = parsed.isPlayerRoute !== this.isPlayerRoute;
    this.isPlayerRoute = parsed.isPlayerRoute;

    if (!this.isPlayerRoute) {
      this.setVideoObserverEnabled(false);
      this.lastObservedStreamMedia = null;
      if (this.videoEl) {
        this.attachVideo(null);
      }
      if (this.media !== null || routeChanged) {
        this.lookupSeq++;
        this.media = null;
        this.remoteSegments = [];
        this.segments = [];
        this.mpvChapters = [];
        this.activeSegment = null;
        this.lastLookupKey = '';
        this.emit('media');
        this.emit('segment');
        this.emit('state');
      }
      return;
    }

    const resolvedMedia = parsed.media ?? this.lastObservedStreamMedia;
    if (resolvedMedia && resolvedMedia.rawId !== this.media?.rawId) {
      this.setMedia(resolvedMedia);
    }

    if (this.mpvState?.active) {
      this.setVideoObserverEnabled(false);
      return;
    }

    const foundVideo = this.findActiveVideo();
    if (foundVideo !== this.videoEl) {
      this.attachVideo(foundVideo);
    }
    this.setVideoObserverEnabled(!foundVideo);
  }

  private setMedia(next: MediaContext): void {
    const copy: MediaContext = { ...next };
    this.enrichMediaTitle(copy);
    this.media = copy;
    this.remoteSegments = [];
    this.segments = [];
    this.mpvChapters = [];
    this.currentTime = 0;
    this.duration = 0;
    this.activeSegment = null;
    this.lastLookupKey = '';
    this.lastSourcesQueried = [];
    this.recomputeMergedSegments();
    this.emit('media');
    this.emit('segment');
    this.emit('state');
    void this.fetchSegmentsIfNeeded(true);
  }

  private async fetchSegmentsIfNeeded(force: boolean): Promise<void> {
    if (!this.isPlayerRoute || !this.media) return;
    const durationBucket = this.duration > 0 ? Math.round(this.duration / 60) * 60 : 0;
    const lookupKey = `${this.media.rawId}:${durationBucket}`;

    if (!force && lookupKey === this.lastLookupKey) return;
    this.lastLookupKey = lookupKey;

    const seq = ++this.lookupSeq;
    try {
      const response = await this.bridge.getSkipSegments({
        media: this.media,
        duration: this.duration > 0 ? this.duration : undefined,
      });

      // Ignore stale responses if the user already switched episodes or left the player
      if (seq !== this.lookupSeq || !this.isPlayerRoute) return;

      this.remoteSegments = response.segments;
      this.lastSourcesQueried = response.sourcesQueried;
      this.recomputeMergedSegments();
      this.emit('state');
    } catch (err) {
      if (seq === this.lookupSeq) {
        this.lastLookupKey = '';
      }
      console.error('[StremioEnhanced] Skip segment lookup failed:', err);
    }
  }

  private readVideoMetrics(): void {
    if (!this.videoEl) return;
    const nextTime = Number.isFinite(this.videoEl.currentTime) ? this.videoEl.currentTime : 0;
    const nextDuration = Number.isFinite(this.videoEl.duration) ? this.videoEl.duration : 0;
    const nextPaused = this.videoEl.paused;
    const nextBuffering = !nextPaused && this.videoEl.readyState < 3;
    const nextRate =
      Number.isFinite(this.videoEl.playbackRate) && this.videoEl.playbackRate > 0
        ? this.videoEl.playbackRate
        : 1;

    const timeChanged = Math.abs(nextTime - this.currentTime) >= 0.05;
    const metaChanged =
      Math.abs(nextDuration - this.duration) >= 0.5 ||
      nextPaused !== this.paused ||
      nextBuffering !== this.buffering;

    this.currentTime = nextTime;
    this.duration = nextDuration;
    this.paused = nextPaused;
    this.buffering = nextBuffering;
    this.playbackRate = nextRate;

    this.evaluateActiveSegment();

    if (timeChanged || metaChanged) {
      this.emit('timeupdate');
    }
  }

  private evaluateActiveSegment(): void {
    const prevKey = this.activeSegment
      ? `${this.activeSegment.type}:${this.activeSegment.startSec}`
      : '';

    const next =
      this.isPlayerRoute && this.settings.skip.enabled
        ? findActiveSegment(this.segments, this.currentTime, this.settings.skip.types)
        : null;

    const nextKey = next ? `${next.type}:${next.startSec}` : '';
    this.activeSegment = next;

    if (prevKey !== nextKey) {
      this.emit('segment');
    }
  }

  private tick(): void {
    this.syncRouteAndVideo();
    if (this.isPlayerRoute) {
      if (this.videoEl) {
        this.readVideoMetrics();
      }
      if (this.media && !this.media.title) {
        const prevTitle = this.media.title;
        this.enrichMediaTitle(this.media);
        if (this.media.title !== prevTitle) {
          this.emit('media');
        }
      }
    }
  }

  dispose(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    window.removeEventListener('hashchange', this.onRouteChange);
    window.removeEventListener('popstate', this.onRouteChange);
    if (this.origFetch) {
      window.fetch = this.origFetch;
      this.origFetch = null;
    }
    if (this.origPushState) {
      history.pushState = this.origPushState;
      this.origPushState = null;
    }
    if (this.origReplaceState) {
      history.replaceState = this.origReplaceState;
      this.origReplaceState = null;
    }
    this.unsubMpv?.();
    this.unsubMpv = null;
    this.mutationObserver?.disconnect();
    this.attachVideo(null);
  }
}
