import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import {
  buildStremioPlayerHashUrl,
  classifyStreamProbePolicy,
  getStreamUniqueId,
  matchesPreferredLanguage,
  rankStreams,
  type StreamProbePolicy,
} from '../shared/streamScorer';
import type {
  ProbedSubtitleTrack,
  RankedStream,
  StreamPickerRequest,
  StreamPickerResponse,
  StremioLibrarySnapshot,
  StremioStreamRaw,
  SubHintTier,
} from '../shared/types';
import {
  cachedIpv4Lookup,
  FastMediaProber,
  parseSubtitleTracksFromHeaderBuffer,
  safeCachedIpv4Lookup,
} from './fastMediaProber';
import { validateOutboundHttpUrl } from './safeNet';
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
const STREAM_CACHE_MAX_ENTRIES = 60;
const PROBE_CACHE_MAX_ENTRIES = 2500;
const RECENT_STREAMS_MAX_ENTRIES = 500;
const MAX_PROBE_LOOKUPS_CAP = 30;
const PROBE_TIMEOUT_MS = 1600;
const SERVER_BASE_URL = 'http://127.0.0.1:11470';
const ADDON_TIMEOUT_MS = 2500;
const FIRST_ADDON_COALESCE_MS = 140;
const PROGRESSIVE_EMIT_THROTTLE_MS = 80;
const VALID_INFO_HASH_RE = /^[a-f0-9]{40}$/i;

export interface ProbePlanTask {
  item: RankedStream;
  allowTorrent: boolean;
  policy: StreamProbePolicy;
  hintTier: SubHintTier;
}

export interface PlanHintFirstProbeOptions {
  effectiveCap: number;
  stopAfterVerifiedCount: number;
  autoProbeTopStreams: boolean;
  probeTop: boolean;
  probeCachedTorBox: boolean;
  alreadyProbedIds: { has(id: string): boolean };
  seenDedupKeys: Set<string>;
  existingQueuedTotal?: number;
  existingTorBoxQueued?: number;
  existingDebridQueued?: number;
  existingTorrentQueued?: number;
}

const HINT_TIER_ORDER: Record<SubHintTier, number> = {
  explicit: 0,
  likely: 1,
  none: 2,
};

/**
 * Pure Hint-First probe planner:
 * 1. Scans ALL ranked streams (never truncating before seeing hinted items further down the list).
 * 2. Groups eligible streams into 3 confidence tiers:
 *    - Tier 1 (`explicit`): Explicit preferred-language hint (e.g. Arabic, 🇸🇦, ARA, Shahid, addon sub metadata)
 *    - Tier 2 (`likely`): Multi-Sub / streaming WEB-DL / anime fansub groups (NF, ATVP, DSNP, AMZN, SubsPlease, etc.)
 *    - Tier 3 (`none`): Unhinted streams (NEVER probed on TorBox!)
 * 3. Preserves quality/health score ordering within each tier.
 * 4. Enforces strict per-provider caps and never queues uncached Debrid/TorBox streams.
 */
export function planHintFirstProbeQueue(
  rankedList: readonly RankedStream[],
  options: PlanHintFirstProbeOptions,
): {
  tasks: ProbePlanTask[];
  torboxQueuedDelta: number;
  debridQueuedDelta: number;
  torrentQueuedDelta: number;
} {
  const existingTotal = options.existingQueuedTotal ?? 0;
  const remainingTotal = Math.max(0, options.effectiveCap - existingTotal);
  if (remainingTotal <= 0) {
    return { tasks: [], torboxQueuedDelta: 0, debridQueuedDelta: 0, torrentQueuedDelta: 0 };
  }

  const stopTarget = Math.max(1, Math.min(3, Math.round(options.stopAfterVerifiedCount || 1)));
  // Keep TorBox attempts strictly bounded even if user sets maxProbeLookups=30
  const torboxCap = Math.min(options.effectiveCap, Math.max(3, stopTarget + 2));
  const debridCap = Math.min(options.effectiveCap, Math.max(4, stopTarget + 3));

  let torboxQueued = options.existingTorBoxQueued ?? 0;
  let debridQueued = options.existingDebridQueued ?? 0;
  let torrentQueued = options.existingTorrentQueued ?? 0;

  const buckets: Record<SubHintTier, ProbePlanTask[]> = {
    explicit: [],
    likely: [],
    none: [],
  };

  for (const item of rankedList) {
    const dedupKey = toContentProbeCacheKey(item.stream, item.id);
    if (options.seenDedupKeys.has(dedupKey)) continue;
    if (options.alreadyProbedIds.has(item.id)) {
      options.seenDedupKeys.add(dedupKey);
      continue;
    }

    const hintTier: SubHintTier = item.subHintTier ?? 'none';

    if (
      item.stream.url &&
      /^https?:\/\//i.test(item.stream.url) &&
      (options.autoProbeTopStreams || options.probeTop)
    ) {
      const policy = classifyStreamProbePolicy(item.stream);
      // Uncached Debrid/TorBox must NEVER be probed (triggers cloud downloads!)
      if (policy === 'skip-uncached') continue;
      // Never waste background probes on unhealthy CAM/low-seeder links
      if (!item.isHealthy) continue;

      if (policy === 'torbox-hint-only') {
        // TorBox strict safety gate: cached [TB+] only, opt-in enabled, and MUST have a subtitle hint!
        if (!options.probeCachedTorBox || !item.isCachedDebrid || item.isUncachedDebrid) continue;
        if (hintTier === 'none') continue;
      }

      options.seenDedupKeys.add(dedupKey);
      buckets[hintTier].push({ item, allowTorrent: false, policy, hintTier });
    } else if (options.probeTop && item.stream.infoHash) {
      if (!item.isHealthy) continue;
      options.seenDedupKeys.add(dedupKey);
      buckets[hintTier].push({ item, allowTorrent: true, policy: 'direct-fast', hintTier });
    }
  }

  const orderedCandidates = [...buckets.explicit, ...buckets.likely, ...buckets.none];
  const selected: ProbePlanTask[] = [];
  let torboxQueuedDelta = 0;
  let debridQueuedDelta = 0;
  let torrentQueuedDelta = 0;

  for (const task of orderedCandidates) {
    if (selected.length >= remainingTotal) break;

    if (task.allowTorrent) {
      if (torrentQueued >= 4) continue;
      torrentQueued++;
      torrentQueuedDelta++;
      selected.push(task);
      continue;
    }

    if (task.policy === 'torbox-hint-only') {
      if (torboxQueued >= torboxCap) continue;
      torboxQueued++;
      torboxQueuedDelta++;
      selected.push(task);
      continue;
    }

    if (task.policy === 'debrid-throttled') {
      if (debridQueued >= debridCap) continue;
      debridQueued++;
      debridQueuedDelta++;
      selected.push(task);
      continue;
    }

    selected.push(task);
  }

  return {
    tasks: selected,
    torboxQueuedDelta,
    debridQueuedDelta,
    torrentQueuedDelta,
  };
}

