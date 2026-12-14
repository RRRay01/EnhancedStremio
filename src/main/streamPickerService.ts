import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import type { SettingsStore } from './settingsStore';
import type { StreamAddonEndpoint, StremioDataService } from './stremioDataService';
import type { StreamUrlResolver } from './streamUrlResolver';

interface CachedAddonStreams {
  fetchedAt: number;
  streams: StremioStreamRaw[];
  queriedAddons: number;
}

const STREAM_CACHE_TTL_MS = 2 * 60 * 1000;
const PROBE_CACHE_MAX_ENTRIES = 400;
const SERVER_BASE_URL = 'http://127.0.0.1:11470';

function addonBaseUrl(transportUrl: string): string {
  return transportUrl.replace(/\/manifest\.json(?:\?.*)?$/i, '').replace(/\/+$/, '');
}

async function fetchJsonWithTimeout<T>(
  url: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T | null> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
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
  private readonly probedSubtitles = new Map<string, ProbedSubtitleTrack[]>();
  private readonly streamListCache = new Map<string, CachedAddonStreams>();
  private probeAbort = new AbortController();
  private lastContinueWatchingPrewarmKey = '';

  constructor(
    userDataDir: string,
    private readonly settingsStore: SettingsStore,
    private readonly stremioDataService: StremioDataService,
    private readonly isUsingLibmpv: () => boolean,
    private readonly urlResolver?: StreamUrlResolver,
    private readonly localStreamProxy?: LocalStreamProxy,
  ) {
    this.probeCachePath = join(userDataDir, 'probed-subtitles-cache.json');
    this.loadProbeCache();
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
      if (raw && typeof raw === 'object') {
        for (const [key, tracks] of Object.entries(raw)) {
          if (Array.isArray(tracks)) {
            this.probedSubtitles.set(key, tracks);
          }
        }
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private saveProbeCache(): void {
    try {
      mkdirSync(join(this.probeCachePath, '..'), { recursive: true });
      const entries = Array.from(this.probedSubtitles.entries()).slice(-PROBE_CACHE_MAX_ENTRIES);
      writeFileSync(
        this.probeCachePath,
        JSON.stringify(Object.fromEntries(entries), null, 2),
        'utf8',
      );
    } catch {
      // Ignore write failures
    }
  }

  private getStreamAddons(type: 'movie' | 'series'): StreamAddonEndpoint[] {
    return this.stremioDataService.getStreamAddonEndpoints(type);
  }

  async fetchRawStreams(
    type: 'movie' | 'series',
    videoId: string,
    bypassCache = false,
  ): Promise<{ streams: StremioStreamRaw[]; queriedAddons: number }> {
    const cacheKey = `${type}:${videoId}`;
    const cached = this.streamListCache.get(cacheKey);
    if (!bypassCache && cached && Date.now() - cached.fetchedAt < STREAM_CACHE_TTL_MS) {
      return { streams: cached.streams, queriedAddons: cached.queriedAddons };
    }

    const addons = this.getStreamAddons(type);
    if (addons.length === 0) {
      return { streams: [], queriedAddons: 0 };
    }

    const results = await Promise.all(
      addons.map(async (addon) => {
        const base = addonBaseUrl(addon.transportUrl!);
        const url = `${base}/stream/${encodeURIComponent(type)}/${encodeURIComponent(videoId)}.json`;
        const data = await fetchJsonWithTimeout<{ streams?: StremioStreamRaw[] }>(url, 6500);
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
    this.streamListCache.set(cacheKey, {
      fetchedAt: Date.now(),
      streams: flat,
      queriedAddons: addons.length,
    });
    return { streams: flat, queriedAddons: addons.length };
  }

  private async probeStreamSubtitles(
    stream: StremioStreamRaw,
    streamId: string,
    allowTorrentStart: boolean,
  ): Promise<ProbedSubtitleTrack[] | null> {
    const existing = this.probedSubtitles.get(streamId);
    if (existing) return existing;

    const probeSignal = this.probeAbort.signal;
    let mediaUrl: string | null = null;
    if (stream.url && /^https?:\/\//i.test(stream.url)) {
      // Reuse pre-resolved direct CDN URL if available so we don't hit Debrid requestdl twice
      mediaUrl = this.urlResolver?.getCachedFinalUrl(stream.url) ?? stream.url;
    } else if (stream.infoHash && allowTorrentStart) {
      const hash = stream.infoHash.toLowerCase();
      const idx = typeof stream.fileIdx === 'number' ? stream.fileIdx : 0;
      await fetchJsonWithTimeout(`${SERVER_BASE_URL}/${hash}/create`, 3000, probeSignal);
      mediaUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
    }

    if (!mediaUrl || probeSignal.aborted) return null;

    const probeUrl = `${SERVER_BASE_URL}/hlsv2/probe?${new URLSearchParams([['mediaURL', mediaUrl]]).toString()}`;
    const probed = await fetchJsonWithTimeout<{
      streams?: Array<{
        track?: string;
        codec?: string;
        language?: string | null;
        title?: string | null;
      }>;
    }>(probeUrl, allowTorrentStart ? 5500 : 3500, probeSignal);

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
    this.saveProbeCache();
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
        if (!createRes.ok) return { ok: false, bytesPreloaded: 0 };

        // Trigger a controlled opening-range read so EngineFS connects peers & fills our 5 GB disk cache
        const mediaUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
        const rangeRes = await fetch(mediaUrl, {
          headers: { Range: `bytes=0-${Math.max(1024 * 1024, maxBytes) - 1}` },
          signal,
        });
        if (!rangeRes.ok || !rangeRes.body) {
          return { ok: true, bytesPreloaded: 0 };
        }
        const reader = rangeRes.body.getReader();
        let total = 0;
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value?.byteLength ?? 0;
        }
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel error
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
        const res = await fetch(stream.url, {
          headers: { Range: 'bytes=0-262143' },
          signal,
        });
        const buf = res.ok ? await res.arrayBuffer() : null;
        return { ok: res.ok, bytesPreloaded: buf?.byteLength ?? 0 };
      }

      return { ok: false, bytesPreloaded: 0 };
    } catch {
      return { ok: false, bytesPreloaded: 0 };
    }
  }

  async getRecommendedStreams(
    request: StreamPickerRequest,
    extraRankHints?: { preferredBingeGroup?: string; preferredAddonId?: string },
  ): Promise<StreamPickerResponse> {
    const settings = this.settingsStore.get();
    const { preferredSubLang, preferCachedDebrid, autoProbeTopStreams } = settings.streamPicker;
    const usingLibmpv = this.isUsingLibmpv();

    const { streams: rawStreams, queriedAddons } = await this.fetchRawStreams(
      request.type,
      request.videoId,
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

    // Pass 1: Instant metadata & cache-hit ranking
    let ranked = rankStreams(rawStreams, {
      preferredSubLang,
      preferCachedDebrid,
      usingLibmpv,
      probedSubtitlesById: this.probedSubtitles,
      preferredBingeGroup: extraRankHints?.preferredBingeGroup,
      preferredAddonId: extraRankHints?.preferredAddonId,
    });

    // Pass 2: Probe embedded subtitle tracks without saturating Debrid/TorBox rate limits.
    // On passive Details-page load, probe at most 1 direct HTTP stream (instead of 3 parallel)
    // and pre-resolve the #1 recommended stream's 302 redirect URL in the background.
    // When the user explicitly clicks "Probe Subs" (`probeTop: true`), probe up to 3 streams.
    let probedCount = 0;
    const candidatesToProbe: Array<{ item: RankedStream; allowTorrent: boolean }> = [];
    const maxPassiveDirectProbes = request.probeTop ? 3 : 1;

    for (const item of ranked.slice(0, 6)) {
      if (this.probedSubtitles.has(item.id)) {
        probedCount++;
        continue;
      }
      if (item.stream.url && /^https?:\/\//i.test(item.stream.url) && autoProbeTopStreams) {
        if (candidatesToProbe.length < maxPassiveDirectProbes) {
          candidatesToProbe.push({ item, allowTorrent: false });
        }
      } else if (request.probeTop && item.stream.infoHash) {
        if (candidatesToProbe.length < 3) {
          candidatesToProbe.push({ item, allowTorrent: true });
        }
      }
    }

    // Fire-and-forget pre-resolve + Head/Tail RAM prefetch of the top recommended direct HTTP/Debrid stream
    // so TorBox's 302 redirect, CDN TLS handshake, and MKV Cues are already in RAM when the user clicks Play.
    const topDirect = ranked[0];
    if (topDirect?.stream.url && /^https?:\/\//i.test(topDirect.stream.url)) {
      if (this.localStreamProxy?.canProxyUrl(topDirect.stream.url)) {
        void this.localStreamProxy.prewarmUrl(topDirect.stream.url);
      } else if (this.urlResolver) {
        void this.urlResolver.resolveAndWarm(topDirect.stream.url);
      }
    }

    if (candidatesToProbe.length > 0) {
      const probedResults = await Promise.all(
        candidatesToProbe.map(async ({ item, allowTorrent }) => {
          const tracks = await this.probeStreamSubtitles(
            item.stream,
            getStreamUniqueId(item.stream, 0),
            allowTorrent,
          );
          return tracks !== null;
        }),
      );
      probedCount += probedResults.filter(Boolean).length;

      // Re-rank with verified embedded subtitle data!
      ranked = rankStreams(rawStreams, {
        preferredSubLang,
        preferCachedDebrid,
        usingLibmpv,
        probedSubtitlesById: this.probedSubtitles,
        preferredBingeGroup: extraRankHints?.preferredBingeGroup,
        preferredAddonId: extraRankHints?.preferredAddonId,
      });
    }

    const withUrls = ranked.slice(0, 12).map((item) => {
      const { addonTransportUrl, ...safeStream } = item.stream;
      return {
        ...item,
        stream: safeStream,
        playerHashUrl: buildStremioPlayerHashUrl({
          stream: safeStream,
          type: request.type,
          imdbId: request.imdbId,
          videoId: request.videoId,
          addonTransportUrl,
        }),
      };
    });

    return {
      videoId: request.videoId,
      preferredSubLang,
      streams: withUrls,
      recommended: withUrls[0] ?? null,
      probedCount,
      queriedAddons,
      fetchedAt: Date.now(),
    };
  }

  /**
   * Silently pre-resolves the top cached HTTP/Debrid stream for the #1 "Continue Watching" item
   * right after library sync, so clicking Continue Watching skips the TorBox 302 cold start.
   */
  async prewarmContinueWatching(snapshot: StremioLibrarySnapshot): Promise<void> {
    if (!this.urlResolver) return;
    const topItem = snapshot.watching[0];
    if (!topItem) return;

    const type = topItem.type === 'movie' ? 'movie' : topItem.type === 'series' ? 'series' : null;
    if (!type) return;

    const videoId = topItem.state.videoId || topItem.id;
    if (!videoId || !videoId.startsWith('tt')) return;

    const prewarmKey = `${type}:${videoId}`;
    if (this.lastContinueWatchingPrewarmKey === prewarmKey) return;
    this.lastContinueWatchingPrewarmKey = prewarmKey;

    try {
      const { streams } = await this.fetchRawStreams(type, videoId);
      if (streams.length === 0) return;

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
          await this.localStreamProxy.prewarmUrl(bestDirect.stream.url);
        } else {
          await this.urlResolver.resolveAndWarm(bestDirect.stream.url, { maxBytes: 128 * 1024 });
        }
      }
    } catch {
      // Non-fatal background warmup
    }
  }
}
