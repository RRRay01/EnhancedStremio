import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https from 'node:https';

const BLOCK_SIZE = 1024 * 1024; // 1 MiB aligned blocks for lower latency & finer parallelism
const TAIL_PREFETCH_BYTES = 512 * 1024; // 512 KiB tail prefetch for Matroska Cues / Tags / MP4 moov
const MAX_CACHE_BLOCKS = 32; // 32 x 1 MiB = 32 MiB bounded RAM cache
const READAHEAD_BLOCKS = 4; // 4 parallel read-ahead blocks (max 5 concurrent connections -> fast startup without 429s)
const METADATA_TTL_MS = 20 * 60 * 1000; // 20 minutes (within TorBox's ~3h CDN link lifetime)
const MAX_REDIRECTS = 6;
const UPSTREAM_TIMEOUT_MS = 18_000;
const MAX_BLOCK_RETRIES = 2;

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
  waiters: Set<() => void>;
  promise: Promise<Buffer | null>;
}

interface ActiveStreamState {
  id: string;
  rawUrl: string;
  meta: StreamMetadata | null;
  metaPromise: Promise<StreamMetadata | null> | null;
  blocks: Map<number, Buffer>; // blockIndex -> completed Buffer
  inFlightBlocks: Map<number, InFlightBlock>;
  tailStart: number;
  tailBuffer: Buffer | null;
  tailPromise: Promise<Buffer | null> | null;
  abortController: AbortController;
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
  private readonly httpAgent = new http.Agent({
    family: 4,
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 24,
  });
  private readonly httpsAgent = new https.Agent({
    family: 4,
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 24,
  });

  private server: Server | null = null;
  private port = 0;
  private nextStreamNum = 1;
  private readonly urlToId = new Map<string, string>();
  private readonly streams = new Map<string, ActiveStreamState>();
  private readonly seededFinalUrls = new Map<string, { finalUrl: string; seededAt: number }>();
  private activeStreamId: string | null = null;

  constructor(private readonly options?: { allowLocalhostForTest?: boolean }) {}

  async start(): Promise<number> {
    if (this.server && this.port > 0) return this.port;

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    srv.keepAliveTimeout = 60_000;
    srv.headersTimeout = 65_000;

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind LocalStreamProxy to 127.0.0.1');
    }

    this.server = srv;
    this.port = addr.port;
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

  canProxyUrl(rawUrl: string): boolean {
    return (
      Boolean(this.server && this.port > 0) &&
      isHttpUrl(rawUrl) &&
      (this.options?.allowLocalhostForTest || !isLocalhostUrl(rawUrl)) &&
      !looksLikePlaylistUrl(rawUrl)
    );
  }

  registerStream(rawUrl: string, markAsActive = true): string {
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
        tailBuffer: null,
        tailPromise: null,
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
    }

    if (markAsActive) {
      if (this.activeStreamId && this.activeStreamId !== id) {
        this.abortStreamById(this.activeStreamId);
      }
      this.activeStreamId = id;
      // If this stream was already prewarmed, start striped read-ahead immediately before libmpv opens HTTP
      if (state.meta?.acceptRanges) {
        this.triggerReadahead(state, state.meta, 0);
      }
    }

    void this.ensureMetadata(state);

    return `http://127.0.0.1:${this.port}/s/${this.sessionToken}/${id}`;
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