/**
 * Merges late-arriving ranked candidates into the unvisited tail (`probeQueue.slice(cursor)`)
 * of an active probe queue so Tier-1 explicit subtitle streams from slower addons can displace
 * lower-tier unvisited candidates even when `probeQueue.length === effectiveCap`.
 */
export function mergeLateProbeCandidates(
  probeQueue: ProbePlanTask[],
  cursor: number,
  rankedList: RankedStream[],
  options: {
    effectiveCap: number;
    stopAfterVerifiedCount: number;
    autoProbeTopStreams: boolean;
    probeTop: boolean;
    probeCachedTorBox: boolean;
    alreadyProbedIds: ReadonlyMap<string, ProbedSubtitleTrack[]>;
  },
): void {
  const visitedCount = Math.min(cursor, probeQueue.length);
  const remainingTotal = Math.max(0, options.effectiveCap - visitedCount);
  if (remainingTotal <= 0) return;

  const stopTarget = Math.max(1, Math.min(3, Math.round(options.stopAfterVerifiedCount || 1)));
  const torboxCap = Math.min(options.effectiveCap, Math.max(3, stopTarget + 2));
  const debridCap = Math.min(options.effectiveCap, Math.max(4, stopTarget + 3));

  const visitedKeys = new Set<string>();
  let visitedTorBox = 0;
  let visitedDebrid = 0;
  let visitedTorrent = 0;
  for (let i = 0; i < visitedCount; i++) {
    const t = probeQueue[i];
    visitedKeys.add(toContentProbeCacheKey(t.item.stream, t.item.id));
    if (t.allowTorrent) visitedTorrent++;
    else if (t.policy === 'torbox-hint-only') visitedTorBox++;
    else if (t.policy === 'debrid-throttled') visitedDebrid++;
  }

  // Deduplicate combined unvisited tail + newly eligible candidates by content key
  const candidateByKey = new Map<string, ProbePlanTask>();
  for (let i = visitedCount; i < probeQueue.length; i++) {
    const t = probeQueue[i];
    const key = toContentProbeCacheKey(t.item.stream, t.item.id);
    if (visitedKeys.has(key) || options.alreadyProbedIds.has(t.item.id)) continue;
    candidateByKey.set(key, t);
  }

  for (const item of rankedList) {
    const key = toContentProbeCacheKey(item.stream, item.id);
    if (visitedKeys.has(key) || options.alreadyProbedIds.has(item.id)) continue;

    const hintTier: SubHintTier = item.subHintTier ?? 'none';
    let candidate: ProbePlanTask | null = null;

    if (
      item.stream.url &&
      /^https?:\/\//i.test(item.stream.url) &&
      (options.autoProbeTopStreams || options.probeTop)
    ) {
      const policy = classifyStreamProbePolicy(item.stream);
      if (policy === 'skip-uncached') continue;
      if (!item.isHealthy) continue;
      if (policy === 'torbox-hint-only') {
        if (!options.probeCachedTorBox || !item.isCachedDebrid || item.isUncachedDebrid) continue;
        if (hintTier === 'none') continue;
      }
      candidate = { item, allowTorrent: false, policy, hintTier };
    } else if (options.probeTop && item.stream.infoHash) {
      if (!item.isHealthy) continue;
      candidate = { item, allowTorrent: true, policy: 'direct-fast', hintTier };
    }

    if (!candidate) continue;
    const prev = candidateByKey.get(key);
    if (!prev) {
      candidateByKey.set(key, candidate);
    } else {
      const tierDiff = HINT_TIER_ORDER[candidate.hintTier] - HINT_TIER_ORDER[prev.hintTier];
      if (tierDiff < 0 || (tierDiff === 0 && candidate.item.score > prev.item.score)) {
        candidateByKey.set(key, candidate);
      }
    }
  }

  const combined = Array.from(candidateByKey.values()).sort((a, b) => {
    const tierDiff = HINT_TIER_ORDER[a.hintTier] - HINT_TIER_ORDER[b.hintTier];
    if (tierDiff !== 0) return tierDiff;
    return b.item.score - a.item.score;
  });

  const reselected: ProbePlanTask[] = [];
  let torboxCount = visitedTorBox;
  let debridCount = visitedDebrid;
  let torrentCount = visitedTorrent;

  for (const task of combined) {
    if (reselected.length >= remainingTotal) break;
    if (task.allowTorrent) {
      if (torrentCount >= 4) continue;
      torrentCount++;
      reselected.push(task);
      continue;
    }
    if (task.policy === 'torbox-hint-only') {
      if (torboxCount >= torboxCap) continue;
      torboxCount++;
      reselected.push(task);
      continue;
    }
    if (task.policy === 'debrid-throttled') {
      if (debridCount >= debridCap) continue;
      debridCount++;
      reselected.push(task);
      continue;
    }
    reselected.push(task);
  }

  probeQueue.splice(visitedCount, probeQueue.length - visitedCount, ...reselected);
}

