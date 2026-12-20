import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https from 'node:https';
import { cachedIpv4Lookup, safeCachedIpv4Lookup } from './fastMediaProber';
import { validateOutboundHttpUrl } from './safeNet';

export const PROXY_BLOCK_SIZE = 512 * 1024; // 512 KiB aligned blocks for fast startup header & 48 MiB RAM LRU cache
export const PROXY_TAIL_PREFETCH_SMALL_BYTES = 256 * 1024; // 256 KiB tail for < 2 GiB MKVs (covers Cues + 64 KiB OpenSubtitles hash in ~1/4 time)
export const PROXY_TAIL_PREFETCH_MEDIUM_BYTES = 512 * 1024; // 512 KiB tail for 2-4 GiB files or MP4/MOV moov-at-end
export const PROXY_TAIL_PREFETCH_BYTES = 1024 * 1024; // 1 MiB tail for >= 4 GiB 4K/remux files
export const PROXY_SEQUENTIAL_WINDOW_BYTES = 8 * 1024 * 1024; // 8 MiB continuous upstream reads during playback (16x fewer HTTP requests -> prevents CDN 429s)
const BLOCK_SIZE = PROXY_BLOCK_SIZE;
const MAX_HASH_PROXY_RANGE_BYTES = 8 * 1024 * 1024; // Matches server.js subtitleSignature max read window (8 MiB)
const MAX_CACHE_BLOCKS = 96; // 96 x 512 KiB = 48 MiB bounded RAM cache for instant timeline scrubbing
const READAHEAD_BLOCKS = 2; // 2 x 512 KiB = 1 MiB lightweight parallel startup prefetch (avoids CDN rate-limit bursts)
const DIRECT_SEEK_MIN_OFFSET = 32 * 1024; // Avoid discarding >=32 KiB on short mid-block reads
const METADATA_TTL_MS = 20 * 60 * 1000; // 20 minutes (within TorBox's ~3h CDN link lifetime)
const MAX_REDIRECTS = 6;
const UPSTREAM_TIMEOUT_MS = 18_000;
const MAX_BLOCK_RETRIES = 2;
const MAX_RATE_LIMIT_RETRIES = 5;
const PRECONNECT_MIN_INTERVAL_MS = 12_000;
const PRECONNECT_MAX_DRAIN_BYTES = 64 * 1024;

export function computeTailPrefetchBytes(totalSize: number, urlOrContentType = ''): number {
  if (!Number.isFinite(totalSize) || totalSize <= 0) return PROXY_TAIL_PREFETCH_SMALL_BYTES;
  const isMp4 = /\.(?:mp4|m4v|mov)(?:$|[?#])|video\/(?:mp4|quicktime)/i.test(urlOrContentType);
  if (totalSize >= 4 * 1024 * 1024 * 1024) {
    return PROXY_TAIL_PREFETCH_BYTES;
  }
  if (isMp4 || totalSize >= 2 * 1024 * 1024 * 1024) {
    return PROXY_TAIL_PREFETCH_MEDIUM_BYTES;
  }
  return PROXY_TAIL_PREFETCH_SMALL_BYTES;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

function extractSafeMediaExt(rawUrl: string): string {
  try {
    const pathname = new URL(rawUrl).pathname;
    const m = /\.(mkv|mp4|webm|avi|mov|m4v)$/i.exec(pathname);
    return m ? `.${m[1].toLowerCase()}` : '.mkv';
  } catch {
    return '.mkv';
  }
}

export function parseRetryAfterMs(
  retryAfterHeader: string | string[] | undefined,
  consecutive429s: number,
  nowMs = Date.now(),
): number {
  const raw = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const sec = Number(trimmed);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.max(1000, Math.min(15_000, Math.round(sec * 1000)));
      }
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - nowMs;
      if (delta > 0) {
        return Math.max(1000, Math.min(15_000, Math.round(delta)));
      }
    }
  }
  const exp = Math.min(4, Math.max(0, consecutive429s));
  return Math.min(12_000, 1200 * 2 ** exp);
}

export function shouldPreemptStaleBlock(
  inFlightBlockIdx: number,
  targetBlockIdx: number,
  readaheadWindow = READAHEAD_BLOCKS,
): boolean {
  if (inFlightBlockIdx === 0) return false; // Always preserve Block 0 header
  return (
    inFlightBlockIdx < targetBlockIdx - 1 ||
    inFlightBlockIdx > targetBlockIdx + readaheadWindow
  );
}

export function computeDirectSeekBurstEnd(
  cursor: number,
  requestEnd: number,
  totalSize: number,
  blockSize = BLOCK_SIZE,
): number | null {
  const blockIdx = Math.floor(cursor / blockSize);
  const blockOffset = cursor - blockIdx * blockSize;
  if (blockOffset < DIRECT_SEEK_MIN_OFFSET) return null;
  const blockEnd = Math.min((blockIdx + 1) * blockSize - 1, totalSize - 1);
  return Math.min(requestEnd, blockEnd);
}

function canPreserveKeepAlive(res: IncomingMessage, expectedLen: number): boolean {
  const status = res.statusCode ?? 0;
  const cl = Number(res.headers['content-length'] ?? '0');
  return status === 206 && Number.isFinite(cl) && cl > 0 && cl === expectedLen;
}

interface StreamMetadata {
  rawUrl: string;
  finalUrl: string;
  totalSize: number | null;
  acceptRanges: boolean;
  contentType: string;
  isPlaylist: boolean;
  resolvedAt: number;
}

interface InFlightBlock {
  chunks: Buffer[];
  bytesReceived: number;
  done: boolean;
  failed: boolean;
  activeReaders: number;
  waiters: Set<() => void>;
  promise: Promise<Buffer | null>;
  abortController: AbortController;
}

interface ActiveStreamState {
  id: string;
  rawUrl: string;
  meta: StreamMetadata | null;
  metaPromise: Promise<StreamMetadata | null> | null;
  blocks: Map<number, Buffer>; // blockIndex -> completed Buffer
  inFlightBlocks: Map<number, InFlightBlock>;
  tailStart: number;
  tailTargetBytes: number;
  tailBuffer: Buffer | null;
  tailPromise: Promise<Buffer | null> | null;
  hasStartOffset: boolean;
  lastServedBlock: number;
  rateLimitedUntil: number;
  consecutive429s: number;
  sequentialWindowsLogged: number;
  abortController: AbortController;
}

export interface ProxyTimingEvent {
  type: 'meta' | 'phase';
  streamId: string;
  isActive: boolean;
  prewarmHit?: boolean;
  cdnHost?: string;
  fileSizeBytes?: number;
  phaseName?: string;
  durationMs?: number;
  detail?: string;
}

interface UpstreamOpenTiming {
  redirectHops: number;
  redirectMs: number;
  ttfbMs: number;
  totalMs: number;
  sourceHost: string;
  cdnHost: string;
}

function safeHostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown';
  }
}