      if (meta.acceptRanges && meta.totalSize && meta.totalSize > TAIL_PREFETCH_BYTES) {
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

  abortBackgroundPrewarms(): void {
    for (const [id] of this.streams) {
      if (id !== this.activeStreamId) {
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
      inf.failed = true;
      inf.done = true;
      notifyWaiters(inf);
    }
    state.inFlightBlocks.clear();
    state.tailPromise = null;
    state.metaPromise = null;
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
  ): Promise<{ res: IncomingMessage; finalUrl: string }> {
    return new Promise((resolve, reject) => {
      let currentUrl = startUrl;
      let redirects = 0;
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
        let parsed: URL;
        try {
          parsed = new URL(currentUrl);
        } catch (err) {
          cleanup();
          reject(err);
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

        const req = mod.request(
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
            const status = res.statusCode ?? 0;
            const loc = res.headers.location;
            if (
              (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
              loc &&
              redirects < MAX_REDIRECTS
            ) {
              res.resume();
              redirects++;
              currentUrl = new URL(loc, currentUrl).toString();
              attempt();
              return;
            }
            cleanup();
            resolve({ res, finalUrl: currentUrl });
          },
        );

        activeReq = req;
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
    return await new Promise<Buffer>((resolve, reject) => {
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.byteLength;
        if (maxBytes !== undefined && total >= maxBytes) {
          res.destroy();
          resolve(Buffer.concat(chunks, total).subarray(0, maxBytes));
        }
      });
      res.on('end', () => resolve(Buffer.concat(chunks, total)));
      res.on('error', (err) => {
        if (maxBytes !== undefined && total >= maxBytes) {
          resolve(Buffer.concat(chunks, total).subarray(0, maxBytes));
        } else {
          reject(err);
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

    const inFlight: InFlightBlock = {
      chunks: [],
      bytesReceived: 0,
      done: false,
      failed: false,
      waiters: new Set(),
      promise,
    };
    state.inFlightBlocks.set(blockIdx, inFlight);

    const signal = state.abortController.signal;
    const onAbort = () => {
      if (!res.destroyed) res.destroy();
      finishFail();
    };
    const cleanupAbort = () => {
      signal.removeEventListener('abort', onAbort);
    };

    const finishSuccess = () => {
      if (inFlight.done) return;
      cleanupAbort();
      const full = Buffer.concat(inFlight.chunks, inFlight.bytesReceived);
      const trimmed = full.byteLength > expectedLen ? full.subarray(0, expectedLen) : full;
      this.storeBlock(state, blockIdx, trimmed);
      inFlight.done = true;
      state.inFlightBlocks.delete(blockIdx);
      notifyWaiters(inFlight);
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

    if (signal.aborted) {
      onAbort();
      return inFlight;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    res.on('data', (chunk: Buffer) => {
      if (inFlight.done) return;
      const needed = expectedLen - inFlight.bytesReceived;
      const slice = chunk.byteLength > needed ? chunk.subarray(0, needed) : chunk;
      inFlight.chunks.push(slice);
      inFlight.bytesReceived += slice.byteLength;
      notifyWaiters(inFlight);

      if (inFlight.bytesReceived >= expectedLen) {
        res.destroy();
        finishSuccess();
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

    return inFlight;
  }

  private async ensureMetadata(state: ActiveStreamState): Promise<StreamMetadata | null> {
    if (state.meta && Date.now() - state.meta.resolvedAt < METADATA_TTL_MS) {
      return state.meta;
    }
    if (state.metaPromise) return state.metaPromise;

    const signal = state.abortController.signal;
    const task = (async (): Promise<StreamMetadata | null> => {
      try {
        const seeded = this.getCachedFinalUrl(state.rawUrl);
        let opened = await this.openUpstreamRange(
          seeded ?? state.rawUrl,
          `bytes=0-${BLOCK_SIZE - 1}`,
          signal,
        );
        // If a previously seeded CDN URL expired, retry once from rawUrl
        if (
          seeded &&
          seeded !== state.rawUrl &&
          ((opened.res.statusCode ?? 0) < 200 || (opened.res.statusCode ?? 0) >= 300)
        ) {
          opened.res.resume();
          this.seededFinalUrls.delete(state.rawUrl);
          opened = await this.openUpstreamRange(state.rawUrl, `bytes=0-${BLOCK_SIZE - 1}`, signal);
        }
        const { res, finalUrl } = opened;
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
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
        const acceptRanges =
          !isPlaylist &&
          totalSize !== null &&
          (status === 206 || String(res.headers['accept-ranges'] ?? '').toLowerCase() === 'bytes');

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

          // If this is the active playback stream, immediately kick off 6-connection parallel read-ahead
          // for Blocks 1..6 so embedded anime fonts & opening video clusters arrive concurrently!
          if (this.activeStreamId === state.id) {
            this.triggerReadahead(state, meta, 0);
          }
        } else {
          res.destroy();
        }

        return meta;
      } catch {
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
    if (!meta.acceptRanges || !meta.totalSize || meta.totalSize <= TAIL_PREFETCH_BYTES) {
      return null;
    }
    if (state.tailBuffer) return state.tailBuffer;
    if (state.tailPromise) return state.tailPromise;

    const tailStart = meta.totalSize - TAIL_PREFETCH_BYTES;
    const tailEnd = meta.totalSize - 1;
    const signal = state.abortController.signal;

    const task = (async (): Promise<Buffer | null> => {
      try {
        const { res } = await this.openUpstreamRange(
          meta.finalUrl,
          `bytes=${tailStart}-${tailEnd}`,
          signal,
        );
        if (res.statusCode !== 206) {
          res.resume();
          return null;
        }
        const buf = await this.readStreamToBuffer(res, TAIL_PREFETCH_BYTES);
        state.tailStart = tailStart;
        state.tailBuffer = buf;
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

    const inFlight: InFlightBlock = {
      chunks: [],
      bytesReceived: 0,
      done: false,
      failed: false,
      waiters: new Set(),
      promise,
    };
    state.inFlightBlocks.set(blockIdx, inFlight);

    const runAttempt = (attempt: number): void => {
      if (signal.aborted || inFlight.done) {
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

      const scheduleRetryOrFail = (statusCode?: number) => {
        if (inFlight.done) return;
        const canRetry = !signal.aborted && attempt < MAX_BLOCK_RETRIES;
        if (canRetry) {
          // If CDN link expired (403/404/410), fall back to rawUrl on retry
          if (statusCode === 403 || statusCode === 404 || statusCode === 410) {
            meta.finalUrl = state.rawUrl;
          }
          const delayMs = attempt === 0 ? 250 : 650;
          setTimeout(() => runAttempt(attempt + 1), delayMs);
          return;
        }
        inFlight.failed = true;
        inFlight.done = true;
        state.inFlightBlocks.delete(blockIdx);
        notifyWaiters(inFlight);
        resolvePromise(null);
      };

      void this.openUpstreamRange(meta.finalUrl, `bytes=${start}-${end}`, signal)
        .then(({ res, finalUrl }) => {
          const status = res.statusCode ?? 0;
          if (status !== 206 && !(status === 200 && start === 0)) {
            res.resume();
            scheduleRetryOrFail(status);
            return;
          }
          if (finalUrl && finalUrl !== meta.finalUrl) {
            meta.finalUrl = finalUrl;
          }

          const onResAbort = () => {
            if (!res.destroyed) res.destroy();
            scheduleRetryOrFail();
          };
          const cleanupResAbort = () => {
            signal.removeEventListener('abort', onResAbort);
          };
          if (signal.aborted) {
            onResAbort();
            return;
          }
          signal.addEventListener('abort', onResAbort, { once: true });

          const finishSuccess = () => {
            if (inFlight.done) return;
            cleanupResAbort();
            const full = Buffer.concat(inFlight.chunks, inFlight.bytesReceived);
            const trimmed = full.byteLength > expectedLen ? full.subarray(0, expectedLen) : full;
            this.storeBlock(state, blockIdx, trimmed);
            inFlight.done = true;
            state.inFlightBlocks.delete(blockIdx);
            notifyWaiters(inFlight);
            resolvePromise(trimmed);
          };

          res.on('data', (chunk: Buffer) => {
            if (inFlight.done) return;
            const needed = expectedLen - inFlight.bytesReceived;
            const slice = chunk.byteLength > needed ? chunk.subarray(0, needed) : chunk;
            inFlight.chunks.push(slice);
            inFlight.bytesReceived += slice.byteLength;
            notifyWaiters(inFlight);
            if (inFlight.bytesReceived >= expectedLen) {
              res.destroy();
              finishSuccess();
            }
          });
          res.on('end', () => {
            cleanupResAbort();
            if (!inFlight.done) {
              if (inFlight.bytesReceived >= expectedLen) finishSuccess();
              else scheduleRetryOrFail();
            }
          });
          res.on('error', () => {
            cleanupResAbort();
            if (!inFlight.done) {
              if (inFlight.bytesReceived >= expectedLen) finishSuccess();
              else scheduleRetryOrFail();
            }
          });
        })
        .catch(() => {
          scheduleRetryOrFail();
        });
    };

    runAttempt(0);
    return inFlight;
  }

  private triggerReadahead(state: ActiveStreamState, meta: StreamMetadata, fromBlock: number): void {
    if (!meta.totalSize) return;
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
    if (isClientClosed() || res.destroyed) return false;
    const ok = res.write(chunk);
    if (ok) return true;
    return await new Promise<boolean>((resolve) => {
      const onDrain = () => {
        res.removeListener('close', onClose);
        resolve(!isClientClosed() && !res.destroyed);
      };
      const onClose = () => {
        res.removeListener('drain', onDrain);
        resolve(false);
      };
      res.once('drain', onDrain);
      res.once('close', onClose);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reqUrl = req.url ?? '';
    const match = /^\/s\/([a-f0-9]+)\/(s\d+)$/.exec(reqUrl);
    if (!match || match[1] !== this.sessionToken) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    const state = this.streams.get(match[2]);
    if (!state) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Stream not found');
      return;
    }

    if (state.abortController.signal.aborted) {
      state.abortController = new AbortController();
      state.inFlightBlocks.clear();
      state.tailPromise = null;
      state.metaPromise = null;
    }

    const meta = await this.ensureMetadata(state);
    if (!meta) {
      // Transparently redirect libmpv to the raw URL instead of failing with 502!
      res.writeHead(302, { Location: state.rawUrl });
      res.end();
      return;
    }

    if (!meta.acceptRanges || meta.totalSize === null) {
      await this.pipeDirect(meta.finalUrl, req, res);
      return;
    }

    const totalSize = meta.totalSize;
    const parsedRange = parseRangeHeader(req.headers.range, totalSize);
    if (!parsedRange) {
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

    res.writeHead(isRange ? 206 : 200, {
      'Content-Type': meta.contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(length),
      ...(isRange ? { 'Content-Range': `bytes ${start}-${end}/${totalSize}` } : {}),
    });

    // Fast path: serve MKV Cues / Tail seeks directly from prefetched 512 KiB tail buffer in <1 ms!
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

    if (
      state.tailPromise &&
      totalSize > TAIL_PREFETCH_BYTES &&
      start >= totalSize - TAIL_PREFETCH_BYTES
    ) {
      const tail = await state.tailPromise;
      if (tail && state.tailStart >= 0 && start >= state.tailStart && end < state.tailStart + tail.byteLength) {
        const sliceStart = start - state.tailStart;
        res.end(tail.subarray(sliceStart, sliceStart + length));
        return;
      }
    }

    let clientClosed = false;
    req.on('close', () => {
      clientClosed = true;
    });
    const isClosed = () => clientClosed || res.destroyed;

    let cursor = start;
    while (cursor <= end && !isClosed()) {
      const blockIdx = Math.floor(cursor / BLOCK_SIZE);
      const blockOffset = cursor - blockIdx * BLOCK_SIZE;
      const blockLen = Math.min(BLOCK_SIZE, totalSize - blockIdx * BLOCK_SIZE);
      const wantFromBlock = Math.min(end - cursor + 1, blockLen - blockOffset);

      // Keep 6 parallel 1 MiB blocks racing ahead of the read cursor
      this.triggerReadahead(state, meta, blockIdx);

      // 1) Completed block in RAM cache -> write immediately
      const cached = state.blocks.get(blockIdx);
      if (cached) {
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

      // 2) Live in-flight block -> stream chunks straight to libmpv as they arrive!
      const inFlight = this.startBlockFetch(state, meta, blockIdx);
      if (!inFlight) {
        // Race: block finished between cache check and startBlockFetch; loop will hit cache
        continue;
      }

      let localOff = blockOffset;
      const targetEndOff = blockOffset + wantFromBlock;
      while (localOff < targetEndOff && !isClosed()) {
        if (inFlight.bytesReceived > localOff) {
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
    }

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }

  private async pipeDirect(
    finalUrl: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    try {
      const { res: upRes } = await this.openUpstreamRange(
        finalUrl,
        typeof req.headers.range === 'string' ? req.headers.range : undefined,
        controller.signal,
      );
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
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) res.end();
    }
  }
}