function isCircuitBreakerHttpStatus(status: number | undefined): boolean {
  if (typeof status !== 'number') return false;
  return status === 403 || status === 429 || status >= 500;
}

function toSafeProbeCacheKey(streamId: string): string {
  if (streamId.startsWith('url:')) {
    return `urlsha:${createHash('sha256').update(streamId.slice(4)).digest('hex')}`;
  }
  return streamId;
}

/**
 * Stable content-identity disk cache key so probe results are reused across addons
 * and rotating Debrid tokens (giving instant 0 ms hits on repeat releases).
 * Never writes plaintext URLs/tokens to disk.
 */
export function toContentProbeCacheKey(stream: StremioStreamRaw, streamId: string): string {
  if (stream.infoHash) {
    return `bt:${stream.infoHash.toLowerCase()}:${stream.fileIdx ?? 0}`;
  }
  const filename = stream.behaviorHints?.filename?.trim().toLowerCase();
  if (filename && filename.length >= 6) {
    const size =
      typeof stream.behaviorHints?.videoSize === 'number' && stream.behaviorHints.videoSize > 0
        ? stream.behaviorHints.videoSize
        : 0;
    const hash = createHash('sha256').update(`${filename}|${size}`).digest('hex').slice(0, 32);
    return `fn:${hash}`;
  }
  return toSafeProbeCacheKey(streamId);
}

function addonBaseUrl(transportUrl: string): string {
  return transportUrl.replace(/\/manifest\.json(?:\?.*)?$/i, '').replace(/\/+$/, '');
}

const addonHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 32,
  maxFreeSockets: 16,
  lookup: safeCachedIpv4Lookup,
});
const addonHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 32,
  maxFreeSockets: 16,
  lookup: safeCachedIpv4Lookup,
});
const localServerHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 8,
  maxFreeSockets: 4,
  lookup: cachedIpv4Lookup,
});

/**
 * IPv4-only keep-alive JSON fetcher (bypasses ISP IPv6 blackholes that stall Node fetch()).
 * Validates URLs and blocks loopback/private/link-local IPs unless `allowLocalStreamingServer` is true.
 */
function fetchJsonIpv4<T>(
  rawUrl: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  redirectDepth = 0,
  allowLocalStreamingServer = false,
): Promise<T | null> {
  if (externalSignal?.aborted || redirectDepth > 4) return Promise.resolve(null);

  return new Promise((resolve) => {
    const parsed = validateOutboundHttpUrl(rawUrl, { allowLocalStreamingServer });
    if (!parsed) {
      resolve(null);
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const useLocalAgent = !isHttps && allowLocalStreamingServer && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const done = (val: T | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onAbort) externalSignal?.removeEventListener('abort', onAbort);
      resolve(val);
    };

    let req: http.ClientRequest;
    try {
      req = mod.request(
        parsed,
        {
          method: 'GET',
          agent: isHttps ? addonHttpsAgent : useLocalAgent ? localServerHttpAgent : addonHttpAgent,
          headers: {
            Accept: 'application/json',
            'Accept-Encoding': 'gzip, deflate, br',
            'User-Agent': 'StremioEnhanced/1.3',
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            try {
              const nextUrl = new URL(res.headers.location, parsed).toString();
              void fetchJsonIpv4<T>(
                nextUrl,
                timeoutMs,
                externalSignal,
                redirectDepth + 1,
                allowLocalStreamingServer,
              )
                .then(done)
                .catch(() => done(null));
            } catch {
              done(null);
            }
            return;
          }
        if (status < 200 || status >= 300) {
          res.resume();
          done(null);
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const MAX_JSON_BYTES = 4 * 1024 * 1024;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_JSON_BYTES) {
            res.destroy();
            done(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            let body = Buffer.concat(chunks, totalBytes);
            const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
            if (enc.includes('br')) {
              body = brotliDecompressSync(body, { maxOutputLength: 8 * 1024 * 1024 });
            } else if (enc.includes('gzip')) {
              body = gunzipSync(body, { maxOutputLength: 8 * 1024 * 1024 });
            } else if (enc.includes('deflate')) {
              body = inflateSync(body, { maxOutputLength: 8 * 1024 * 1024 });
            }
            done(JSON.parse(body.toString('utf8')) as T);
          } catch {
            done(null);
          }
        });
        res.on('error', () => done(null));
      },
      );
    } catch {
      done(null);
      return;
    }

    onAbort = () => {
      req.destroy();
      done(null);
    };
    externalSignal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      req.destroy();
      done(null);
    }, timeoutMs);

    req.on('error', () => done(null));
    req.end();
  });
}

interface SharedInFlightProbe {
  promise: Promise<{ tracks: ProbedSubtitleTrack[] | null; httpStatus?: number }>;
  controller: AbortController;
  activeCallers: number;
}

export class StreamPickerService {
  private readonly probeCachePath: string;
  private readonly diskProbeCache = new Map<string, ProbedSubtitleTrack[]>();
  private readonly probedSubtitles = new Map<string, ProbedSubtitleTrack[]>();
  private readonly inFlightProbes = new Map<string, SharedInFlightProbe>();
  private readonly streamListCache = new Map<string, CachedAddonStreams>();
  private readonly recentStreamByUrl = new Map<string, StremioStreamRaw>();
  private readonly fastProber = new FastMediaProber();
  private probeAbort = new AbortController();
  private activeDetailVideoId = '';
  private lastContinueWatchingPrewarmKey = '';