export interface PrewarmOptions {
  signal?: AbortSignal;
  allowDuringPlayback?: boolean;
  prefetchBlocks?: number;
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function looksLikePlaylistUrl(url: string): boolean {
  return /\.(?:m3u8|m3u|mpd)(?:$|[?#])/i.test(url) || /\/hlsv2\//i.test(url);
}

function parseContentRangeTotal(contentRange: string | undefined): number | null {
  if (!contentRange) return null;
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
  if (!m) return null;
  const total = Number(m[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function parseRangeHeader(
  rangeHeader: string | undefined,
  totalSize: number,
): { start: number; end: number; isRange: boolean } | null {
  if (!rangeHeader) {
    return { start: 0, end: totalSize - 1, isRange: false };
  }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;

  let start: number;
  let end: number;
  if (m[1] === '' && m[2] !== '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(m[1]);
    end = m[2] !== '' ? Number(m[2]) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize) {
      return null;
    }
    end = Math.min(end, totalSize - 1);
    if (end < start) return null;
  }

  return { start, end, isRange: true };
}

function notifyWaiters(inFlight: InFlightBlock): void {
  if (inFlight.waiters.size === 0) return;
  const fns = Array.from(inFlight.waiters);
  inFlight.waiters.clear();
  for (const fn of fns) fn();
}

function sliceInFlight(inFlight: InFlightBlock, startOffset: number, maxLen: number): Buffer {
  const available = Math.min(inFlight.bytesReceived - startOffset, maxLen);
  if (available <= 0) return Buffer.alloc(0);

  const out = Buffer.allocUnsafe(available);
  let written = 0;
  let pos = 0;
  for (const chunk of inFlight.chunks) {
    const chunkEnd = pos + chunk.byteLength;
    if (chunkEnd > startOffset) {
      const srcStart = Math.max(0, startOffset - pos);
      const toCopy = Math.min(chunk.byteLength - srcStart, available - written);
      chunk.copy(out, written, srcStart, srcStart + toCopy);
      written += toCopy;
      if (written >= available) break;
    }
    pos = chunkEnd;
  }
  return written === available ? out : out.subarray(0, written);
}

/**
 * Local IPv4-forced, keep-alive Fast Stream Proxy bound strictly to 127.0.0.1.
 *
 * Solves 4 real-world bottlenecks for libmpv on Debrid/TorBox streams:
 * 1. Single-shot 302 redirect resolution: addon/TorBox `requestdl` runs ONCE instead of on every MKV seek.
 * 2. Zero-wait live streaming of in-flight blocks (including Block 0): first bytes reach libmpv immediately.
 * 3. Parallel Head + Tail (512 KiB) prefetch: MKV Cues seek & rewind hit RAM in <1 ms.
 * 4. IPv4 keep-alive + 6-connection striped 1 MiB read-ahead: bypasses broken ISP IPv6 and speeds up anime font/cluster loading.
 */
export class LocalStreamProxy {
  private readonly sessionToken = randomBytes(24).toString('hex');
  private readonly hashToken = randomBytes(24).toString('hex');
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  private server: Server | null = null;
  private port = 0;
  private nextStreamNum = 1;
  private readonly urlToId = new Map<string, string>();
  private readonly streams = new Map<string, ActiveStreamState>();
  private readonly seededFinalUrls = new Map<string, { finalUrl: string; seededAt: number }>();
  private readonly lastPreconnectedAt = new Map<string, number>();
  private readonly knownCdnOrigins = new Set<string>();
  private activeStreamId: string | null = null;

  constructor(
    private readonly options?: {
      allowLocalhostForTest?: boolean;
      onDiagnosticLog?: (
        level: 'error' | 'warn' | 'info' | 'debug',
        message: string,
        details?: string,
      ) => void;
      onLoadTiming?: (event: ProxyTimingEvent) => void;
      onCdnOriginDiscovered?: (origin: string) => void;
    },
  ) {
    const lookupFn = options?.allowLocalhostForTest ? cachedIpv4Lookup : safeCachedIpv4Lookup;
    this.httpAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 20_000,
      maxSockets: 32,
      maxFreeSockets: 16,
      lookup: lookupFn,
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: 20_000,
      maxSockets: 32,
      maxFreeSockets: 16,
      lookup: lookupFn,
    });
  }

  private diag(level: 'error' | 'warn' | 'info' | 'debug', message: string, details?: string): void {
    this.options?.onDiagnosticLog?.(level, message, details);
  }

  private parseAllowedUpstreamUrl(rawUrl: string): URL | null {
    if (this.options?.allowLocalhostForTest) {
      try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
      } catch {
        return null;
      }
    }
    return validateOutboundHttpUrl(rawUrl);
  }

  async start(): Promise<number> {
    if (this.server && this.port > 0) return this.port;

    const srv = http.createServer((req, res) => {
      req.on('error', () => {
        // Client disconnected abruptly (common on libmpv seeks)
      });
      res.on('error', () => {
        // Response socket closed abruptly
      });
      req.socket?.setNoDelay(true);
      void this.handleRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.diag('error', `handleRequest threw: ${msg}`);
        if (!res.headersSent && !res.destroyed) {
          try {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end('Proxy error');
          } catch {
            // Ignore write errors on closed socket
          }
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });
    srv.keepAliveTimeout = 60_000;
    srv.headersTimeout = 65_000;
    srv.on('clientError', (_err, socket) => {
      try {
        if (socket.writable && !socket.destroyed) {
          socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        } else {
          socket.destroy();
        }
      } catch {
        // Ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    srv.on('error', (err) => {
      this.diag('error', `LocalStreamProxy server error: ${err.message}`);
    });

    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind LocalStreamProxy to 127.0.0.1');
    }

    this.server = srv;
    this.port = addr.port;
    this.diag('info', `LocalStreamProxy listening on 127.0.0.1:${this.port}`);
    return this.port;
  }

  getPort(): number {
    return this.port;
  }

  getCachedFinalUrl(rawUrl: string): string | null {
    const id = this.urlToId.get(rawUrl);
    if (id) {
      const state = this.streams.get(id);
      if (state?.meta && Date.now() - state.meta.resolvedAt < METADATA_TTL_MS) {
        return state.meta.finalUrl;
      }
    }
    const seeded = this.seededFinalUrls.get(rawUrl);
    if (seeded) {
      if (Date.now() - seeded.seededAt < METADATA_TTL_MS) {
        return seeded.finalUrl;
      }
      this.seededFinalUrls.delete(rawUrl);
    }
    return null;
  }

  /**
   * Seeds an already-resolved final CDN URL (e.g. discovered during FastMediaProber)
   * so clicking Play skips the Debrid/TorBox 302 redirect round-trip.
   */
  seedResolvedUrl(rawUrl: string, finalUrl: string): void {
    if (!rawUrl || !finalUrl || !isHttpUrl(rawUrl) || !isHttpUrl(finalUrl)) return;
    if (rawUrl === finalUrl) return;
    this.seededFinalUrls.delete(rawUrl);
    this.seededFinalUrls.set(rawUrl, { finalUrl, seededAt: Date.now() });
    while (this.seededFinalUrls.size > 64) {
      const oldest = this.seededFinalUrls.keys().next().value;
      if (oldest !== undefined) this.seededFinalUrls.delete(oldest);
      else break;
    }
  }

  /**
   * Returns any already-fetched opening header bytes (Block 0) from RAM so
   * StreamPickerService can parse embedded subtitles in 0 ms with zero HTTP traffic.
   */
  getHeadBuffer(rawUrl: string): Buffer | null {
    const id = this.urlToId.get(rawUrl);
    if (!id) return null;
    const state = this.streams.get(id);
    if (!state) return null;
    const block0 = state.blocks.get(0);
    if (block0 && block0.byteLength >= 1024) return block0;
    const inf0 = state.inFlightBlocks.get(0);
    if (inf0 && inf0.bytesReceived >= 8192) {
      return sliceInFlight(inf0, 0, Math.min(inf0.bytesReceived, 256 * 1024));
    }
    return null;
  }

  isStreamPrewarmed(rawUrl: string): boolean {
    const id = this.urlToId.get(rawUrl);
    if (!id) return false;
    const state = this.streams.get(id);
    if (!state?.meta) return false;
    return Date.now() - state.meta.resolvedAt < METADATA_TTL_MS;
  }

  canProxyUrl(rawUrl: string): boolean {
    if (!this.server || this.port <= 0 || !isHttpUrl(rawUrl) || looksLikePlaylistUrl(rawUrl)) {
      return false;
    }
    if (this.options?.allowLocalhostForTest) {
      return this.parseAllowedUpstreamUrl(rawUrl) !== null;
    }
    return !isLocalhostUrl(rawUrl) && this.parseAllowedUpstreamUrl(rawUrl) !== null;
  }

  registerStream(
    rawUrl: string,
    markAsActive = true,
    opts?: { hasStartOffset?: boolean },
  ): string {
    if (!this.canProxyUrl(rawUrl)) return rawUrl;

    let id = this.urlToId.get(rawUrl);
    let state = id ? this.streams.get(id) : undefined;

    if (!state || !id) {
      id = `s${this.nextStreamNum++}`;
      state = {
        id,
        rawUrl,
        meta: null,
        metaPromise: null,
        blocks: new Map(),
        inFlightBlocks: new Map(),
        tailStart: -1,
        tailTargetBytes: PROXY_TAIL_PREFETCH_SMALL_BYTES,
        tailBuffer: null,
        tailPromise: null,
        hasStartOffset: Boolean(opts?.hasStartOffset),
        lastServedBlock: -1,
        rateLimitedUntil: 0,
        consecutive429s: 0,
        sequentialWindowsLogged: 0,
        abortController: new AbortController(),
      };
      this.urlToId.set(rawUrl, id);
      this.streams.set(id, state);
      this.evictOldStreams(id);
    } else if (state.abortController.signal.aborted) {
      state.abortController = new AbortController();
      state.inFlightBlocks.clear();
      state.tailPromise = null;
      state.metaPromise = null;
      state.lastServedBlock = -1;
    }

    if (markAsActive) {
      state.hasStartOffset = Boolean(opts?.hasStartOffset);
      if (this.activeStreamId && this.activeStreamId !== id) {
        this.abortStreamById(this.activeStreamId);
      }
      this.activeStreamId = id;
      const warmHit = Boolean(state.meta && Date.now() - state.meta.resolvedAt < METADATA_TTL_MS);
      this.diag(
        'info',
        `registerStream ${id} (active, ${warmHit ? 'prewarm=HIT' : 'prewarm=cold'}${state.hasStartOffset ? ', resume=true' : ''})`,
        rawUrl,
      );
      if (warmHit && state.meta) {
        this.options?.onLoadTiming?.({
          type: 'meta',
          streamId: id,
          isActive: true,
          prewarmHit: true,
          cdnHost: safeHostOf(state.meta.finalUrl),
          fileSizeBytes: state.meta.totalSize ?? undefined,
        });
        this.options?.onLoadTiming?.({
          type: 'phase',
          streamId: id,
          isActive: true,
          phaseName: 'proxy-prewarm-cache',
          durationMs: 0,
          detail: `cached blocks=${state.blocks.size} tail=${state.tailBuffer ? 'ready' : 'pending'} cdn=${safeHostOf(state.meta.finalUrl)}`,
        });
      }
      // If starting from 0:00 on an already-prewarmed stream, kick off lightweight read-ahead immediately.
      // When resuming mid-episode (start=+...s), skip Blocks 1..2 so we don't waste sockets on skipped intro data.
      if (state.meta?.acceptRanges && !state.hasStartOffset) {
        this.triggerReadahead(state, state.meta, 0);
      }
    }

    void this.ensureMetadata(state);

    return `http://127.0.0.1:${this.port}/s/${this.sessionToken}/${id}`;
  }

  /**
   * Registers (or reuses) a stream under a separate read-only hash token (`/h/<hashToken>/<id>/media.<ext>`)
   * so Stremio's local server `/opensubHash` and `/subtitleSignature` reuse our single Debrid 302 resolve
   * and RAM-cached Head + Tail without ever exposing the full playback session token or spawning duplicate
   * TorBox API / CDN connections during video startup.
   */
  registerHashProxyUrl(rawUrl: string): string | null {
    if (!this.canProxyUrl(rawUrl)) return null;
    this.registerStream(rawUrl, false);
    const id = this.urlToId.get(rawUrl);
    if (!id) return null;
    const ext = extractSafeMediaExt(rawUrl);
    return `http://127.0.0.1:${this.port}/h/${this.hashToken}/${id}/media${ext}`;
  }

  /**
   * Opens lightweight GET keep-alive sockets into the proxy's IPv4 HTTP(S) agent pool for
   * known addon and CDN origins (e.g. `https://torrentio.strem.fun/manifest.json` and
   * `https://nexus.erth.tb-cdn.earth/`). Costs zero Debrid API calls and zero TorBox slots,
   * while shaving ~500-1300 ms of cold TCP+TLS 1.3 handshake off the first playback load.
   */
  preconnectOrigins(targets: ReadonlyArray<{ url: string; count?: number }>): void {
    const now = Date.now();
    for (const target of targets) {
      const parsed = this.parseAllowedUpstreamUrl(target.url);
      if (!parsed) continue;
      const origin = parsed.origin;
      const desiredCount = Math.max(1, Math.min(3, target.count ?? 1));
      const isHttps = parsed.protocol === 'https:';
      const agent = isHttps ? this.httpsAgent : this.httpAgent;

      // Count already-warm idle sockets in the agent pool for this host:port
      const portStr = parsed.port || (isHttps ? '443' : '80');
      const hostPrefix = `${parsed.hostname}:${portStr}:`;
      let freeCount = 0;
      for (const [key, list] of Object.entries(agent.freeSockets)) {
        if (key.startsWith(hostPrefix) && Array.isArray(list)) {
          freeCount += list.length;
        }
      }
      if (freeCount >= desiredCount) continue;

      const lastAt = this.lastPreconnectedAt.get(origin) ?? 0;
      if (now - lastAt < PRECONNECT_MIN_INTERVAL_MS) continue;
      this.lastPreconnectedAt.set(origin, now);

      const needed = desiredCount - freeCount;
      const mod = isHttps ? https : http;
      const path = parsed.pathname + parsed.search;

      for (let i = 0; i < needed; i++) {
        try {
          const startedAt = Date.now();
          const req = mod.request(
            {
              protocol: parsed.protocol,
              hostname: parsed.hostname,
              port: parsed.port || undefined,
              path: path || '/',
              method: 'GET',
              agent,
              timeout: 4500,
              headers: {
                'User-Agent': 'mpv/0.41.0',
                Accept: '*/*',
                Connection: 'keep-alive',
              },
            },
            (res) => {
              let drained = 0;
              res.on('data', (chunk: Buffer) => {
                drained += chunk.byteLength;
                if (drained > PRECONNECT_MAX_DRAIN_BYTES) {
                  res.destroy();
                }
              });
              res.on('end', () => {
                if (i === 0) {
                  this.diag(
                    'debug',
                    `TLS preconnect warm: ${parsed.host}${path} (HTTP ${res.statusCode ?? 0}, ${Date.now() - startedAt}ms)`,
                  );
                }
              });
              res.on('error', () => {
                // Non-fatal preconnect error
              });
            },
          );
          req.setNoDelay(true);
          req.on('timeout', () => req.destroy());
          req.on('error', () => {
            // Non-fatal preconnect error
          });
          req.end();
        } catch {
          // Non-fatal preconnect error
        }
      }
    }
  }

  getKnownCdnOrigins(): string[] {
    return Array.from(this.knownCdnOrigins);
  }

  /**
   * Pre-resolves a remote URL (Continue Watching, Details #1, or Next Episode) and prefetches
   * its opening block(s) + trailing 512 KiB MKV Cues into RAM before the user clicks Play.
   */
  async prewarmUrl(
    rawUrl: string,
    opts?: AbortSignal | PrewarmOptions,
  ): Promise<{ ok: boolean; finalUrl?: string; bytesWarmed: number }> {
    if (!this.canProxyUrl(rawUrl)) return { ok: false, bytesWarmed: 0 };

    const normalized: PrewarmOptions =
      opts && typeof (opts as AbortSignal).aborted === 'boolean'
        ? { signal: opts as AbortSignal }
        : ((opts as PrewarmOptions | undefined) ?? {});

    if (normalized.signal?.aborted) {
      return { ok: false, bytesWarmed: 0 };
    }

    // Avoid competing with active playback unless explicitly allowed (e.g. Next Episode during outro)
    if (this.activeStreamId && !normalized.allowDuringPlayback) {
      const existingId = this.urlToId.get(rawUrl);
      if (existingId !== this.activeStreamId) {
        return { ok: false, bytesWarmed: 0 };
      }
    }

    this.registerStream(rawUrl, false);
    const id = this.urlToId.get(rawUrl);
    const state = id ? this.streams.get(id) : undefined;
    if (!state) return { ok: false, bytesWarmed: 0 };

    const onExternalAbort = () => {
      if (this.activeStreamId !== state.id) {
        state.abortController.abort();
      }
    };
    normalized.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const meta = await this.ensureMetadata(state);
      if (!meta) return { ok: false, bytesWarmed: 0 };

      // Kick off extra opening blocks & tail prefetch in parallel with Block 0 finishing!
      const waitTasks: Array<Promise<Buffer | null>> = [];
      const inFlight0 = state.inFlightBlocks.get(0);
      if (inFlight0) waitTasks.push(inFlight0.promise);

      const extraBlocks = Math.max(0, Math.min(4, (normalized.prefetchBlocks ?? 1) - 1));
      if (extraBlocks > 0 && meta.acceptRanges && meta.totalSize) {
        for (let b = 1; b <= extraBlocks; b++) {
          if (b * BLOCK_SIZE < meta.totalSize) {
            const inf = this.startBlockFetch(state, meta, b);
            if (inf) waitTasks.push(inf.promise);
          }
        }
      }

      const tailTargetBytes = meta.totalSize
        ? computeTailPrefetchBytes(meta.totalSize, `${meta.finalUrl} ${meta.contentType}`)
        : PROXY_TAIL_PREFETCH_SMALL_BYTES;
      if (meta.acceptRanges && meta.totalSize && meta.totalSize > tailTargetBytes) {
        waitTasks.push(this.ensureTail(state, meta));
      }

      await Promise.all(waitTasks);

      let bytesWarmed = state.blocks.get(0)?.byteLength ?? 0;
      for (let b = 1; b <= extraBlocks; b++) {
        bytesWarmed += state.blocks.get(b)?.byteLength ?? 0;
      }
      bytesWarmed += state.tailBuffer?.byteLength ?? 0;

      return { ok: true, finalUrl: meta.finalUrl, bytesWarmed };
    } finally {
      normalized.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  abortActiveStream(): void {
    if (this.activeStreamId) {
      this.abortStreamById(this.activeStreamId);
      this.activeStreamId = null;
    }
  }

  abortBackgroundPrewarms(exceptRawUrl?: string): void {
    const keepId = exceptRawUrl ? this.urlToId.get(exceptRawUrl) : undefined;
    for (const [id] of this.streams) {
      if (id !== this.activeStreamId && id !== keepId) {
        this.abortStreamById(id);
      }
    }
  }

  dispose(): void {
    for (const [id] of this.streams) {
      this.abortStreamById(id);
    }
    this.streams.clear();
    this.urlToId.clear();
    this.activeStreamId = null;
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // Ignore close errors
      }
      this.server = null;
      this.port = 0;
    }
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  private abortStreamById(id: string): void {
    const state = this.streams.get(id);
    if (!state) return;
    state.abortController.abort();
    for (const inf of state.inFlightBlocks.values()) {
      inf.abortController.abort();
      inf.failed = true;
      inf.done = true;
      notifyWaiters(inf);
    }
    state.inFlightBlocks.clear();
    state.tailPromise = null;
    state.metaPromise = null;
    state.lastServedBlock = -1;
  }

  /**
   * Immediately cancels stale in-flight read-ahead blocks from an old timeline position
   * when the user scrubs, freeing upstream sockets and Debrid bandwidth for the seek target.
   */
  private preemptStaleBlocks(state: ActiveStreamState, targetBlockIdx: number): void {
    for (const [idx, inf] of Array.from(state.inFlightBlocks.entries())) {
      if (inf.activeReaders > 0) continue;
      if (shouldPreemptStaleBlock(idx, targetBlockIdx, READAHEAD_BLOCKS)) {
        state.inFlightBlocks.delete(idx);
        inf.abortController.abort();
        if (!inf.done) {
          inf.failed = true;
          inf.done = true;
          notifyWaiters(inf);
        }
      }
    }
  }

  private evictOldStreams(keepId: string): void {
    const maxStreams = 4;
    if (this.streams.size <= maxStreams) return;
    for (const [id, st] of this.streams) {
      if (this.streams.size <= maxStreams) break;
      if (id === keepId || id === this.activeStreamId) continue;
      st.abortController.abort();
      st.blocks.clear();
      st.tailBuffer = null;
      this.streams.delete(id);
      this.urlToId.delete(st.rawUrl);
    }
  }

  private openUpstreamRange(
    startUrl: string,
    rangeHeader: string | undefined,
    signal: AbortSignal,
  ): Promise<{ res: IncomingMessage; finalUrl: string; timing: UpstreamOpenTiming }> {
    return new Promise((resolve, reject) => {
      let currentUrl = startUrl;
      let redirects = 0;
      let redirectMs = 0;
      const startedAt = Date.now();
      const sourceHost = safeHostOf(startUrl);
      let activeReq: http.ClientRequest | null = null;

      const onAbort = () => {
        activeReq?.destroy();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };

      const attempt = () => {
        const hopStartAt = Date.now();
        const parsed = this.parseAllowedUpstreamUrl(currentUrl);
        if (!parsed) {
          cleanup();
          reject(new Error(`Blocked or invalid upstream URL: ${currentUrl}`));
          return;
        }

        const isHttps = parsed.protocol === 'https:';
        const mod = isHttps ? https : http;
        const headers: Record<string, string> = {
          'User-Agent': 'mpv/0.41.0',
          Accept: '*/*',
        };
        if (rangeHeader) {
          headers.Range = rangeHeader;
        }

        let req: http.ClientRequest;
        try {
          req = mod.request(
            {
              protocol: parsed.protocol,
              hostname: parsed.hostname,
              port: parsed.port || undefined,
              path: parsed.pathname + parsed.search,
              method: 'GET',
              agent: isHttps ? this.httpsAgent : this.httpAgent,
              headers,
              timeout: UPSTREAM_TIMEOUT_MS,
            },
            (res) => {
              const hopMs = Math.max(0, Date.now() - hopStartAt);
              const status = res.statusCode ?? 0;
              const loc = res.headers.location;
              if (
                (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
                loc &&
                redirects < MAX_REDIRECTS
              ) {
                res.resume();
                let nextUrl: string;
                try {
                  nextUrl = new URL(loc, currentUrl).toString();
                } catch {
                  cleanup();
                  reject(new Error('Invalid redirect Location header'));
                  return;
                }
                if (!this.parseAllowedUpstreamUrl(nextUrl)) {
                  cleanup();
                  reject(new Error('Blocked redirect destination'));
                  return;
                }
                redirectMs += hopMs;
                redirects++;
                currentUrl = nextUrl;
                attempt();
                return;
              }
              cleanup();
              const totalMs = Math.max(0, Date.now() - startedAt);
              resolve({
                res,
                finalUrl: currentUrl,
                timing: {
                  redirectHops: redirects,
                  redirectMs,
                  ttfbMs: hopMs,
                  totalMs,
                  sourceHost,
                  cdnHost: safeHostOf(currentUrl),
                },
              });
            },
          );
        } catch (err) {
          cleanup();
          reject(err);
          return;
        }

        activeReq = req;
        req.setNoDelay(true);
        req.on('timeout', () => {
          req.destroy(new Error('Upstream request timed out'));
        });
        req.on('error', (err) => {
          cleanup();
          reject(err);
        });
        req.end();
      };

      attempt();
    });
  }

  private async readStreamToBuffer(res: IncomingMessage, maxBytes?: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    const preserveKeepAlive = maxBytes !== undefined && canPreserveKeepAlive(res, maxBytes);
    return await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const doneOk = (buf: Buffer) => {
        if (settled) return;
        settled = true;
        resolve(buf);
      };
      const doneErr = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        chunks.push(chunk);
        total += chunk.byteLength;
        if (!preserveKeepAlive && maxBytes !== undefined && total >= maxBytes) {
          res.destroy();
          doneOk(Buffer.concat(chunks, total).subarray(0, maxBytes));
        }
      });
      res.on('end', () => {
        const full = Buffer.concat(chunks, total);
        doneOk(maxBytes !== undefined && full.byteLength > maxBytes ? full.subarray(0, maxBytes) : full);
      });
      res.on('aborted', () => {
        if (maxBytes !== undefined && total >= maxBytes) {
          doneOk(Buffer.concat(chunks, total).subarray(0, maxBytes));
        } else {
          doneErr(new Error('Upstream stream aborted prematurely'));
        }
      });
      res.on('close', () => {
        if (settled) return;
        if (maxBytes !== undefined && total >= maxBytes) {
          doneOk(Buffer.concat(chunks, total).subarray(0, maxBytes));
        } else if (res.complete) {
          const full = Buffer.concat(chunks, total);
          doneOk(maxBytes !== undefined && full.byteLength > maxBytes ? full.subarray(0, maxBytes) : full);
        } else {
          doneErr(new Error('Upstream stream closed prematurely'));
        }
      });
      res.on('error', (err) => {
        if (maxBytes !== undefined && total >= maxBytes) {
          doneOk(Buffer.concat(chunks, total).subarray(0, maxBytes));
        } else {
          doneErr(err);
        }
      });
    });
  }

