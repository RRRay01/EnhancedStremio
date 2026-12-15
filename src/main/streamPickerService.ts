import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildStremioPlayerHashUrl,
  getStreamUniqueId,
  rankStreams,
} from '../shared/streamScorer';
import type {
  ProbedSubtitleTrack,
  RankedStream,
  StreamPickerRequest,
  StreamPickerResponse,
  StremioLibrarySnapshot,
  StremioStreamRaw,
} from '../shared/types';
import type { LocalStreamProxy } from './localStreamProxy';
import { FastMediaProber } from './fastMediaProber';
import type { SettingsStore } from './settingsStore';
import type { StreamAddonEndpoint, StremioDataService } from './stremioDataService';
import type { StreamUrlResolver } from './streamUrlResolver';

interface CachedAddonStreams {
  fetchedAt: number;
  streams: StremioStreamRaw[];
  queriedAddons: number;
}

const STREAM_CACHE_TTL_MS = 2 * 60 * 1000;
const STREAM_CACHE_MAX_ENTRIES = 60;
const PROBE_CACHE_MAX_ENTRIES = 400;
const SERVER_BASE_URL = 'http://127.0.0.1:11470';

function toSafeProbeCacheKey(streamId: string): string {
  if (streamId.startsWith('url:')) {
    return `urlsha:${createHash('sha256').update(streamId.slice(4)).digest('hex')}`;
  }
  return streamId;
}

function addonBaseUrl(transportUrl: string): string {
  return transportUrl.replace(/\/manifest\.json(?:\?.*)?$/i, '').replace(/\/+$/, '');
}

