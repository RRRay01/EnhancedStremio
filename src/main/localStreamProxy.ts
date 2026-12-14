import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https from 'node:https';

const BLOCK_SIZE = 2 * 1024 * 1024; // 2 MiB aligned blocks for striped read-ahead
const TAIL_PREFETCH_BYTES = 512 * 1024; // 512 KiB tail prefetch for Matroska Cues / Tags / MP4 moov
const MAX_CACHE_BLOCKS = 12; // 12 x 2 MiB = 24 MiB bounded RAM cache
const READAHEAD_BLOCKS = 4; // 4 parallel keep-alive connections ahead of read cursor
const METADATA_TTL_MS = 20 * 60 * 1000; // 20 minutes (within TorBox's ~3h CDN link lifetime)
const MAX_REDIRECTS = 6;
const UPSTREAM_TIMEOUT_MS = 12_000;

interface StreamMetadata {
  rawUrl: string;
  finalUrl: string;
  totalSize: number | null;
  acceptRanges: boolean;
  contentType: string;
  isPlaylist: boolean;
  resolvedAt: number;
}

interface ActiveStreamState {
  id: string;
  rawUrl: string;
  meta: StreamMetadata | null;
  metaPromise: Promise<StreamMetadata | null> | null;
  blocks: Map<number, Buffer>; // blockIndex -> Buffer
  inFlightBlocks: Map<number, Promise<Buffer | null>>;
  tailStart: number;
  tailBuffer: Buffer | null;
  tailPromise: Promise<Buffer | null> | null;
  abortController: AbortController;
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
    // Suffix range: bytes=-500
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

/**
 * Local IPv4-forced, keep-alive Fast Stream Proxy bound strictly to 127.0.0.1.
 *
 * Solves 3 real-world bottlenecks for libmpv on Debrid/TorBox streams:
 * 1. Single-shot 302 redirect resolution: addon/TorBox `requestdl` runs ONCE instead of on every MKV seek.
 * 2. Parallel Head (2 MiB) + Tail (512 KiB) prefetch: MKV Cues seek & rewind hit RAM in <1 ms.
 * 3. IPv4 keep-alive + 4-connection striped read-ahead: bypasses broken ISP IPv6 and boosts single-connection CDN throughput.
 */
export class LocalStreamProxy {
  private readonly sessionToken = randomBytes(24).toString('hex');
  private readonly httpAgent = new http.Agent({
    family: 4,
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 16,
  });
  private readonly httpsAgent = new https.Agent({
    family: 4,
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 16,
  });

  private server: Server | null = null;
  private port = 0;
  private nextStreamNum = 1;
  private readonly urlToId = new Map<string, string>();
  private readonly streams = new Map<string, ActiveStreamState>();
  private activeStreamId: string | null = null;

  constructor(private readonly options?: { allowLocalhostForTest?: boolean }) {}

  async start(): Promise<number> {
    if (this.server && this.port > 0) return this.port;

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    // Allow long-lived playback connections without premature idle timeouts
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

  /**
   * Returns true if the URL is a remote non-playlist HTTP(S) media URL eligible for local fast-proxying.
   */
  canProxyUrl(rawUrl: string): boolean {
    return (
      Boolean(this.server && this.port > 0) &&
      isHttpUrl(rawUrl) &&
      (this.options?.allowLocalhostForTest || !isLocalhostUrl(rawUrl)) &&
      !looksLikePlaylistUrl(rawUrl)
    );
  }

  /**
   * Registers a remote URL and returns its local `http://127.0.0.1:<port>/s/<token>/<id>` URL.
   * Immediately kicks off single-shot redirect resolution + Head/Tail prefetch in the background.
   */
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
    }

    // Kick off resolution + Head/Tail prefetch immediately
    void this.ensureMetadata(state);

    return `http://127.0.0.1:${this.port}/s/${this.sessionToken}/${id}`;
  }