  /**
   * Attaches a live IncomingMessage to an InFlightBlock so handleRequest can stream chunks
   * to libmpv immediately as they arrive (zero store-and-forward wait!) while filling the RAM cache.
   */
  private attachLiveBlock(
    state: ActiveStreamState,
    blockIdx: number,
    res: IncomingMessage,
    expectedLen: number,
  ): InFlightBlock {
    let resolvePromise!: (buf: Buffer | null) => void;
    const promise = new Promise<Buffer | null>((resolve) => {
      resolvePromise = resolve;
    });

    const blockAbort = new AbortController();
    const inFlight: InFlightBlock = {
      chunks: [],
      bytesReceived: 0,
      done: false,
      failed: false,
      activeReaders: 0,
      waiters: new Set(),
      promise,
      abortController: blockAbort,
    };
    state.inFlightBlocks.set(blockIdx, inFlight);

    const signal = state.abortController.signal;
    const preserveKeepAlive = canPreserveKeepAlive(res, expectedLen);
    const onAbort = () => {
      if (!res.destroyed) res.destroy();
      finishFail();
    };
    const cleanupAbort = () => {
      signal.removeEventListener('abort', onAbort);
      blockAbort.signal.removeEventListener('abort', onAbort);
    };

    const attachedAt = Date.now();
    const finishSuccess = () => {
      if (inFlight.done) return;
      cleanupAbort();
      const full = Buffer.concat(inFlight.chunks, inFlight.bytesReceived);
      const trimmed = full.byteLength > expectedLen ? full.subarray(0, expectedLen) : full;
      this.storeBlock(state, blockIdx, trimmed);
      inFlight.done = true;
      state.inFlightBlocks.delete(blockIdx);
      notifyWaiters(inFlight);
      if (blockIdx === 0) {
        const block0Ms = Math.max(0, Date.now() - attachedAt);
        const mbps =
          block0Ms > 0 ? ((trimmed.byteLength * 8) / (block0Ms * 1000)).toFixed(1) : 'instant';
        this.diag(
          'info',
          `Block 0 (${Math.round(trimmed.byteLength / 1024)} KiB) loaded in ${block0Ms}ms (${mbps} Mbps)`,
        );
        this.options?.onLoadTiming?.({
          type: 'phase',
          streamId: state.id,
          isActive: this.activeStreamId === state.id,
          phaseName: 'proxy-block0-download',
          durationMs: block0Ms,
          detail: `${Math.round(trimmed.byteLength / 1024)} KiB (${mbps} Mbps)`,
        });
      }
      resolvePromise(trimmed);
    };

    const finishFail = () => {
      if (inFlight.done) return;
      cleanupAbort();
      inFlight.failed = true;
      inFlight.done = true;
      state.inFlightBlocks.delete(blockIdx);
      notifyWaiters(inFlight);
      resolvePromise(null);
    };

    if (signal.aborted || blockAbort.signal.aborted) {
      onAbort();
      return inFlight;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    blockAbort.signal.addEventListener('abort', onAbort, { once: true });

    res.on('data', (chunk: Buffer) => {
      if (inFlight.done) return;
      const needed = expectedLen - inFlight.bytesReceived;
      const slice = chunk.byteLength > needed ? chunk.subarray(0, needed) : chunk;
      inFlight.chunks.push(slice);
      inFlight.bytesReceived += slice.byteLength;
      notifyWaiters(inFlight);

      if (inFlight.bytesReceived >= expectedLen) {
        // CRITICAL: Never destroy `res` on an exact 206 range response so the warm TCP+TLS
        // socket returns cleanly to the keep-alive agent pool for 0 ms handshakes on seeks!
        if (!preserveKeepAlive) {
          res.destroy();
          finishSuccess();
        }
      }
    });

    res.on('end', () => {
      if (!inFlight.done) {
        if (inFlight.bytesReceived >= expectedLen) {
          finishSuccess();
        } else {
          finishFail();
        }
      }
    });

    res.on('error', () => {
      if (!inFlight.done) {
        if (inFlight.bytesReceived >= expectedLen) {
          finishSuccess();
        } else {
          finishFail();
        }
      }
    });

    const onPrematureClose = () => {
      if (!inFlight.done) {
        if (inFlight.bytesReceived >= expectedLen) {
          finishSuccess();
        } else {
          finishFail();
        }
      }
    };
    res.on('aborted', onPrematureClose);
    res.on('close', onPrematureClose);

    return inFlight;
  }

  private async ensureMetadata(state: ActiveStreamState): Promise<StreamMetadata | null> {
    if (state.meta && Date.now() - state.meta.resolvedAt < METADATA_TTL_MS) {
      return state.meta;
    }
    if (state.metaPromise) return state.metaPromise;

    const signal = state.abortController.signal;
    const metaStartAt = Date.now();
    const task = (async (): Promise<StreamMetadata | null> => {
      try {
        const seeded = this.getCachedFinalUrl(state.rawUrl);
        let usedSeeded = false;
        let opened: { res: IncomingMessage; finalUrl: string; timing: UpstreamOpenTiming };
        if (seeded && seeded !== state.rawUrl) {
          try {
            opened = await this.openUpstreamRange(seeded, `bytes=0-${BLOCK_SIZE - 1}`, signal);
            if ((opened.res.statusCode ?? 0) < 200 || (opened.res.statusCode ?? 0) >= 300) {
              opened.res.resume();
              this.seededFinalUrls.delete(state.rawUrl);
              opened = await this.openUpstreamRange(state.rawUrl, `bytes=0-${BLOCK_SIZE - 1}`, signal);
            } else {
              usedSeeded = true;
            }
          } catch (seededErr) {
            if (signal.aborted) throw seededErr;
            this.seededFinalUrls.delete(state.rawUrl);
            opened = await this.openUpstreamRange(state.rawUrl, `bytes=0-${BLOCK_SIZE - 1}`, signal);
          }
        } else {
          opened = await this.openUpstreamRange(state.rawUrl, `bytes=0-${BLOCK_SIZE - 1}`, signal);
        }
        const { res, finalUrl, timing } = opened;
        const metaElapsedMs = Math.max(0, Date.now() - metaStartAt);
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          this.diag(
            'warn',
            `ensureMetadata ${state.id} failed HTTP ${status} in ${metaElapsedMs}ms`,
            `raw=${state.rawUrl} final=${finalUrl}`,
          );
          return null;
        }

        const contentType = String(res.headers['content-type'] ?? 'application/octet-stream');
        const isPlaylist =
          looksLikePlaylistUrl(finalUrl) || /mpegurl|m3u8|dash\+xml/i.test(contentType);
        const contentRangeTotal = parseContentRangeTotal(res.headers['content-range']);
        const contentLength = res.headers['content-length']
          ? Number(res.headers['content-length'])
          : null;
        const totalSize =
          contentRangeTotal ??
          (contentLength !== null && Number.isFinite(contentLength) && contentLength > 0
            ? contentLength
            : null);
        const expectedInitialLen = totalSize !== null ? Math.min(BLOCK_SIZE, totalSize) : null;
        const rangeChunkFull =
          expectedInitialLen !== null &&
          (contentLength === null ||
            !Number.isFinite(contentLength) ||
            contentLength >= expectedInitialLen);
        const acceptRanges =
          !isPlaylist &&
          totalSize !== null &&
          status === 206 &&
          rangeChunkFull;

        const meta: StreamMetadata = {
          rawUrl: state.rawUrl,
          finalUrl,
          totalSize,
          acceptRanges,
          contentType,
          isPlaylist,
          resolvedAt: Date.now(),
        };
        state.meta = meta;
        if (totalSize !== null) {
          state.tailTargetBytes = computeTailPrefetchBytes(totalSize, `${finalUrl} ${contentType}`);
        }
        try {
          const cdnOrigin = new URL(finalUrl).origin;
          if (!this.knownCdnOrigins.has(cdnOrigin) && !isLocalhostUrl(cdnOrigin)) {
            this.knownCdnOrigins.add(cdnOrigin);
            while (this.knownCdnOrigins.size > 8) {
              const oldest = this.knownCdnOrigins.values().next().value;
              if (oldest !== undefined) this.knownCdnOrigins.delete(oldest);
              else break;
            }
            this.options?.onCdnOriginDiscovered?.(cdnOrigin);
          }
        } catch {
          // Ignore malformed finalUrl
        }
        const isActive = this.activeStreamId === state.id;
        const sizeMb = totalSize ? `${(totalSize / (1024 * 1024)).toFixed(1)}MiB` : 'unknown';
        this.diag(
          'info',
          `ensureMetadata ${state.id} OK HTTP ${status} in ${metaElapsedMs}ms (redirect=${timing.redirectMs}ms/${timing.redirectHops}hops ttfb=${timing.ttfbMs}ms${usedSeeded ? ' seeded=HIT' : ''})`,
          `acceptRanges=${acceptRanges} size=${sizeMb} cdn=${timing.cdnHost} type=${contentType} final=${finalUrl}`,
        );

        this.options?.onLoadTiming?.({
          type: 'meta',
          streamId: state.id,
          isActive,
          prewarmHit: usedSeeded,
          cdnHost: timing.cdnHost,
          fileSizeBytes: totalSize ?? undefined,
        });
        if (timing.redirectHops > 0) {
          this.options?.onLoadTiming?.({
            type: 'phase',
            streamId: state.id,
            isActive,
            phaseName: `proxy-redirect (${timing.redirectHops} hop${timing.redirectHops > 1 ? 's' : ''})`,
            durationMs: timing.redirectMs,
            detail: `${timing.sourceHost} -> ${timing.cdnHost}`,
          });
        }
        this.options?.onLoadTiming?.({
          type: 'phase',
          streamId: state.id,
          isActive,
          phaseName: 'proxy-cdn-ttfb',
          durationMs: timing.ttfbMs,
          detail: `${timing.cdnHost} (${sizeMb}${usedSeeded ? ', seeded' : ''})`,
        });

        if (acceptRanges && totalSize !== null) {
          // Immediately start parallel tail prefetch for MKV Cues
          if (totalSize > BLOCK_SIZE) {
            void this.ensureTail(state, meta);
          }

          // Stream Block 0 live as chunks arrive (zero store-and-forward wait!)
          if (status === 206) {
            this.attachLiveBlock(state, 0, res, Math.min(BLOCK_SIZE, totalSize));
          } else {
            res.destroy();
          }

          // If this is the active playback stream starting near 0:00 (not resuming mid-episode),
          // kick off lightweight parallel read-ahead for Blocks 1..2. When resuming at start=+...s,
          // skip Blocks 1..2 so they don't compete with Block 0, Tail Cues, or the seek jump.
          if (this.activeStreamId === state.id && !state.hasStartOffset) {
            this.triggerReadahead(state, meta, 0);
          }
        } else {
          res.destroy();
        }

        return meta;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!signal.aborted) {
          this.diag('error', `ensureMetadata ${state.id} threw: ${msg}`, state.rawUrl);
        }
        return null;
      } finally {
        state.metaPromise = null;
      }
    })();