async function fetchJsonWithTimeout<T>(
  url: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T | null> {
  if (externalSignal?.aborted) return null;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export class StreamPickerService {
  private readonly probeCachePath: string;
  private readonly diskProbeCache = new Map<string, ProbedSubtitleTrack[]>();
  private readonly probedSubtitles = new Map<string, ProbedSubtitleTrack[]>();
  private readonly streamListCache = new Map<string, CachedAddonStreams>();
  private readonly fastProber = new FastMediaProber();
  private probeAbort = new AbortController();
  private lastContinueWatchingPrewarmKey = '';

  constructor(
    userDataDir: string,
    private readonly settingsStore: SettingsStore,
    private readonly stremioDataService: StremioDataService,
    private readonly isUsingLibmpv: () => boolean,
    private readonly urlResolver?: StreamUrlResolver,
    private readonly localStreamProxy?: LocalStreamProxy,
    private readonly onStreamsUpdated?: (response: StreamPickerResponse) => void,
  ) {
    this.probeCachePath = join(userDataDir, 'probed-subtitles-cache.json');
    this.loadProbeCache();
  }

  dispose(): void {
    this.abortBackgroundProbes();
    this.fastProber.dispose();
  }

  /**
   * Immediately cancels any background subtitle probes and redirect warmups
   * the instant the user starts playback.
   */
  abortBackgroundProbes(): void {
    this.probeAbort.abort();
    this.probeAbort = new AbortController();
    this.urlResolver?.abortBackgroundWork();
    this.localStreamProxy?.abortBackgroundPrewarms();
  }

  private loadProbeCache(): void {
    try {
      if (!existsSync(this.probeCachePath)) return;
      const raw = JSON.parse(readFileSync(this.probeCachePath, 'utf8')) as Record<
        string,
        ProbedSubtitleTrack[]
      >;
      let migratedPlaintextUrl = false;
      if (raw && typeof raw === 'object') {
        for (const [key, tracks] of Object.entries(raw)) {
          if (Array.isArray(tracks)) {
            const safeKey = toSafeProbeCacheKey(key);
            if (safeKey !== key) migratedPlaintextUrl = true;
            this.diskProbeCache.set(safeKey, tracks);
          }
        }
      }
      // Immediately scrub any legacy plaintext Debrid URL keys from disk
      if (migratedPlaintextUrl) {
        this.saveProbeCache();
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private saveProbeCache(): void {
    try {
      mkdirSync(join(this.probeCachePath, '..'), { recursive: true });
      while (this.diskProbeCache.size > PROBE_CACHE_MAX_ENTRIES) {
        const oldest = this.diskProbeCache.keys().next().value;
        if (oldest !== undefined) this.diskProbeCache.delete(oldest);
        else break;
      }
      while (this.probedSubtitles.size > PROBE_CACHE_MAX_ENTRIES) {
        const oldest = this.probedSubtitles.keys().next().value;
        if (oldest !== undefined) this.probedSubtitles.delete(oldest);
        else break;
      }
      const entries = Array.from(this.diskProbeCache.entries()).slice(-PROBE_CACHE_MAX_ENTRIES);
      const tmpPath = `${this.probeCachePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(entries), null, 2), 'utf8');
      renameSync(tmpPath, this.probeCachePath);
    } catch {
      // Ignore write failures
    }
  }

  private hydrateKnownProbes(rawStreams: readonly StremioStreamRaw[]): void {
    for (let i = 0; i < rawStreams.length; i++) {
      const id = getStreamUniqueId(rawStreams[i], i);
      if (this.probedSubtitles.has(id)) continue;
      const cached = this.diskProbeCache.get(toSafeProbeCacheKey(id));
      if (cached) {
        this.probedSubtitles.set(id, cached);
      }
    }
  }

  private getStreamAddons(type: 'movie' | 'series'): StreamAddonEndpoint[] {
    return this.stremioDataService.getStreamAddonEndpoints(type);
  }

  async fetchRawStreams(
    type: 'movie' | 'series',
    videoId: string,
    bypassCache = false,
    signal?: AbortSignal,
  ): Promise<{ streams: StremioStreamRaw[]; queriedAddons: number }> {
    const cacheKey = `${type}:${videoId}`;
    const cached = this.streamListCache.get(cacheKey);
    if (!bypassCache && cached && Date.now() - cached.fetchedAt < STREAM_CACHE_TTL_MS) {
      return { streams: cached.streams, queriedAddons: cached.queriedAddons };
    }

    const addons = this.getStreamAddons(type);
    if (addons.length === 0 || signal?.aborted) {
      return { streams: [], queriedAddons: 0 };
    }

    const results = await Promise.all(
      addons.map(async (addon) => {
        const base = addonBaseUrl(addon.transportUrl!);
        const url = `${base}/stream/${encodeURIComponent(type)}/${encodeURIComponent(videoId)}.json`;
        const data = await fetchJsonWithTimeout<{ streams?: StremioStreamRaw[] }>(url, 6500, signal);
        if (!data || !Array.isArray(data.streams)) return [];
        return data.streams.map((s) => ({
          ...s,
          addonName: addon.name,
          addonId: addon.id,
          addonTransportUrl: addon.transportUrl,
        }));
      }),
    );

    const flat = results.flat();
    if (flat.length > 0) {
      this.streamListCache.delete(cacheKey);
      this.streamListCache.set(cacheKey, {
        fetchedAt: Date.now(),
        streams: flat,
        queriedAddons: addons.length,
      });
      while (this.streamListCache.size > STREAM_CACHE_MAX_ENTRIES) {
        const oldest = this.streamListCache.keys().next().value;
        if (oldest !== undefined) this.streamListCache.delete(oldest);
        else break;
      }
    }
    return { streams: flat, queriedAddons: addons.length };
  }

  private async probeStreamSubtitles(
    stream: StremioStreamRaw,
    streamId: string,
    allowTorrentStart: boolean,
  ): Promise<ProbedSubtitleTrack[] | null> {
    const existing =
      this.probedSubtitles.get(streamId) ??
      this.diskProbeCache.get(toSafeProbeCacheKey(streamId));
    if (existing) {
      this.probedSubtitles.set(streamId, existing);
      return existing;
    }

    const probeSignal = this.probeAbort.signal;
    let mediaUrl: string | null = null;
    if (stream.url && /^https?:\/\//i.test(stream.url)) {
      // Reuse pre-resolved direct CDN URL if available so we don't hit Debrid requestdl twice
      mediaUrl =
        this.localStreamProxy?.getCachedFinalUrl(stream.url) ??
        this.urlResolver?.getCachedFinalUrl(stream.url) ??
        stream.url;
    } else if (stream.infoHash && allowTorrentStart) {
      const hash = stream.infoHash.toLowerCase();
      const idx = typeof stream.fileIdx === 'number' ? stream.fileIdx : 0;
      await fetchJsonWithTimeout(`${SERVER_BASE_URL}/${hash}/create`, 3000, probeSignal);
      mediaUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
    }

    if (!mediaUrl || probeSignal.aborted) return null;

    // Fast path: pure-Node in-memory Matroska EBML / MP4 header prober (no ffprobe spawn!)
    if (!allowTorrentStart && stream.url && /^https?:\/\//i.test(mediaUrl)) {
      const fast = await this.fastProber.probeUrl(mediaUrl, 2800, probeSignal);
      if (fast) {
        this.probedSubtitles.set(streamId, fast.tracks);
        this.diskProbeCache.set(toSafeProbeCacheKey(streamId), fast.tracks);
        return fast.tracks;
      }
      if (probeSignal.aborted) return null;
    }

    // Fallback for torrents or non-MKV/MP4 containers: local Stremio hlsv2/probe
    const probeUrl = `${SERVER_BASE_URL}/hlsv2/probe?${new URLSearchParams([['mediaURL', mediaUrl]]).toString()}`;
    const probed = await fetchJsonWithTimeout<{
      streams?: Array<{
        track?: string;
        codec?: string;
        language?: string | null;
        title?: string | null;
      }>;
    }>(probeUrl, allowTorrentStart ? 5500 : 3200, probeSignal);

    if (!probed || !Array.isArray(probed.streams)) return null;

    const subs: ProbedSubtitleTrack[] = probed.streams
      .filter((s) => s.track === 'subtitle')
      .map((s) => {
        const codec = String(s.codec ?? 'unknown').toLowerCase();
        return {
          language: String(s.language ?? 'und').toLowerCase(),
          title: typeof s.title === 'string' ? s.title : undefined,
          codec,
          isAss: codec === 'ass' || codec === 'ssa',
        };
      });

    this.probedSubtitles.set(streamId, subs);
    this.diskProbeCache.set(toSafeProbeCacheKey(streamId), subs);
    return subs;
  }

  async prewarmStream(
    stream: StremioStreamRaw,
    signal?: AbortSignal,
    maxBytes = 8 * 1024 * 1024,
    options?: { allowDuringPlayback?: boolean; prefetchBlocks?: number },
  ): Promise<{ ok: boolean; bytesPreloaded: number }> {
    try {
      if (stream.infoHash) {
        const hash = stream.infoHash.toLowerCase();
        const idx = typeof stream.fileIdx === 'number' ? stream.fileIdx : 0;
        const createRes = await fetch(`${SERVER_BASE_URL}/${hash}/create`, { signal });
        await createRes.body?.cancel().catch(() => {});
        if (!createRes.ok) return { ok: false, bytesPreloaded: 0 };

        // Trigger a controlled opening-range read so EngineFS connects peers & fills our 5 GB disk cache
        const mediaUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
        const rangeRes = await fetch(mediaUrl, {
          headers: { Range: `bytes=0-${Math.max(1024 * 1024, maxBytes) - 1}` },
          signal,
        });
        if (!rangeRes.ok || !rangeRes.body) {
          await rangeRes.body?.cancel().catch(() => {});
          return { ok: true, bytesPreloaded: 0 };
        }
        const reader = rangeRes.body.getReader();
        let total = 0;
        try {
          while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value?.byteLength ?? 0;
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        return { ok: true, bytesPreloaded: total };
      }

      if (stream.url && /^https?:\/\//i.test(stream.url)) {
        // Prefer LocalStreamProxy prewarm (single-shot 302 resolve + Head & Tail MKV Cues RAM prefetch)
        if (this.localStreamProxy?.canProxyUrl(stream.url)) {
          const warmed = await this.localStreamProxy.prewarmUrl(stream.url, {
            signal,
            allowDuringPlayback: options?.allowDuringPlayback,
            prefetchBlocks: options?.prefetchBlocks,
          });
          return { ok: warmed.ok, bytesPreloaded: warmed.bytesWarmed };
        }
        if (this.urlResolver) {
          const resolved = await this.urlResolver.resolveAndWarm(stream.url, {
            maxBytes: Math.min(maxBytes, 256 * 1024),
            signal,
          });
          return { ok: Boolean(resolved), bytesPreloaded: resolved?.bytesWarmed ?? 0 };
        }
        const capBytes = Math.min(maxBytes, 256 * 1024);
        const res = await fetch(stream.url, {
          headers: { Range: `bytes=0-${capBytes - 1}` },
          signal,
        });
        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => {});
          return { ok: res.ok, bytesPreloaded: 0 };
        }
        const reader = res.body.getReader();
        let total = 0;
        try {
          while (total < capBytes) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value?.byteLength ?? 0;
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        return { ok: true, bytesPreloaded: total };
      }

      return { ok: false, bytesPreloaded: 0 };
    } catch {
      return { ok: false, bytesPreloaded: 0 };
    }
  }

  async getRecommendedStreams(
    request: StreamPickerRequest,
    extraRankHints?: {
      preferredBingeGroup?: string;
      preferredAddonId?: string;
      signal?: AbortSignal;
      skipBackgroundWarmup?: boolean;
    },
  ): Promise<StreamPickerResponse> {
    const settings = this.settingsStore.get();
    const { preferredSubLang, preferCachedDebrid, autoProbeTopStreams, maxProbeLookups } =
      settings.streamPicker;
    const lookupCap = Math.max(5, Math.min(20, maxProbeLookups || 12));
    const usingLibmpv = this.isUsingLibmpv();

    const { streams: rawStreams, queriedAddons } = await this.fetchRawStreams(
      request.type,
      request.videoId,
      false,
      extraRankHints?.signal,
    );

    if (rawStreams.length === 0) {
      return {
        videoId: request.videoId,
        preferredSubLang,
        streams: [],
        recommended: null,
        probedCount: 0,
        queriedAddons,
        fetchedAt: Date.now(),
      };
    }

    this.hydrateKnownProbes(rawStreams);

    // Pass 1: Instant metadata & cache-hit ranking
    let ranked = rankStreams(rawStreams, {
      preferredSubLang,
      preferCachedDebrid,
      usingLibmpv,
      probedSubtitlesById: this.probedSubtitles,
      preferredBingeGroup: extraRankHints?.preferredBingeGroup,
      preferredAddonId: extraRankHints?.preferredAddonId,
    });

    // Pass 2: Fast in-memory EBML/MP4 probing up to `lookupCap` (default 12) streams
    let probedCount = 0;
    const candidatesToProbe: Array<{ item: RankedStream; allowTorrent: boolean }> = [];
    const seenDedupKeys = new Set<string>();
    const maxDirectProbes = request.probeTop ? lookupCap : Math.min(lookupCap, 12);

    if (!extraRankHints?.skipBackgroundWarmup) {
      for (const item of ranked.slice(0, Math.max(lookupCap + 4, 16))) {
        const dedupKey = item.stream.infoHash
          ? `ih:${item.stream.infoHash.toLowerCase()}:${item.stream.fileIdx ?? 0}`
          : item.stream.behaviorHints?.filename
            ? `fn:${item.stream.behaviorHints.filename.toLowerCase()}:${item.stream.behaviorHints.videoSize ?? 0}`
            : item.id;
        if (seenDedupKeys.has(dedupKey)) continue;
        seenDedupKeys.add(dedupKey);

        if (this.probedSubtitles.has(item.id)) {
          probedCount++;
          continue;
        }
        if (item.stream.url && /^https?:\/\//i.test(item.stream.url) && autoProbeTopStreams) {
          if (candidatesToProbe.length < maxDirectProbes) {
            candidatesToProbe.push({ item, allowTorrent: false });
          }
        } else if (request.probeTop && item.stream.infoHash) {
          if (candidatesToProbe.length < 4) {
            candidatesToProbe.push({ item, allowTorrent: true });
          }
        }
      }
    }

    const buildSafeResponse = (currentRanked: RankedStream[], currentProbedCount: number): StreamPickerResponse => {
      const displayCap = Math.max(12, lookupCap);
      const withUrls = currentRanked.slice(0, displayCap).map((item) => {
        const { addonTransportUrl: _omitSecretUrl, ...safeStream } = item.stream;
        void _omitSecretUrl;
        return {
          ...item,
          stream: safeStream,
          playerHashUrl: buildStremioPlayerHashUrl({
            stream: safeStream,
            type: request.type,
            imdbId: request.imdbId,
            videoId: request.videoId,
          }),
        };
      });
      return {
        videoId: request.videoId,
        preferredSubLang,
        streams: withUrls,
        recommended: withUrls[0] ?? null,
        probedCount: currentProbedCount,
        queriedAddons,
        fetchedAt: Date.now(),
      };
    };

    // Pre-resolve + Head/Tail RAM prefetch of the top recommended direct HTTP/Debrid stream
    const topDirect = ranked[0];
    let topWarmupPromise: Promise<unknown> | null = null;
    if (
      !extraRankHints?.skipBackgroundWarmup &&
      topDirect?.stream.url &&
      /^https?:\/\//i.test(topDirect.stream.url)
    ) {
      if (this.localStreamProxy?.canProxyUrl(topDirect.stream.url)) {
        topWarmupPromise = this.localStreamProxy
          .prewarmUrl(topDirect.stream.url)
          .catch(() => {});
      } else if (this.urlResolver) {
        topWarmupPromise = this.urlResolver
          .resolveAndWarm(topDirect.stream.url)
          .catch(() => {});
      }
    }

    // Run fast parallel probe pool (concurrency = 6)
    const runProbeBatch = async (): Promise<void> => {
      if (candidatesToProbe.length === 0) return;
      if (
        topWarmupPromise &&
        topDirect &&
        candidatesToProbe.some((c) => c.item.id === topDirect.id)
      ) {
        await Promise.race([
          topWarmupPromise,
          new Promise((r) => setTimeout(r, 1200)),
        ]);
      }

      const concurrency = 6;
      let cursor = 0;
      let newlyProbed = 0;

      const worker = async () => {
        while (cursor < candidatesToProbe.length && !this.probeAbort.signal.aborted) {
          const idx = cursor++;
          const { item, allowTorrent } = candidatesToProbe[idx];
          const tracks = await this.probeStreamSubtitles(item.stream, item.id, allowTorrent);
          if (tracks !== null) {
            newlyProbed++;
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, candidatesToProbe.length) }, () => worker()),
      );

      probedCount += newlyProbed;
      if (newlyProbed > 0) {
        this.saveProbeCache();
        ranked = rankStreams(rawStreams, {
          preferredSubLang,
          preferCachedDebrid,
          usingLibmpv,
          probedSubtitlesById: this.probedSubtitles,
          preferredBingeGroup: extraRankHints?.preferredBingeGroup,
          preferredAddonId: extraRankHints?.preferredAddonId,
        });
      }
    };

    if (candidatesToProbe.length > 0 && !request.probeTop && this.onStreamsUpdated) {
      // Progressive mode: return Pass-1 instant ranking immediately, then push live update
      // as soon as the fast EBML parallel batch completes (~200-500ms)!
      const initialResponse = buildSafeResponse(ranked, probedCount);
      void runProbeBatch().then(() => {
        if (!this.probeAbort.signal.aborted) {
          this.onStreamsUpdated?.(buildSafeResponse(ranked, probedCount));
        }
      });
      return initialResponse;
    }

    await runProbeBatch();
    return buildSafeResponse(ranked, probedCount);
  }

  /**
   * Silently pre-resolves the top cached HTTP/Debrid stream for the #1 "Continue Watching" item
   * right after library sync, so clicking Continue Watching skips the TorBox 302 cold start.
   */
  async prewarmContinueWatching(snapshot: StremioLibrarySnapshot): Promise<void> {
    if (!this.localStreamProxy && !this.urlResolver) return;
    const topItem = snapshot.watching[0];
    if (!topItem) return;

    const type = topItem.type === 'movie' ? 'movie' : topItem.type === 'series' ? 'series' : null;
    if (!type) return;

    const videoId = topItem.state.videoId || topItem.id;
    if (!videoId || !videoId.startsWith('tt')) return;

    const prewarmKey = `${type}:${videoId}`;
    if (this.lastContinueWatchingPrewarmKey === prewarmKey) return;

    try {
      const { streams } = await this.fetchRawStreams(type, videoId);
      if (streams.length === 0) return;

      this.hydrateKnownProbes(streams);
      const settings = this.settingsStore.get();
      const ranked = rankStreams(streams, {
        preferredSubLang: settings.streamPicker.preferredSubLang,
        preferCachedDebrid: settings.streamPicker.preferCachedDebrid,
        usingLibmpv: this.isUsingLibmpv(),
        probedSubtitlesById: this.probedSubtitles,
      });

      const bestDirect = ranked.find((r) => r.stream.url && /^https?:\/\//i.test(r.stream.url));
      if (bestDirect?.stream.url) {
        if (this.localStreamProxy?.canProxyUrl(bestDirect.stream.url)) {
          const warmed = await this.localStreamProxy.prewarmUrl(bestDirect.stream.url);
          if (warmed.ok) this.lastContinueWatchingPrewarmKey = prewarmKey;
        } else if (this.urlResolver) {
          const warmed = await this.urlResolver.resolveAndWarm(bestDirect.stream.url, {
            maxBytes: 128 * 1024,
          });
          if (warmed) this.lastContinueWatchingPrewarmKey = prewarmKey;
        }
      }
    } catch {
      // Non-fatal background warmup
    }
  }
}