  /**
   * Pre-resolves a remote URL (e.g. Continue Watching #1, Details #1, or Hover) and prefetches
   * its opening block + trailing 512 KiB MKV Cues into RAM before the user clicks Play.
   */
  async prewarmUrl(rawUrl: string, signal?: AbortSignal): Promise<{ ok: boolean; finalUrl?: string; bytesWarmed: number }> {
    if (!this.canProxyUrl(rawUrl)) return { ok: false, bytesWarmed: 0 };

    // Do not compete with an actively playing stream
    if (this.activeStreamId) {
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
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const meta = await this.ensureMetadata(state);
      if (!meta) return { ok: false, bytesWarmed: 0 };
      let bytesWarmed = state.blocks.get(0)?.byteLength ?? 0;
      if (meta.acceptRanges && meta.totalSize && meta.totalSize > TAIL_PREFETCH_BYTES) {
        const tail = await this.ensureTail(state, meta);
        bytesWarmed += tail?.byteLength ?? 0;
      }
      return { ok: true, finalUrl: meta.finalUrl, bytesWarmed };
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * Aborts any background/active upstream sockets (called on `mpv-command stop` or before a new stream).
   */
  abortActiveStream(): void {
    if (this.activeStreamId) {
      this.abortStreamById(this.activeStreamId);
      this.activeStreamId = null;
    }
  }

  /**
   * Aborts all background prewarm streams except the currently active playback stream.
   */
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
    state.inFlightBlocks.clear();
    state.tailPromise = null;
    state.metaPromise = null;
  }

  private evictOldStreams(keepId: string): void {
    // Keep at most 4 recent streams in metadata/RAM cache so memory stays strictly bounded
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

  /**
   * Low-level IPv4-forced HTTP(S) GET that manually follows redirects up to MAX_REDIRECTS
   * so we capture the exact final CDN URL on the very first request.
   */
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
        // Ignore expected premature destroy when maxBytes reached
        if (maxBytes !== undefined && total >= maxBytes) {
          resolve(Buffer.concat(chunks, total).subarray(0, maxBytes));
        } else {
          reject(err);
        }
      });
    });
  }

  private async ensureMetadata(state: ActiveStreamState): Promise<StreamMetadata | null> {
    if (state.meta && Date.now() - state.meta.resolvedAt < METADATA_TTL_MS) {
      return state.meta;
    }
    if (state.metaPromise) return state.metaPromise;

    const signal = state.abortController.signal;
    const task = (async (): Promise<StreamMetadata | null> => {
      try {
        // Probe with Range: bytes=0-(BLOCK_SIZE-1) so we resolve 302 redirects AND populate Block 0 in ONE RTT!
        const { res, finalUrl } = await this.openUpstreamRange(
          state.rawUrl,
          `bytes=0-${BLOCK_SIZE - 1}`,
          signal,
        );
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
          // Immediately start parallel tail prefetch for MKV Cues while reading Block 0!
          if (totalSize > BLOCK_SIZE) {
            void this.ensureTail(state, meta);
          }

          if (status === 206) {
            // Read Block 0 directly from this response (zero wasted bytes!)
            const block0Promise = this.readStreamToBuffer(res, Math.min(BLOCK_SIZE, totalSize))
              .then((buf) => {
                this.storeBlock(state, 0, buf);
                return buf;
              })
              .catch(() => null)
              .finally(() => {
                state.inFlightBlocks.delete(0);
              });
            state.inFlightBlocks.set(0, block0Promise);
          } else {
            // Upstream returned 200 instead of 206; drain/abort so we don't download entire file
            res.destroy();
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
    // Refresh LRU order
    state.blocks.delete(blockIdx);
    state.blocks.set(blockIdx, buf);
    while (state.blocks.size > MAX_CACHE_BLOCKS) {
      // Keep block 0 (MKV header) if possible when evicting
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

  private fetchBlock(
    state: ActiveStreamState,
    meta: StreamMetadata,
    blockIdx: number,
  ): Promise<Buffer | null> {
    const cached = state.blocks.get(blockIdx);
    if (cached) {
      // Refresh LRU position
      state.blocks.delete(blockIdx);
      state.blocks.set(blockIdx, cached);
      return Promise.resolve(cached);
    }

    const existing = state.inFlightBlocks.get(blockIdx);
    if (existing) return existing;

    const totalSize = meta.totalSize!;
    const start = blockIdx * BLOCK_SIZE;
    if (start >= totalSize) return Promise.resolve(null);
    const end = Math.min(start + BLOCK_SIZE - 1, totalSize - 1);
    const expectedLen = end - start + 1;
    const signal = state.abortController.signal;

    const task = (async (): Promise<Buffer | null> => {
      try {
        const { res } = await this.openUpstreamRange(
          meta.finalUrl,
          `bytes=${start}-${end}`,
          signal,
        );
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          res.resume();
          return null;
        }
        const buf = await this.readStreamToBuffer(res, expectedLen);
        this.storeBlock(state, blockIdx, buf);
        return buf;
      } catch {
        return null;
      } finally {
        state.inFlightBlocks.delete(blockIdx);
      }
    })();

    state.inFlightBlocks.set(blockIdx, task);
    return task;
  }

  private triggerReadahead(state: ActiveStreamState, meta: StreamMetadata, fromBlock: number): void {
    if (!meta.totalSize) return;
    const totalBlocks = Math.ceil(meta.totalSize / BLOCK_SIZE);
    for (let offset = 1; offset <= READAHEAD_BLOCKS; offset++) {
      const idx = fromBlock + offset;
      if (idx >= totalBlocks) break;
      if (!state.blocks.has(idx) && !state.inFlightBlocks.has(idx)) {
        void this.fetchBlock(state, meta, idx);
      }
    }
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

    const meta = await this.ensureMetadata(state);
    if (!meta) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Failed to resolve upstream stream');
      return;
    }

    // Fallback: non-Range or playlist stream -> pipe directly from resolved finalUrl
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

    // Fast path: serve MKV Cues / Tail seeks directly from our prefetched 512 KiB tail buffer in <1 ms!
    if (
      state.tailBuffer &&
      state.tailStart >= 0 &&
      start >= state.tailStart &&
      end < state.tailStart + state.tailBuffer.byteLength
    ) {
      const sliceStart = start - state.tailStart;
      const sliceEnd = sliceStart + length;
      res.end(state.tailBuffer.subarray(sliceStart, sliceEnd));
      return;
    }

    // If tail prefetch is still in-flight and this request falls inside the tail window, await it!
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

    let cursor = start;
    while (cursor <= end && !clientClosed && !res.destroyed) {
      const blockIdx = Math.floor(cursor / BLOCK_SIZE);
      const blockOffset = cursor - blockIdx * BLOCK_SIZE;

      // Kick off 4-connection parallel striped read-ahead behind the read cursor
      this.triggerReadahead(state, meta, blockIdx);

      const block = await this.fetchBlock(state, meta, blockIdx);
      if (!block || clientClosed || res.destroyed) {
        if (!res.writableEnded) res.destroy();
        return;
      }

      const remaining = end - cursor + 1;
      const available = block.byteLength - blockOffset;
      if (available <= 0) {
        if (!res.writableEnded) res.destroy();
        return;
      }

      const take = Math.min(remaining, available);
      const chunk = block.subarray(blockOffset, blockOffset + take);
      const ok = res.write(chunk);
      cursor += take;

      if (!ok && cursor <= end && !clientClosed && !res.destroyed) {
        await new Promise<void>((resolve) => {
          const onDrain = () => {
            res.removeListener('close', onClose);
            resolve();
          };
          const onClose = () => {
            res.removeListener('drain', onDrain);
            clientClosed = true;
            resolve();
          };
          res.once('drain', onDrain);
          res.once('close', onClose);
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
      upRes.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) res.end();
    }
  }
}