  private saveCacheTimer: ReturnType<typeof setTimeout> | null = null;
  private saveCacheDirty = false;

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
    if (this.saveCacheTimer) {
      clearTimeout(this.saveCacheTimer);
      this.saveCacheTimer = null;
    }
    if (this.saveCacheDirty) {
      this.saveProbeCacheSync();
    }
    this.fastProber.dispose();
  }

  /**
   * Immediately cancels any background subtitle probes and redirect warmups
   * the instant the user starts playback or switches to a different episode.
   */
  abortBackgroundProbes(exceptRawUrl?: string): void {
    this.probeAbort.abort();
    this.probeAbort = new AbortController();
    this.urlResolver?.abortBackgroundWork();
    this.localStreamProxy?.abortBackgroundPrewarms(exceptRawUrl);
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
      if (migratedPlaintextUrl) {
        this.saveProbeCache();
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private trimProbeCaches(): Array<[string, ProbedSubtitleTrack[]]> {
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
    return Array.from(this.diskProbeCache.entries()).slice(-PROBE_CACHE_MAX_ENTRIES);
  }

  private saveProbeCacheSync(): void {
    let tmpPath = '';
    try {
      this.saveCacheDirty = false;
      mkdirSync(join(this.probeCachePath, '..'), { recursive: true });
      const entries = this.trimProbeCaches();
      tmpPath = `${this.probeCachePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(entries)), 'utf8');
      renameSync(tmpPath, this.probeCachePath);
    } catch {
      if (tmpPath) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup error
        }
      }
    }
  }

  private saveProbeCache(): void {
    this.saveCacheDirty = true;
    if (this.saveCacheTimer) return;
    this.saveCacheTimer = setTimeout(() => {
      this.saveCacheTimer = null;
      if (!this.saveCacheDirty) return;
      this.saveCacheDirty = false;
      const entries = this.trimProbeCaches();
      const serialized = JSON.stringify(Object.fromEntries(entries));
      const tmpPath = `${this.probeCachePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
      void mkdir(join(this.probeCachePath, '..'), { recursive: true })
        .then(() => writeFile(tmpPath, serialized, 'utf8'))
        .then(() => rename(tmpPath, this.probeCachePath))
        .catch(() => {
          void unlink(tmpPath).catch(() => {});
        });
    }, 350);
  }

  private lookupCachedProbe(stream: StremioStreamRaw, streamId: string): ProbedSubtitleTrack[] | undefined {
    const direct = this.probedSubtitles.get(streamId);
    if (direct) return direct;
    const contentKey = toContentProbeCacheKey(stream, streamId);
    const byContent = this.diskProbeCache.get(contentKey);
    if (byContent) {
      this.probedSubtitles.set(streamId, byContent);
      return byContent;
    }
    const safeIdKey = toSafeProbeCacheKey(streamId);
    if (safeIdKey !== contentKey) {
      const bySafe = this.diskProbeCache.get(safeIdKey);
      if (bySafe) {
        this.probedSubtitles.set(streamId, bySafe);
        return bySafe;
      }
    }
    return undefined;
  }

  private storeCachedProbe(
    stream: StremioStreamRaw,
    streamId: string,
    tracks: ProbedSubtitleTrack[],
  ): void {
    this.probedSubtitles.set(streamId, tracks);
    const contentKey = toContentProbeCacheKey(stream, streamId);
    this.diskProbeCache.set(contentKey, tracks);
  }

  private rememberRecentStreams(streams: readonly StremioStreamRaw[]): void {
    for (const s of streams) {
      if (s.url && /^https?:\/\//i.test(s.url)) {
        this.recentStreamByUrl.delete(s.url);
        this.recentStreamByUrl.set(s.url, s);
      }
    }
    while (this.recentStreamByUrl.size > RECENT_STREAMS_MAX_ENTRIES) {
      const oldest = this.recentStreamByUrl.keys().next().value;
      if (oldest !== undefined) this.recentStreamByUrl.delete(oldest);
      else break;
    }
  }

  /**
   * Zero-slot Passive Learn-On-Play: records real embedded subtitle tracks reported by
   * libmpv during playback into the content-identity disk cache so future visits show
   * verified embedded badges with 0 network probes and 0 TorBox/Debrid slots used.
   */
  recordPlayedStreamSubtitles(rawUrl: string, tracks: ProbedSubtitleTrack[]): boolean {
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl) || !Array.isArray(tracks)) return false;
    const matched = this.recentStreamByUrl.get(rawUrl) ?? { url: rawUrl };
    const streamId = getStreamUniqueId(matched, 0);
    this.storeCachedProbe(matched, streamId, tracks);
    const safeUrlKey = toSafeProbeCacheKey(`url:${rawUrl}`);
    this.diskProbeCache.set(safeUrlKey, tracks);
    this.saveProbeCache();
    return true;
  }

  private hydrateKnownProbes(rawStreams: readonly StremioStreamRaw[]): void {
    for (let i = 0; i < rawStreams.length; i++) {
      const stream = rawStreams[i];
      const id = getStreamUniqueId(stream, i);
      const cached = this.lookupCachedProbe(stream, id);
      if (!cached && stream.url && /^https?:\/\//i.test(stream.url)) {
        // Zero-network RAM fast path: if LocalStreamProxy already holds Block 0 in RAM, parse it now
        const ramHead = this.localStreamProxy?.getHeadBuffer(stream.url);
        if (ramHead) {
          const parsedRam = parseSubtitleTracksFromHeaderBuffer(ramHead);
          if (parsedRam.parsed) {
            this.storeCachedProbe(stream, id, parsedRam.tracks);
          }
        }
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
        const data = await fetchJsonIpv4<{ streams?: StremioStreamRaw[] }>(
          url,
          ADDON_TIMEOUT_MS,
          signal,
        );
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
    if (!signal?.aborted) {
      this.putStreamListCache(cacheKey, flat, addons.length);
    }
    return { streams: flat, queriedAddons: addons.length };
  }

  private putStreamListCache(
    cacheKey: string,
    streams: StremioStreamRaw[],
    queriedAddons: number,
  ): void {
    if (streams.length === 0) return;
    this.rememberRecentStreams(streams);
    this.streamListCache.delete(cacheKey);
    this.streamListCache.set(cacheKey, {
      fetchedAt: Date.now(),
      streams,
      queriedAddons,
    });
    while (this.streamListCache.size > STREAM_CACHE_MAX_ENTRIES) {
      const oldest = this.streamListCache.keys().next().value;
      if (oldest !== undefined) this.streamListCache.delete(oldest);
      else break;
    }
  }

  /**
   * Progressive addon fetcher: resolves as soon as the first fast addon returns streams
   * (+ a 180 ms grace window to coalesce other fast addons) instead of blocking 6.5 s
   * waiting for the slowest or dead addon! Slower addons continue in the background and
   * invoke `onMoreStreams` when they finish.
   */
  private fetchRawStreamsProgressive(
    type: 'movie' | 'series',
    videoId: string,
    signal: AbortSignal | undefined,
    onMoreStreams: (allStreams: StremioStreamRaw[], queriedAddons: number) => void,
  ): Promise<{ streams: StremioStreamRaw[]; queriedAddons: number }> {
    const cacheKey = `${type}:${videoId}`;
    const cached = this.streamListCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < STREAM_CACHE_TTL_MS) {
      return Promise.resolve({ streams: cached.streams, queriedAddons: cached.queriedAddons });
    }

    const addons = this.getStreamAddons(type);
    if (addons.length === 0 || signal?.aborted) {
      return Promise.resolve({ streams: [], queriedAddons: 0 });
    }

    return new Promise((resolve) => {
      const accumulated: StremioStreamRaw[] = [];
      let completed = 0;
      let resolvedInitial = false;
      let coalesceTimer: NodeJS.Timeout | null = null;

      const finishInitial = () => {
        if (resolvedInitial) return;
        resolvedInitial = true;
        if (coalesceTimer) {
          clearTimeout(coalesceTimer);
          coalesceTimer = null;
        }
        if (accumulated.length > 0) {
          this.rememberRecentStreams(accumulated);
        }
        resolve({ streams: [...accumulated], queriedAddons: addons.length });
      };

      const onAddonDone = (items: StremioStreamRaw[]) => {
        completed++;
        if (items.length > 0) {
          accumulated.push(...items);
          this.rememberRecentStreams(items);
        }

        if (completed >= addons.length) {
          if (!signal?.aborted) {
            this.putStreamListCache(cacheKey, [...accumulated], addons.length);
          }
          if (!resolvedInitial) {
            finishInitial();
          } else if (items.length > 0 && !signal?.aborted) {
            onMoreStreams([...accumulated], addons.length);
          }
          return;
        }

        if (!resolvedInitial && accumulated.length > 0 && !coalesceTimer) {
          // Wait a tiny 140ms grace window so peer fast addons coalesce into the initial card
          coalesceTimer = setTimeout(finishInitial, FIRST_ADDON_COALESCE_MS);
        } else if (resolvedInitial && items.length > 0 && !signal?.aborted) {
          onMoreStreams([...accumulated], addons.length);
        }
      };

      for (const addon of addons) {
        const base = addonBaseUrl(addon.transportUrl!);
        const url = `${base}/stream/${encodeURIComponent(type)}/${encodeURIComponent(videoId)}.json`;
        void fetchJsonIpv4<{ streams?: StremioStreamRaw[] }>(url, ADDON_TIMEOUT_MS, signal)
          .then((data) => {
            const list =
              data && Array.isArray(data.streams)
                ? data.streams.map((s) => ({
                    ...s,
                    addonName: addon.name,
                    addonId: addon.id,
                    addonTransportUrl: addon.transportUrl,
                  }))
                : [];
            onAddonDone(list);
          })
          .catch(() => onAddonDone([]));
      }
    });
  }

  private async probeStreamSubtitles(
    stream: StremioStreamRaw,
    streamId: string,
    allowTorrentStart: boolean,
    probeSignal: AbortSignal,
  ): Promise<{ tracks: ProbedSubtitleTrack[] | null; httpStatus?: number }> {
    const existing = this.lookupCachedProbe(stream, streamId);
    if (existing) return { tracks: existing };
    if (probeSignal.aborted) return { tracks: null };

    const contentKey = toContentProbeCacheKey(stream, streamId);

    const attachCallerToShared = (
      entry: SharedInFlightProbe,
    ): Promise<{ tracks: ProbedSubtitleTrack[] | null; httpStatus?: number }> => {
      entry.activeCallers++;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (res: { tracks: ProbedSubtitleTrack[] | null; httpStatus?: number }) => {
          if (settled) return;
          settled = true;
          probeSignal.removeEventListener('abort', onCallerAbort);
          resolve(res);
        };
        const onCallerAbort = () => {
          entry.activeCallers = Math.max(0, entry.activeCallers - 1);
          if (entry.activeCallers === 0) {
            if (this.inFlightProbes.get(contentKey) === entry) {
              this.inFlightProbes.delete(contentKey);
            }
            entry.controller.abort();
          }
          finish({ tracks: null });
        };
        if (probeSignal.aborted) {
          onCallerAbort();
          return;
        }
        probeSignal.addEventListener('abort', onCallerAbort, { once: true });
        void entry.promise.then(
          (shared) => {
            if (!settled && shared.tracks) {
              this.probedSubtitles.set(streamId, shared.tracks);
            }
            finish(shared);
          },
          () => finish({ tracks: null }),
        );
      });
    };

    const existingShared = this.inFlightProbes.get(contentKey);
    if (existingShared) {
      return attachCallerToShared(existingShared);
    }

    const sharedController = new AbortController();
    const sharedSignal = sharedController.signal;

    const work = (async (): Promise<{ tracks: ProbedSubtitleTrack[] | null; httpStatus?: number }> => {
      let mediaUrl: string | null = null;
      if (stream.url && /^https?:\/\//i.test(stream.url)) {
        // Zero-network fast path: if LocalStreamProxy already prefetched Block 0, parse in 0.1 ms!
        const ramHead = this.localStreamProxy?.getHeadBuffer(stream.url);
        if (ramHead) {
          const parsedRam = parseSubtitleTracksFromHeaderBuffer(ramHead);
          if (parsedRam.parsed) {
            this.storeCachedProbe(stream, streamId, parsedRam.tracks);
            return { tracks: parsedRam.tracks };
          }
        }

        // Reuse pre-resolved direct CDN URL if available so we don't hit Debrid requestdl twice
        mediaUrl =
          this.localStreamProxy?.getCachedFinalUrl(stream.url) ??
          this.urlResolver?.getCachedFinalUrl(stream.url) ??
          stream.url;
      } else if (stream.infoHash && allowTorrentStart) {
        const hash = stream.infoHash.trim().toLowerCase();
        if (!VALID_INFO_HASH_RE.test(hash)) return { tracks: null };
        const idx =
          typeof stream.fileIdx === 'number' && Number.isInteger(stream.fileIdx) && stream.fileIdx >= 0
            ? stream.fileIdx
            : 0;
        await fetchJsonIpv4(`${SERVER_BASE_URL}/${hash}/create`, 2500, sharedSignal, 0, true);
        mediaUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
      }

      if (!mediaUrl || sharedSignal.aborted) return { tracks: null };

      // Fast path: pure-Node incremental Matroska EBML / MP4 header prober (no ffprobe spawn!)
      if (!allowTorrentStart && stream.url && /^https?:\/\//i.test(mediaUrl)) {
        const detailed = await this.fastProber.probeUrlDetailed(
          mediaUrl,
          PROBE_TIMEOUT_MS,
          sharedSignal,
        );
        const fast = detailed.result;
        if (fast) {
          this.storeCachedProbe(stream, streamId, fast.tracks);
          // Feed resolved CDN URL back into proxy & resolver so clicking Play skips Debrid 302!
          if (fast.finalUrl && fast.finalUrl !== stream.url) {
            this.localStreamProxy?.seedResolvedUrl(stream.url, fast.finalUrl);
            this.urlResolver?.seedResolvedUrl(stream.url, fast.finalUrl, fast.bytesRead);
          }
          return { tracks: fast.tracks };
        }
        // Do NOT fall back to slow ffprobe.exe (hlsv2/probe) on passive HTTP stream timeouts!
        return { tracks: null, httpStatus: detailed.httpStatus };
      }

      // Fallback for torrents (only when explicitly probing infoHash streams)
      const probeUrl = `${SERVER_BASE_URL}/hlsv2/probe?${new URLSearchParams([['mediaURL', mediaUrl]]).toString()}`;
      const probed = await fetchJsonIpv4<{
        streams?: Array<{
          track?: string;
          codec?: string;
          language?: string | null;
          title?: string | null;
        }>;
      }>(probeUrl, 4500, sharedSignal, 0, true);

      if (!probed || !Array.isArray(probed.streams)) return { tracks: null };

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

      this.storeCachedProbe(stream, streamId, subs);
      return { tracks: subs };
    })().finally(() => {
      if (this.inFlightProbes.get(contentKey)?.controller === sharedController) {
        this.inFlightProbes.delete(contentKey);
      }
    });

    const entry: SharedInFlightProbe = {
      promise: work,
      controller: sharedController,
      activeCallers: 0,
    };
    this.inFlightProbes.set(contentKey, entry);
    return attachCallerToShared(entry);
  }

  async prewarmStream(
    stream: StremioStreamRaw,
    signal?: AbortSignal,
    maxBytes = 8 * 1024 * 1024,
    options?: { allowDuringPlayback?: boolean; prefetchBlocks?: number; userInitiated?: boolean },
  ): Promise<{ ok: boolean; bytesPreloaded: number }> {
    try {
      const policy = classifyStreamProbePolicy(stream);
      // Never prewarm uncached Debrid links (they queue downloads and stall slots)
      if (policy === 'skip-uncached') {
        return { ok: false, bytesPreloaded: 0 };
      }
      // Protect TorBox slots: only prewarm TorBox links on explicit user play/next-episode action
      if (policy === 'torbox-hint-only' && !options?.userInitiated) {
        return { ok: false, bytesPreloaded: 0 };
      }

      if (stream.infoHash) {
        const hash = stream.infoHash.trim().toLowerCase();
        if (!VALID_INFO_HASH_RE.test(hash)) {
          return { ok: false, bytesPreloaded: 0 };
        }
        const idx =
          typeof stream.fileIdx === 'number' && Number.isInteger(stream.fileIdx) && stream.fileIdx >= 0
            ? stream.fileIdx
            : 0;
        const createRes = await fetch(`${SERVER_BASE_URL}/${hash}/create`, { signal });
        await createRes.body?.cancel().catch(() => {});
        if (!createRes.ok) return { ok: false, bytesPreloaded: 0 };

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
        if (!validateOutboundHttpUrl(stream.url)) {
          return { ok: false, bytesPreloaded: 0 };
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
    const {
      preferredSubLang,
      preferCachedDebrid,
      autoProbeTopStreams,
      maxProbeLookups,
      stopAfterVerifiedCount,
      probeCachedTorBox,
    } = settings.streamPicker;
    const rawCap =
      typeof maxProbeLookups === 'number' && Number.isFinite(maxProbeLookups)
        ? Math.round(maxProbeLookups)
        : 10;
    const lookupCap = Math.max(0, Math.min(MAX_PROBE_LOOKUPS_CAP, rawCap));
    const stopTarget = Math.max(
      1,
      Math.min(
        3,
        typeof stopAfterVerifiedCount === 'number' && Number.isFinite(stopAfterVerifiedCount)
          ? Math.round(stopAfterVerifiedCount)
          : 1,
      ),
    );
    const allowTorBoxHints = probeCachedTorBox !== false;
    const usingLibmpv = this.isUsingLibmpv();

    // If user navigated to a different episode/movie, cancel stale background probes immediately
    if (!extraRankHints?.skipBackgroundWarmup && this.activeDetailVideoId !== request.videoId) {
      this.activeDetailVideoId = request.videoId;
      this.abortBackgroundProbes();
    }
    const batchSignal = extraRankHints?.signal ?? this.probeAbort.signal;

    const countSlotSafeSkipped = (rankedList: RankedStream[]): number => {
      let skipped = 0;
      for (const item of rankedList) {
        if (!item.stream.url || !/^https?:\/\//i.test(item.stream.url)) continue;
        if (this.probedSubtitles.has(item.id)) continue;
        const policy = classifyStreamProbePolicy(item.stream);
        if (policy === 'skip-uncached') {
          skipped++;
        } else if (
          policy === 'torbox-hint-only' &&
          (!allowTorBoxHints || item.subHintTier === 'none')
        ) {
          skipped++;
        }
      }
      return skipped;
    };

    const verifiedHealthyIds = new Set<string>();
    let earlyStopped = false;
    let circuitBreakerTripped = false;

    const syncVerifiedFromRanked = (rankedList: RankedStream[]): void => {
      for (const item of rankedList) {
        if (item.isHealthy && item.hasVerifiedPreferredSub) {
          verifiedHealthyIds.add(item.id);
        }
      }
    };

    const buildSafeResponse = (
      currentRanked: RankedStream[],
      currentProbedCount: number,
      queriedAddons: number,
    ): StreamPickerResponse => {
      syncVerifiedFromRanked(currentRanked);
      const displayCap = Math.max(20, Math.min(Math.max(lookupCap, 20), 50));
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
        verifiedCount: verifiedHealthyIds.size,
        earlyStopped,
        circuitBreakerTripped,
        slotSafeSkippedCount: countSlotSafeSkipped(currentRanked),
        queriedAddons,
        fetchedAt: Date.now(),
      };
    };

    const rankAll = (streams: StremioStreamRaw[]): RankedStream[] => {
      this.hydrateKnownProbes(streams);
      return rankStreams(streams, {
        preferredSubLang,
        preferCachedDebrid,
        usingLibmpv,
        probedSubtitlesById: this.probedSubtitles,
        preferredBingeGroup: extraRankHints?.preferredBingeGroup,
        preferredAddonId: extraRankHints?.preferredAddonId,
      });
    };

    const countProbedInTop = (rankedList: RankedStream[]): number => {
      let count = 0;
      for (const item of rankedList) {
        if (this.probedSubtitles.has(item.id)) count++;
      }
      return count;
    };

    let currentRawStreams: StremioStreamRaw[] = [];
    let currentQueriedAddons = 0;
    let ranked: RankedStream[] = [];
    let lastPrewarmedUrl = '';

    const fireAndForgetPrewarm = (primary: RankedStream | undefined) => {
      if (extraRankHints?.skipBackgroundWarmup || !primary) return;
      if (!primary.stream.url || !/^https?:\/\//i.test(primary.stream.url)) return;
      if (primary.stream.url === lastPrewarmedUrl) return;

      const policy = classifyStreamProbePolicy(primary.stream);
      // Never passively prewarm TorBox or uncached Debrid resolver URLs on Details open
      // (doing so triggers TorBox createtorrent and fills active/queued slots just from browsing!)
      if (policy === 'torbox-hint-only' || policy === 'skip-uncached') return;
      if (policy === 'debrid-throttled' && (!primary.isCachedDebrid || primary.isUncachedDebrid)) {
        return;
      }

      lastPrewarmedUrl = primary.stream.url;
      if (this.localStreamProxy?.canProxyUrl(primary.stream.url)) {
        // Prefetch 3 x 512 KiB = 1.5 MiB head + 1 MiB tail so opening GOP + MKV Cues hit RAM in <1 ms!
        void this.localStreamProxy
          .prewarmUrl(primary.stream.url, { prefetchBlocks: 3 })
          .catch(() => {});
      } else if (this.urlResolver) {
        void this.urlResolver.resolveAndWarm(primary.stream.url).catch(() => {});
      }
    };

    // Hint-First sequential 1-by-1 probe queue shared between initial and late-arriving addons
    const probeQueue: ProbePlanTask[] = [];
    let cursor = 0;
    let drainingQueue = false;
    let newlyProbedTotal = 0;
    let lastEmitAt = 0;
    let progressiveMode = false;
    let torboxCircuitOpen = false;
    let debridCircuitOpen = false;

    const enqueueProbeCandidates = (rankedList: RankedStream[]) => {
      if (extraRankHints?.skipBackgroundWarmup) return;
      syncVerifiedFromRanked(rankedList);
      if (verifiedHealthyIds.size >= stopTarget) {
        earlyStopped = true;
        return;
      }
      if (lookupCap <= 0 && !request.probeTop) return;
      const effectiveCap = lookupCap > 0 ? lookupCap : request.probeTop ? 4 : 0;
      if (effectiveCap <= 0) return;

      mergeLateProbeCandidates(probeQueue, cursor, rankedList, {
        effectiveCap,
        stopAfterVerifiedCount: stopTarget,
        autoProbeTopStreams,
        probeTop: Boolean(request.probeTop),
        probeCachedTorBox: allowTorBoxHints,
        alreadyProbedIds: this.probedSubtitles,
      });
    };

    const maybeEmitLive = (force = false) => {
      if (!progressiveMode || !this.onStreamsUpdated || batchSignal.aborted) return;
      const now = Date.now();
      if (!force && now - lastEmitAt < PROGRESSIVE_EMIT_THROTTLE_MS) return;
      lastEmitAt = now;
      ranked = rankAll(currentRawStreams);
      fireAndForgetPrewarm(ranked[0]);
      this.onStreamsUpdated(
        buildSafeResponse(ranked, countProbedInTop(ranked), currentQueriedAddons),
      );
    };

    /**
     * Strictly 1-by-1 sequential Hint-First Early-Stop loop:
     * - Probes one candidate at a time in descending (hintTier, qualityScore) order.
     * - Immediately emits live UI updates the moment a verified match is found.
     * - Stops immediately once `stopTarget` (1..3) verified healthy preferred-language matches exist.
     * - Trips a per-provider circuit breaker on HTTP 403/429/5xx to avoid hammering TorBox/Debrid.
     */
    const drainProbeQueue = async (): Promise<void> => {
      if (drainingQueue || cursor >= probeQueue.length || batchSignal.aborted) return;
      drainingQueue = true;
      try {
        while (cursor < probeQueue.length && !batchSignal.aborted) {
          if (verifiedHealthyIds.size >= stopTarget) {
            earlyStopped = true;
            break;
          }

          const task = probeQueue[cursor++];
          const { item, allowTorrent, policy } = task;

          if (policy === 'torbox-hint-only' && torboxCircuitOpen) continue;
          if (policy === 'debrid-throttled' && debridCircuitOpen) continue;

          const { tracks, httpStatus } = await this.probeStreamSubtitles(
            item.stream,
            item.id,
            allowTorrent,
            batchSignal,
          );

          if (tracks === null && isCircuitBreakerHttpStatus(httpStatus)) {
            if (policy === 'torbox-hint-only') {
              torboxCircuitOpen = true;
              circuitBreakerTripped = true;
            } else if (policy === 'debrid-throttled') {
              debridCircuitOpen = true;
              circuitBreakerTripped = true;
            }
            continue;
          }

          if (tracks !== null) {
            newlyProbedTotal++;
            const isVerifiedMatch =
              Boolean(item.isHealthy) &&
              tracks.some((t) => matchesPreferredLanguage(t, preferredSubLang));
            if (isVerifiedMatch) {
              verifiedHealthyIds.add(item.id);
              if (verifiedHealthyIds.size >= stopTarget) {
                earlyStopped = true;
              }
              // Force-emit immediately so the user sees Verified #1 without delay
              maybeEmitLive(true);
              if (earlyStopped) break;
            } else {
              maybeEmitLive(false);
            }
          }
        }
      } finally {
        drainingQueue = false;
      }

      if (!batchSignal.aborted) {
        if (newlyProbedTotal > 0) {
          this.saveProbeCache();
          ranked = rankAll(currentRawStreams);
          fireAndForgetPrewarm(ranked[0]);
          maybeEmitLive(true);
        } else if (progressiveMode) {
          maybeEmitLive(true);
        }
      }
    };

    if (extraRankHints?.skipBackgroundWarmup || request.probeTop || !this.onStreamsUpdated) {
      const fetched = await this.fetchRawStreams(
        request.type,
        request.videoId,
        false,
        batchSignal,
      );
      currentRawStreams = fetched.streams;
      currentQueriedAddons = fetched.queriedAddons;
    } else {
      const fetched = await this.fetchRawStreamsProgressive(
        request.type,
        request.videoId,
        batchSignal,
        (moreStreams, queried) => {
          if (batchSignal.aborted || this.activeDetailVideoId !== request.videoId) return;
          currentRawStreams = moreStreams;
          currentQueriedAddons = queried;
          ranked = rankAll(currentRawStreams);
          enqueueProbeCandidates(ranked);
          this.onStreamsUpdated?.(
            buildSafeResponse(ranked, countProbedInTop(ranked), currentQueriedAddons),
          );
          if (progressiveMode && cursor < probeQueue.length) {
            void drainProbeQueue();
          }
        },
      );
      currentRawStreams = fetched.streams;
      currentQueriedAddons = fetched.queriedAddons;
    }

    if (currentRawStreams.length === 0) {
      return {
        videoId: request.videoId,
        preferredSubLang,
        streams: [],
        recommended: null,
        probedCount: 0,
        slotSafeSkippedCount: 0,
        queriedAddons: currentQueriedAddons,
        fetchedAt: Date.now(),
      };
    }

    // Pass 1: Instant metadata & content-cache-hit ranking
    ranked = rankAll(currentRawStreams);
    const initialProbedCount = countProbedInTop(ranked);

    enqueueProbeCandidates(ranked);

    // Fire-and-forget prewarm of Pass-1 #1 ONLY when slot-safe (never TorBox or uncached Debrid!)
    fireAndForgetPrewarm(ranked[0]);

    if (!extraRankHints?.skipBackgroundWarmup && !request.probeTop && this.onStreamsUpdated) {
      // Progressive mode: return Pass-1 instant ranking right away, then stream live
      // updates as slot-safe EBML/MP4 header probes complete!
      progressiveMode = true;
      const initialResponse = buildSafeResponse(ranked, initialProbedCount, currentQueriedAddons);
      if (probeQueue.length > 0) {
        void drainProbeQueue();
      }
      return initialResponse;
    }

    progressiveMode = false;
    await drainProbeQueue();
    ranked = rankAll(currentRawStreams);
    return buildSafeResponse(ranked, countProbedInTop(ranked), currentQueriedAddons);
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

      const bestDirect = ranked.find((r) => {
        if (r.isUncachedDebrid || !r.stream.url || !/^https?:\/\//i.test(r.stream.url)) {
          return false;
        }
        const policy = classifyStreamProbePolicy(r.stream);
        return policy !== 'torbox-hint-only' && policy !== 'skip-uncached';
      });
      if (bestDirect?.stream.url) {
        if (this.localStreamProxy?.canProxyUrl(bestDirect.stream.url)) {
          const warmed = await this.localStreamProxy.prewarmUrl(bestDirect.stream.url, {
            prefetchBlocks: 3,
          });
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