    state.metaPromise = task;
    return task;
  }

  private storeBlock(state: ActiveStreamState, blockIdx: number, buf: Buffer): void {
    state.blocks.delete(blockIdx);
    state.blocks.set(blockIdx, buf);
    while (state.blocks.size > MAX_CACHE_BLOCKS) {
      let evictKey: number | undefined;
      for (const k of state.blocks.keys()) {
        if (k !== 0) {
          evictKey = k;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = state.blocks.keys().next().value;
      }
      if (evictKey !== undefined) {
        state.blocks.delete(evictKey);
      } else {
        break;
      }
    }
  }

  private async ensureTail(state: ActiveStreamState, meta: StreamMetadata): Promise<Buffer | null> {
    if (!meta.acceptRanges || !meta.totalSize) {
      return null;
    }
    const tailBytes = computeTailPrefetchBytes(meta.totalSize, `${meta.finalUrl} ${meta.contentType}`);
    state.tailTargetBytes = tailBytes;
    if (meta.totalSize <= tailBytes) {
      return null;
    }
    if (state.tailBuffer) return state.tailBuffer;
    if (state.tailPromise) return state.tailPromise;

    const tailStart = meta.totalSize - tailBytes;
    const tailEnd = meta.totalSize - 1;
    const signal = state.abortController.signal;

    const tailStartedAt = Date.now();
    const task = (async (): Promise<Buffer | null> => {
      try {
        const { res, timing } = await this.openUpstreamRange(
          meta.finalUrl,
          `bytes=${tailStart}-${tailEnd}`,
          signal,
        );
        if (res.statusCode !== 206) {
          res.resume();
          return null;
        }
        const buf = await this.readStreamToBuffer(res, tailBytes);
        if (buf.byteLength < tailBytes) {
          return null;
        }
        state.tailStart = tailStart;
        state.tailBuffer = buf;
        const tailMs = Math.max(0, Date.now() - tailStartedAt);
        const tailSizeLabel =
          buf.byteLength >= 1024 * 1024
            ? `${(buf.byteLength / (1024 * 1024)).toFixed(1)} MiB`
            : `${Math.round(buf.byteLength / 1024)} KiB`;
        this.diag(
          'info',
          `Tail prefetch (${tailSizeLabel}) completed in ${tailMs}ms (ttfb=${timing.ttfbMs}ms)`,
        );
        this.options?.onLoadTiming?.({
          type: 'phase',
          streamId: state.id,
          isActive: this.activeStreamId === state.id,
          phaseName: 'proxy-tail-prefetch',
          durationMs: tailMs,
          detail: `${tailSizeLabel} parallel (ttfb=${timing.ttfbMs}ms)`,
        });
        return buf;
      } catch {
        return null;
      } finally {
        state.tailPromise = null;
      }
    })();

    state.tailPromise = task;
    return task;
  }

  private recordRateLimit(
    state: ActiveStreamState,
    retryAfterHeader: string | string[] | undefined,
  ): number {
    const attemptIdx = state.consecutive429s;
    state.consecutive429s = Math.min(state.consecutive429s + 1, 8);
    const waitMs = parseRetryAfterMs(retryAfterHeader, attemptIdx);
    const until = Date.now() + waitMs;
    if (until > state.rateLimitedUntil) {
      state.rateLimitedUntil = until;
    }
    return waitMs;
  }

  private async waitForRateLimitCooldown(
    state: ActiveStreamState,
    signal: AbortSignal,
  ): Promise<boolean> {
    const remaining = state.rateLimitedUntil - Date.now();
    if (remaining <= 0) return !signal.aborted;
    if (signal.aborted) return false;
    return await new Promise<boolean>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(!signal.aborted);
      }, remaining);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private startBlockFetch(
    state: ActiveStreamState,
    meta: StreamMetadata,
    blockIdx: number,
  ): InFlightBlock | null {
    if (state.blocks.has(blockIdx)) return null;
    const existing = state.inFlightBlocks.get(blockIdx);
    if (existing) return existing;

    const totalSize = meta.totalSize!;
    const start = blockIdx * BLOCK_SIZE;
    if (start >= totalSize) return null;
    const end = Math.min(start + BLOCK_SIZE - 1, totalSize - 1);
    const expectedLen = end - start + 1;
    const signal = state.abortController.signal;

    let resolvePromise!: (buf: Buffer | null) => void;
    const promise = new Promise<Buffer | null>((resolve) => {
      resolvePromise = resolve;
    });

    const blockAbort = new AbortController();
    const onStreamAbort = () => blockAbort.abort();
    if (signal.aborted) {
      blockAbort.abort();
    } else {
      signal.addEventListener('abort', onStreamAbort, { once: true });
    }
    const cleanupStreamAbort = () => {
      signal.removeEventListener('abort', onStreamAbort);
    };

    const inFlight: InFlightBlock = {
      chunks: [],
      bytesReceived: 0,
      done: false,
      failed: false,
      activeReaders: 0,
      waiters: new Set(),
      promise,
      abortController: blockAbort,
    };
    state.inFlightBlocks.set(blockIdx, inFlight);

    let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null;
    const clearRetryTimer = () => {
      if (pendingRetryTimer !== null) {
        clearTimeout(pendingRetryTimer);
        pendingRetryTimer = null;
      }
    };
    const onBlockAbortCleanup = () => {
      clearRetryTimer();
    };
    blockAbort.signal.addEventListener('abort', onBlockAbortCleanup, { once: true });

    const runAttempt = (attempt: number, rateLimitAttempts = 0): void => {
      clearRetryTimer();
      if (signal.aborted || blockAbort.signal.aborted || inFlight.done) {
        blockAbort.signal.removeEventListener('abort', onBlockAbortCleanup);
        cleanupStreamAbort();
        if (!inFlight.done) {
          inFlight.failed = true;
          inFlight.done = true;
          state.inFlightBlocks.delete(blockIdx);
          notifyWaiters(inFlight);
          resolvePromise(null);
        }
        return;
      }

      // Reset partial chunks on retry
      inFlight.chunks = [];
      inFlight.bytesReceived = 0;
      let attemptSettled = false;

      const scheduleRetryOrFail = (
        statusCode?: number,
        errMsg?: string,
        retryAfterHeader?: string | string[],
      ) => {
        if (attemptSettled || inFlight.done) return;
        attemptSettled = true;
        const is429 = statusCode === 429;
        const canRetry =
          !signal.aborted &&
          !blockAbort.signal.aborted &&
          (is429 ? rateLimitAttempts < MAX_RATE_LIMIT_RETRIES : attempt < MAX_BLOCK_RETRIES);
        if (canRetry) {
          const delayMs = is429
            ? this.recordRateLimit(state, retryAfterHeader)
            : attempt === 0
              ? 200
              : 550;
          this.diag(
            'warn',
            `Block ${blockIdx} retry #${(is429 ? rateLimitAttempts : attempt) + 1} (${statusCode ? `HTTP ${statusCode}` : errMsg ?? 'stream error'}${is429 ? `, backoff ${delayMs}ms` : ''})`,
          );
          // If CDN link expired (403/404/410), fall back to rawUrl on retry
          if (statusCode === 403 || statusCode === 404 || statusCode === 410) {
            meta.finalUrl = state.rawUrl;
          }
          clearRetryTimer();
          pendingRetryTimer = setTimeout(() => {
            pendingRetryTimer = null;
            runAttempt(is429 ? attempt : attempt + 1, is429 ? rateLimitAttempts + 1 : rateLimitAttempts);
          }, delayMs);
          return;
        }
        if (!signal.aborted && !blockAbort.signal.aborted) {
          this.diag(
            'error',
            `Block ${blockIdx} failed permanently (${statusCode ? `HTTP ${statusCode}` : errMsg ?? 'stream error'})`,
          );
        }
        blockAbort.signal.removeEventListener('abort', onBlockAbortCleanup);
        cleanupStreamAbort();
        inFlight.failed = true;
        inFlight.done = true;
        state.inFlightBlocks.delete(blockIdx);
        notifyWaiters(inFlight);
        resolvePromise(null);
      };

      const startUpstream = async () => {
        const ready = await this.waitForRateLimitCooldown(state, blockAbort.signal);
        if (!ready || inFlight.done) {
          scheduleRetryOrFail(undefined, 'aborted');
          return;
        }
        try {
          const { res, finalUrl } = await this.openUpstreamRange(
            meta.finalUrl,
            `bytes=${start}-${end}`,
            blockAbort.signal,
          );
          const status = res.statusCode ?? 0;
          if (status !== 206 && !(status === 200 && start === 0)) {
            const retryAfter = res.headers['retry-after'];
            res.resume();
            scheduleRetryOrFail(status, undefined, retryAfter);
            return;
          }
          state.consecutive429s = 0;
          if (finalUrl && finalUrl !== meta.finalUrl) {
            meta.finalUrl = finalUrl;
          }

          const preserveKeepAlive = canPreserveKeepAlive(res, expectedLen);
          const onResAbort = () => {
            if (!res.destroyed) res.destroy();
            scheduleRetryOrFail();
          };
          const cleanupResAbort = () => {
            blockAbort.signal.removeEventListener('abort', onResAbort);
          };
          if (blockAbort.signal.aborted) {
            onResAbort();
            return;
          }
          blockAbort.signal.addEventListener('abort', onResAbort, { once: true });

          const finishSuccess = () => {
            if (attemptSettled || inFlight.done) return;
            attemptSettled = true;
            clearRetryTimer();
            blockAbort.signal.removeEventListener('abort', onBlockAbortCleanup);
            cleanupResAbort();
            cleanupStreamAbort();
            const full = Buffer.concat(inFlight.chunks, inFlight.bytesReceived);
            const trimmed = full.byteLength > expectedLen ? full.subarray(0, expectedLen) : full;
            this.storeBlock(state, blockIdx, trimmed);
            inFlight.done = true;
            state.inFlightBlocks.delete(blockIdx);
            notifyWaiters(inFlight);
            resolvePromise(trimmed);
          };

          res.on('data', (chunk: Buffer) => {
            if (attemptSettled || inFlight.done) return;
            const needed = expectedLen - inFlight.bytesReceived;
            const slice = chunk.byteLength > needed ? chunk.subarray(0, needed) : chunk;
            inFlight.chunks.push(slice);
            inFlight.bytesReceived += slice.byteLength;
            notifyWaiters(inFlight);
            if (inFlight.bytesReceived >= expectedLen && !preserveKeepAlive) {
              res.destroy();
              finishSuccess();
            }
          });
          res.on('end', () => {
            cleanupResAbort();
            if (!attemptSettled && !inFlight.done) {
              if (inFlight.bytesReceived >= expectedLen) finishSuccess();
              else scheduleRetryOrFail();
            }
          });
          res.on('error', (err) => {
            cleanupResAbort();
            if (!attemptSettled && !inFlight.done) {
              if (inFlight.bytesReceived >= expectedLen) finishSuccess();
              else scheduleRetryOrFail(undefined, err?.message);
            }
          });
          const onPrematureClose = () => {
            cleanupResAbort();
            if (!attemptSettled && !inFlight.done) {
              if (inFlight.bytesReceived >= expectedLen) finishSuccess();
              else scheduleRetryOrFail(undefined, 'upstream closed prematurely');
            }
          };
          res.on('aborted', onPrematureClose);
          res.on('close', onPrematureClose);
        } catch (err) {
          scheduleRetryOrFail(undefined, err instanceof Error ? err.message : String(err));
        }
      };

      void startUpstream();
    };

    runAttempt(0);
    return inFlight;
  }

  private triggerReadahead(state: ActiveStreamState, meta: StreamMetadata, fromBlock: number): void {
    if (!meta.totalSize) return;
    // When resuming mid-episode (start=+...s), never waste cold sockets on Blocks 1..2
    if (fromBlock === 0 && state.hasStartOffset) return;
    // Never fire speculative parallel requests while the CDN is rate-limiting this stream
    if (Date.now() < state.rateLimitedUntil) return;
    const totalBlocks = Math.ceil(meta.totalSize / BLOCK_SIZE);
    for (let offset = 1; offset <= READAHEAD_BLOCKS; offset++) {
      const idx = fromBlock + offset;
      if (idx >= totalBlocks) break;
      if (!state.blocks.has(idx) && !state.inFlightBlocks.has(idx)) {
        this.startBlockFetch(state, meta, idx);
      }
    }
  }

  private async writeChunkWithBackpressure(
    res: ServerResponse,
    chunk: Buffer,
    isClientClosed: () => boolean,
  ): Promise<boolean> {
    if (isClientClosed() || res.destroyed || res.writableEnded) return false;
    let ok = false;
    try {
      ok = res.write(chunk);
    } catch {
      return false;
    }
    if (ok) return true;
    return await new Promise<boolean>((resolve) => {
      const cleanup = () => {
        res.removeListener('drain', onDrain);
        res.removeListener('close', onClose);
        res.removeListener('error', onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve(!isClientClosed() && !res.destroyed);
      };
      const onClose = () => {
        cleanup();
        resolve(false);
      };
      res.once('drain', onDrain);
      res.once('close', onClose);
      res.once('error', onClose);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqUrl = req.url ?? '';
    if (reqUrl === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, port: this.port, streams: this.streams.size }));
      return;
    }

    const streamMatch = /^\/s\/([a-f0-9]+)\/(s\d+)$/.exec(reqUrl);
    const hashMatch = !streamMatch
      ? /^\/h\/([a-f0-9]+)\/(s\d+)(?:\/media\.[a-z0-9]{2,5})?$/.exec(reqUrl)
      : null;

    let streamId: string | null = null;
    let isHashMode = false;
    if (streamMatch && timingSafeHexEqual(streamMatch[1], this.sessionToken)) {
      streamId = streamMatch[2];
    } else if (hashMatch && timingSafeHexEqual(hashMatch[1], this.hashToken)) {
      streamId = hashMatch[2];
      isHashMode = true;
    }

    if (!streamId) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    const state = this.streams.get(streamId);
    if (!state) {
      this.diag('warn', `Proxy 404 for unknown stream ${streamId}`);
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Stream not found');
      return;
    }

    let clientClosed = false;
    const reqAbort = new AbortController();
    req.on('close', () => {
      clientClosed = true;
      reqAbort.abort();
    });
    const isClosed = () => clientClosed || res.destroyed;

    if (state.abortController.signal.aborted) {
      state.abortController = new AbortController();
      state.inFlightBlocks.clear();
      state.tailPromise = null;
      state.metaPromise = null;
    }

    const meta = await this.ensureMetadata(state);
    if (isClosed()) return;
    if (!meta) {
      // Transparently redirect libmpv to the raw URL instead of failing with 502!
      this.diag('warn', `Proxy ${state.id} metadata unavailable -> 302 redirect to raw URL`);
      res.writeHead(302, { Location: state.rawUrl });
      res.end();
      return;
    }

    if (!meta.acceptRanges || meta.totalSize === null) {
      this.diag(
        'info',
        `Proxy ${state.id} piping direct (acceptRanges=${meta.acceptRanges}, size=${meta.totalSize ?? 'null'})`,
      );
      await this.pipeDirect(meta.finalUrl, req, res);
      return;
    }

    const totalSize = meta.totalSize;
    const parsedRange = parseRangeHeader(req.headers.range, totalSize);
    if (!parsedRange) {
      this.diag('warn', `Proxy ${state.id} 416 invalid Range=${String(req.headers.range ?? '')}`);
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }

    const { start, end, isRange } = parsedRange;
    const length = end - start + 1;

    if (req.method === 'HEAD') {
      res.writeHead(isRange ? 206 : 200, {
        'Content-Type': meta.contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(length),
        ...(isRange ? { 'Content-Range': `bytes ${start}-${end}/${totalSize}` } : {}),
      });
      res.end();
      return;
    }

    // Hash proxy route (`/h/`) only serves bounded metadata/hash range reads (<= 8 MiB)
    // so it can never be abused for full-file streaming outside the main playback token.
    if (isHashMode && (!isRange || length > MAX_HASH_PROXY_RANGE_BYTES)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Bounded Range required');
      return;
    }

    res.writeHead(isRange ? 206 : 200, {
      'Content-Type': meta.contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(length),
      ...(isRange ? { 'Content-Range': `bytes ${start}-${end}/${totalSize}` } : {}),
    });

    // Fast path: serve MKV Cues / Tail seeks & OpenSubtitles tail hash directly from prefetched tail buffer in <1 ms!
    if (
      state.tailBuffer &&
      state.tailStart >= 0 &&
      start >= state.tailStart &&
      end < state.tailStart + state.tailBuffer.byteLength
    ) {
      const sliceStart = start - state.tailStart;
      res.end(state.tailBuffer.subarray(sliceStart, sliceStart + length));
      return;
    }

    const tailTargetBytes = state.tailTargetBytes || PROXY_TAIL_PREFETCH_SMALL_BYTES;
    if (
      state.tailPromise &&
      totalSize > tailTargetBytes &&
      start >= totalSize - tailTargetBytes
    ) {
      const tail = await state.tailPromise;
      if (isClosed()) return;
      if (tail && state.tailStart >= 0 && start >= state.tailStart && end < state.tailStart + tail.byteLength) {
        const sliceStart = start - state.tailStart;
        res.end(tail.subarray(sliceStart, sliceStart + length));
        return;
      }
    }

    if (isClosed()) return;

    const firstBlockIdx = Math.floor(start / BLOCK_SIZE);
    const isSeekJump =
      !isHashMode &&
      firstBlockIdx > 0 &&
      state.lastServedBlock >= 0 &&
      Math.abs(firstBlockIdx - state.lastServedBlock) > READAHEAD_BLOCKS + 2;
    if (isSeekJump) {
      // Immediately cancel stale read-ahead blocks from the old playback position!
      this.preemptStaleBlocks(state, firstBlockIdx);
    }
    if (!isHashMode) {
      state.lastServedBlock = firstBlockIdx;
    }

    let cursor = start;

    // Unaligned Direct-Offset Seek Fast-Path:
    // ONLY needed for short (< 1 MiB) block-mode mid-block reads! For long sequential reads
    // (>= 1 MiB, which covers every libmpv `start=+...s` resume & timeline scrub), skip the
    // small burst and let `streamSequentialRange` fetch directly from unaligned `cursor` in
    // ONE single 8 MiB HTTP request (eliminating a wasted 500-1100 ms second TTFB round-trip!).
    const isLongSequentialRequest = !isHashMode && end - start + 1 >= 2 * BLOCK_SIZE;
    const burstEnd = isLongSequentialRequest
      ? null
      : computeDirectSeekBurstEnd(cursor, end, totalSize, BLOCK_SIZE);
    if (
      burstEnd !== null &&
      !state.blocks.has(firstBlockIdx) &&
      !state.inFlightBlocks.has(firstBlockIdx)
    ) {
      const burstSent = await this.streamDirectSeekBurst(
        state,
        meta,
        firstBlockIdx,
        cursor,
        burstEnd,
        res,
        reqAbort.signal,
        isClosed,
        !isLongSequentialRequest && !isHashMode,
      );
      if (burstSent > 0) {
        cursor += burstSent;
      } else if (isClosed()) {
        return;
      }
    }

    let firstSeekBlock = isSeekJump;
    while (cursor <= end && !isClosed()) {
      const blockIdx = Math.floor(cursor / BLOCK_SIZE);
      const blockOffset = cursor - blockIdx * BLOCK_SIZE;
      const blockLen = Math.min(BLOCK_SIZE, totalSize - blockIdx * BLOCK_SIZE);
      const wantFromBlock = Math.min(end - cursor + 1, blockLen - blockOffset);
      if (!isHashMode) {
        state.lastServedBlock = blockIdx;
      }

      // 1) Completed block in RAM cache -> write immediately
      const cached = state.blocks.get(blockIdx);
      if (cached) {
        if (firstSeekBlock) {
          firstSeekBlock = false;
        }
        if (!isLongSequentialRequest && !isHashMode) {
          this.triggerReadahead(state, meta, blockIdx);
        }
        state.blocks.delete(blockIdx);
        state.blocks.set(blockIdx, cached);
        const take = Math.min(wantFromBlock, cached.byteLength - blockOffset);
        if (take <= 0) {
          if (!res.writableEnded) res.destroy();
          return;
        }
        const ok = await this.writeChunkWithBackpressure(
          res,
          cached.subarray(blockOffset, blockOffset + take),
          isClosed,
        );
        if (!ok) return;
        cursor += take;
        continue;
      }

      // 2) Continuous Sequential Streaming Fast-Path (prevents CDN HTTP 429s during playback!):
      // When libmpv is streaming >= 1 MiB sequentially and the next block isn't already in-flight,
      // fetch up to 8 MiB in ONE continuous upstream HTTP Range request instead of firing 16+
      // separate 512 KiB requests, streaming straight to libmpv while populating the 512 KiB cache.
      if (
        !isHashMode &&
        !state.inFlightBlocks.has(blockIdx) &&
        end - cursor + 1 >= 2 * BLOCK_SIZE
      ) {
        firstSeekBlock = false;
        const maxWindowEnd = Math.min(end, cursor + PROXY_SEQUENTIAL_WINDOW_BYTES - 1, totalSize - 1);
        let windowEnd = maxWindowEnd;
        // Align upper bound cleanly to a 512 KiB block boundary when stopping short of `end`
        if (windowEnd < end && windowEnd < totalSize - 1) {
          const alignedEnd = Math.floor((windowEnd + 1) / BLOCK_SIZE) * BLOCK_SIZE - 1;
          if (alignedEnd >= cursor) {
            windowEnd = alignedEnd;
          }
        }
        // Stop before any already-cached or in-flight block so we never re-fetch buffered bytes
        const lastWinBlock = Math.floor(windowEnd / BLOCK_SIZE);
        for (let b = blockIdx + 1; b <= lastWinBlock; b++) {
          if (state.blocks.has(b) || state.inFlightBlocks.has(b)) {
            windowEnd = b * BLOCK_SIZE - 1;
            break;
          }
        }
        if (windowEnd >= cursor) {
          const seqResult = await this.streamSequentialRange(
            state,
            meta,
            cursor,
            windowEnd,
            totalSize,
            res,
            reqAbort.signal,
            isClosed,
          );
          cursor = seqResult.nextCursor;
          if (!seqResult.ok) {
            if (!res.writableEnded && !res.destroyed) res.destroy();
            return;
          }
          continue;
        }
      }

      // On short block-mode reads (header probes / small seeks), trigger lightweight read-ahead
      if (!firstSeekBlock && !isLongSequentialRequest && !isHashMode) {
        this.triggerReadahead(state, meta, blockIdx);
      }

      // 3) Live in-flight block -> stream chunks straight to libmpv as they arrive!
      const inFlight = this.startBlockFetch(state, meta, blockIdx);
      if (!inFlight) {
        // Race: block finished between cache check and startBlockFetch; loop will hit cache
        continue;
      }

      inFlight.activeReaders++;
      try {
        let localOff = blockOffset;
        const targetEndOff = blockOffset + wantFromBlock;
        while (localOff < targetEndOff && !isClosed()) {
          if (inFlight.bytesReceived > localOff) {
            if (firstSeekBlock) {
              firstSeekBlock = false;
              if (!isLongSequentialRequest && !isHashMode) {
                this.triggerReadahead(state, meta, blockIdx);
              }
            }
            const chunk = sliceInFlight(inFlight, localOff, targetEndOff - localOff);
            if (chunk.byteLength > 0) {
              const ok = await this.writeChunkWithBackpressure(res, chunk, isClosed);
              if (!ok) return;
              localOff += chunk.byteLength;
              cursor += chunk.byteLength;
              continue;
            }
          }

          if (inFlight.done) {
            if (inFlight.failed) {
              if (!res.writableEnded) res.destroy();
              return;
            }
            // Block finished; check if remaining bytes are now in completed cache
            const doneBuf = state.blocks.get(blockIdx);
            if (doneBuf && doneBuf.byteLength > localOff) {
              if (firstSeekBlock) {
                firstSeekBlock = false;
                if (!isLongSequentialRequest && !isHashMode) {
                  this.triggerReadahead(state, meta, blockIdx);
                }
              }
              const take = Math.min(targetEndOff - localOff, doneBuf.byteLength - localOff);
              const ok = await this.writeChunkWithBackpressure(
                res,
                doneBuf.subarray(localOff, localOff + take),
                isClosed,
              );
              if (!ok) return;
              localOff += take;
              cursor += take;
            } else {
              if (!res.writableEnded) res.destroy();
              return;
            }
            break;
          }

          // Wait for the very next network chunk (or client close)
          await new Promise<void>((resolve) => {
            const onWake = () => {
              req.removeListener('close', onClose);
              resolve();
            };
            const onClose = () => {
              inFlight.waiters.delete(onWake);
              clientClosed = true;
              resolve();
            };
            inFlight.waiters.add(onWake);
            req.once('close', onClose);
          });
        }
      } finally {
        inFlight.activeReaders = Math.max(0, inFlight.activeReaders - 1);
      }
    }

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }

  /**
   * Streams a multi-block sequential window (up to 8 MiB) over ONE single upstream HTTP Range
   * request, writing chunks straight to libmpv while populating the 512 KiB RAM cache as aligned
   * blocks complete. Automatically backs off and retries on HTTP 429 (respecting Retry-After)
   * or transient mid-stream resets from the exact current byte offset (never duplicating bytes).
   */
  private async streamSequentialRange(
    state: ActiveStreamState,
    meta: StreamMetadata,
    startOffset: number,
    windowEnd: number,
    totalSize: number,
    res: ServerResponse,
    reqSignal: AbortSignal,
    isClosed: () => boolean,
  ): Promise<{ ok: boolean; nextCursor: number }> {
    const combined = new AbortController();
    const onAbort = () => combined.abort();
    state.abortController.signal.addEventListener('abort', onAbort, { once: true });
    reqSignal.addEventListener('abort', onAbort, { once: true });

    let currentCursor = startOffset;
    let transientRetries = 0;
    let rateLimitRetries = 0;

    // Aligned 512 KiB block cache accumulator so scrubbing backward stays instant in RAM
    let accBlockIdx = -1;
    let accChunks: Buffer[] = [];
    let accBytes = 0;
    let accExpectedLen = 0;

    const resetBlockAcc = () => {
      accBlockIdx = -1;
      accChunks = [];
      accBytes = 0;
      accExpectedLen = 0;
    };

    const feedBlockCache = (offsetBeforeChunk: number, buf: Buffer) => {
      let pos = offsetBeforeChunk;
      let off = 0;
      while (off < buf.byteLength) {
        const bIdx = Math.floor(pos / BLOCK_SIZE);
        const bStart = bIdx * BLOCK_SIZE;
        const bLen = Math.min(BLOCK_SIZE, totalSize - bStart);
        const inBlockOff = pos - bStart;
        const remainInBlock = bLen - inBlockOff;
        const take = Math.min(remainInBlock, buf.byteLength - off);

        if (inBlockOff === 0) {
          accBlockIdx = bIdx;
          accChunks = [];
          accBytes = 0;
          accExpectedLen = bLen;
        }
        if (accBlockIdx === bIdx) {
          accChunks.push(buf.subarray(off, off + take));
          accBytes += take;
          if (accBytes === accExpectedLen) {
            this.storeBlock(state, bIdx, Buffer.concat(accChunks, accBytes));
            resetBlockAcc();
          }
        }
        pos += take;
        off += take;
      }
    };

    try {
      while (currentCursor <= windowEnd && !isClosed() && !combined.signal.aborted) {
        const ready = await this.waitForRateLimitCooldown(state, combined.signal);
        if (!ready || isClosed()) {
          return { ok: false, nextCursor: currentCursor };
        }

        const expectedLen = windowEnd - currentCursor + 1;
        const attemptStartedAt = Date.now();
        resetBlockAcc();

        try {
          const { res: upRes, finalUrl, timing } = await this.openUpstreamRange(
            meta.finalUrl,
            `bytes=${currentCursor}-${windowEnd}`,
            combined.signal,
          );
          const status = upRes.statusCode ?? 0;

          if (status !== 206 && !(status === 200 && currentCursor === 0)) {
            const retryAfter = upRes.headers['retry-after'];
            upRes.resume();
            if (status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
              rateLimitRetries++;
              const waitMs = this.recordRateLimit(state, retryAfter);
              this.diag(
                'warn',
                `Sequential stream retry #${rateLimitRetries} at byte ${currentCursor} (HTTP 429, backoff ${waitMs}ms)`,
              );
              continue;
            }
            if (
              (status === 403 || status === 404 || status === 410) &&
              transientRetries < MAX_BLOCK_RETRIES
            ) {
              transientRetries++;
              meta.finalUrl = state.rawUrl;
              this.diag(
                'warn',
                `Sequential stream retry #${transientRetries} at byte ${currentCursor} (HTTP ${status}, refreshing CDN URL)`,
              );
              continue;
            }
            if (transientRetries < MAX_BLOCK_RETRIES) {
              transientRetries++;
              const delayMs = transientRetries === 1 ? 250 : 650;
              this.diag(
                'warn',
                `Sequential stream retry #${transientRetries} at byte ${currentCursor} (HTTP ${status})`,
              );
              await new Promise((r) => setTimeout(r, delayMs));
              continue;
            }
            this.diag(
              'error',
              `Sequential stream failed permanently at byte ${currentCursor} (HTTP ${status})`,
            );
            return { ok: false, nextCursor: currentCursor };
          }

          state.consecutive429s = 0;
          if (finalUrl && finalUrl !== meta.finalUrl) {
            meta.finalUrl = finalUrl;
          }

          const preserveKeepAlive = canPreserveKeepAlive(upRes, expectedLen);
          const onCombinedAbort = () => {
            if (!upRes.destroyed) upRes.destroy();
          };
          combined.signal.addEventListener('abort', onCombinedAbort, { once: true });

          let sentInAttempt = 0;
          try {
            for await (const rawChunk of upRes) {
              if (isClosed() || combined.signal.aborted) {
                if (!upRes.destroyed) upRes.destroy();
                return { ok: false, nextCursor: currentCursor };
              }
              const chunk = Buffer.isBuffer(rawChunk)
                ? rawChunk
                : Buffer.from(rawChunk as Uint8Array);
              const remaining = expectedLen - sentInAttempt;
              if (remaining <= 0) {
                if (!preserveKeepAlive && !upRes.destroyed) upRes.destroy();
                break;
              }
              const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
              const chunkOffset = currentCursor;
              const ok = await this.writeChunkWithBackpressure(res, slice, isClosed);
              if (!ok) {
                if (!upRes.destroyed) upRes.destroy();
                return { ok: false, nextCursor: currentCursor };
              }
              feedBlockCache(chunkOffset, slice);
              currentCursor += slice.byteLength;
              sentInAttempt += slice.byteLength;
              state.lastServedBlock = Math.floor((currentCursor - 1) / BLOCK_SIZE);
              if (sentInAttempt >= expectedLen && !preserveKeepAlive) {
                if (!upRes.destroyed) upRes.destroy();
                break;
              }
            }
          } finally {
            combined.signal.removeEventListener('abort', onCombinedAbort);
          }

          if (currentCursor > windowEnd) {
            const winMs = Math.max(1, Date.now() - attemptStartedAt);
            const winMb = (sentInAttempt / (1024 * 1024)).toFixed(1);
            const mbps = ((sentInAttempt * 8) / (winMs * 1000)).toFixed(1);
            if (state.sequentialWindowsLogged === 0 || winMs >= 2000) {
              state.sequentialWindowsLogged++;
              this.diag(
                winMs >= 4000 ? 'warn' : 'info',
                `CDN stream window ${winMb} MiB in ${winMs}ms (${mbps} Mbps, ttfb=${timing.ttfbMs}ms)`,
                `cdn=${timing.cdnHost}`,
              );
            }
            return { ok: true, nextCursor: currentCursor };
          }

          // Premature upstream EOF before windowEnd -> retry from exact currentCursor
          if (sentInAttempt > 0) {
            // Made forward progress; keep transientRetries fresh for long streams
            transientRetries = 0;
          } else {
            transientRetries++;
          }
          if (transientRetries > MAX_BLOCK_RETRIES) {
            this.diag(
              'error',
              `Sequential stream failed permanently at byte ${currentCursor} (upstream closed prematurely)`,
            );
            return { ok: false, nextCursor: currentCursor };
          }
          this.diag(
            'warn',
            `Sequential stream resumed at byte ${currentCursor} after premature close`,
          );
        } catch (err) {
          if (isClosed() || combined.signal.aborted) {
            return { ok: false, nextCursor: currentCursor };
          }
          transientRetries++;
          const msg = err instanceof Error ? err.message : String(err);
          if (transientRetries > MAX_BLOCK_RETRIES) {
            this.diag(
              'error',
              `Sequential stream failed permanently at byte ${currentCursor} (${msg})`,
            );
            return { ok: false, nextCursor: currentCursor };
          }
          const delayMs = transientRetries === 1 ? 250 : 650;
          this.diag(
            'warn',
            `Sequential stream retry #${transientRetries} at byte ${currentCursor} (${msg})`,
          );
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }

      return { ok: currentCursor > windowEnd, nextCursor: currentCursor };
    } finally {
      state.abortController.signal.removeEventListener('abort', onAbort);
      reqSignal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Streams the exact unaligned tail of a mid-block seek (`bytes=startOffset-burstEnd`)
   * directly to libmpv so the very first TCP packet carries needed video bytes instead of
   * waiting to discard 32–511 KiB before the seek offset, while preserving keep-alive sockets.
   */
  private async streamDirectSeekBurst(
    state: ActiveStreamState,
    meta: StreamMetadata,
    blockIdx: number,
    startOffset: number,
    burstEnd: number,
    res: ServerResponse,
    reqSignal: AbortSignal,
    isClosed: () => boolean,
    shouldTriggerReadahead = true,
  ): Promise<number> {
    const expectedLen = burstEnd - startOffset + 1;
    if (expectedLen <= 0 || isClosed() || state.abortController.signal.aborted) return 0;

    const combined = new AbortController();
    const onAbort = () => combined.abort();
    state.abortController.signal.addEventListener('abort', onAbort, { once: true });
    reqSignal.addEventListener('abort', onAbort, { once: true });

    let sent = 0;
    try {
      const ready = await this.waitForRateLimitCooldown(state, combined.signal);
      if (!ready || isClosed()) return 0;
      const { res: upRes, finalUrl } = await this.openUpstreamRange(
        meta.finalUrl,
        `bytes=${startOffset}-${burstEnd}`,
        combined.signal,
      );
      if (upRes.statusCode !== 206) {
        if (upRes.statusCode === 429) {
          this.recordRateLimit(state, upRes.headers['retry-after']);
        }
        upRes.resume();
        return 0;
      }
      state.consecutive429s = 0;
      if (finalUrl && finalUrl !== meta.finalUrl) {
        meta.finalUrl = finalUrl;
      }

      const preserveKeepAlive = canPreserveKeepAlive(upRes, expectedLen);
      let triggeredReadahead = false;

      const onCombinedAbort = () => {
        if (!upRes.destroyed) upRes.destroy();
      };
      combined.signal.addEventListener('abort', onCombinedAbort, { once: true });

      try {
        for await (const rawChunk of upRes) {
          if (isClosed() || combined.signal.aborted) {
            if (!upRes.destroyed) upRes.destroy();
            break;
          }
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          const remaining = expectedLen - sent;
          if (remaining <= 0) {
            if (!preserveKeepAlive && !upRes.destroyed) upRes.destroy();
            break;
          }
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          if (!triggeredReadahead && shouldTriggerReadahead) {
            triggeredReadahead = true;
            this.triggerReadahead(state, meta, blockIdx);
          }
          const ok = await this.writeChunkWithBackpressure(res, slice, isClosed);
          if (!ok) {
            if (!upRes.destroyed) upRes.destroy();
            break;
          }
          sent += slice.byteLength;
          if (sent >= expectedLen && !preserveKeepAlive) {
            if (!upRes.destroyed) upRes.destroy();
            break;
          }
        }
      } finally {
        combined.signal.removeEventListener('abort', onCombinedAbort);
      }

      return sent;
    } catch {
      return sent;
    } finally {
      state.abortController.signal.removeEventListener('abort', onAbort);
      reqSignal.removeEventListener('abort', onAbort);
    }
  }

  private async pipeDirect(
    finalUrl: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const controller = new AbortController();
    let upResRef: IncomingMessage | null = null;
    const abortUpstream = () => {
      controller.abort();
      if (upResRef && !upResRef.destroyed) {
        upResRef.destroy();
      }
    };
    req.on('close', abortUpstream);
    res.on('close', abortUpstream);
    try {
      const { res: upRes } = await this.openUpstreamRange(
        finalUrl,
        typeof req.headers.range === 'string' ? req.headers.range : undefined,
        controller.signal,
      );
      upResRef = upRes;
      if (controller.signal.aborted || res.destroyed) {
        upRes.destroy();
        return;
      }
      const passHeaders: Record<string, string | string[]> = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = upRes.headers[h];
        if (val !== undefined) passHeaders[h] = val;
      }
      res.writeHead(upRes.statusCode ?? 200, passHeaders);
      upRes.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      res.on('error', () => {
        if (!upRes.destroyed) upRes.destroy();
      });
      upRes.pipe(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!controller.signal.aborted) {
        this.diag('error', `pipeDirect failed (502): ${msg}`, finalUrl);
      }
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) res.end();
    }
  }
}
