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
  StremioStreamRaw,
} from '../shared/types';
import type { SettingsStore } from './settingsStore';
import type { StreamAddonEndpoint, StremioDataService } from './stremioDataService';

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

async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number): Promise<T | null> {
  const controller = new AbortController();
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
  }
}

export class StreamPickerService {
  private readonly probeCachePath: string;
  private readonly probedSubtitles = new Map<string, ProbedSubtitleTrack[]>();
  private readonly streamListCache = new Map<string, CachedAddonStreams>();

  constructor(
    userDataDir: string,
    private readonly settingsStore: SettingsStore,
    private readonly stremioDataService: StremioDataService,
    private readonly isUsingLibmpv: () => boolean,
  ) {
    this.probeCachePath = join(userDataDir, 'probed-subtitles-cache.json');
    this.loadProbeCache();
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

    let mediaUrl: string | null = null;
    if (stream.url && /^https?:\/\//i.test(stream.url)) {
      mediaUrl = stream.url;
    } else if (stream.infoHash && allowTorrentStart) {
      const hash = stream.infoHash.toLowerCase();
      const idx = typeof stream.fileIdx === 'number' ? stream.fileIdx : 0;
      await fetchJsonWithTimeout(`${SERVER_BASE_URL}/${hash}/create`, 3000);
      mediaUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
    }

    if (!mediaUrl) return null;

    const probeUrl = `${SERVER_BASE_URL}/hlsv2/probe?${new URLSearchParams([['mediaURL', mediaUrl]]).toString()}`;
    const probed = await fetchJsonWithTimeout<{
      streams?: Array<{
        track?: string;
        codec?: string;
        language?: string | null;
        title?: string | null;
      }>;
    }>(probeUrl, allowTorrentStart ? 5500 : 3500);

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
        // Lightweight DNS/TLS/CDN warm-up for direct HTTP / debrid streams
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

    // Pass 2: Probe embedded subtitle tracks on top direct HTTP/Debrid candidates (fast)
    // and optionally top 3 P2P torrents when explicitly requested (`probeTop: true`)
    let probedCount = 0;
    const candidatesToProbe: Array<{ item: RankedStream; allowTorrent: boolean }> = [];

    for (const item of ranked.slice(0, 6)) {
      if (this.probedSubtitles.has(item.id)) {
        probedCount++;
        continue;
      }
      if (item.stream.url && /^https?:\/\//i.test(item.stream.url) && autoProbeTopStreams) {
        if (candidatesToProbe.length < 3) {
          candidatesToProbe.push({ item, allowTorrent: false });
        }
      } else if (request.probeTop && item.stream.infoHash) {
        if (candidatesToProbe.length < 3) {
          candidatesToProbe.push({ item, allowTorrent: true });
        }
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
}
