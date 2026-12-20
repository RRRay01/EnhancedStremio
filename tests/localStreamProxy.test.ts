import http, { type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeDirectSeekBurstEnd,
  computeTailPrefetchBytes,
  LocalStreamProxy,
  parseRetryAfterMs,
  PROXY_BLOCK_SIZE,
  PROXY_TAIL_PREFETCH_BYTES,
  PROXY_TAIL_PREFETCH_MEDIUM_BYTES,
  PROXY_TAIL_PREFETCH_SMALL_BYTES,
  shouldPreemptStaleBlock,
} from '../src/main/localStreamProxy';
import { SeekCoalescer } from '../src/main/mpvController';

interface MockUpstream {
  server: Server;
  baseUrl: string;
  redirectHits: number;
  cdnRangeHits: number;
  connectionCount: number;
  requestedRanges: string[];
  close: () => Promise<void>;
}

async function createMockUpstream(payload: Buffer, supportRanges = true): Promise<MockUpstream> {
  let redirectHits = 0;
  let cdnRangeHits = 0;
  let connectionCount = 0;
  const requestedRanges: string[] = [];

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/resolve/ep1') {
      redirectHits++;
      res.writeHead(302, { Location: '/cdn/ep1.mkv' });
      res.end();
      return;
    }

    if (url === '/cdn/ep1.mkv') {
      cdnRangeHits++;
      const range = req.headers.range;
      if (typeof range === 'string') requestedRanges.push(range);
      if (supportRanges && range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), payload.byteLength - 1) : payload.byteLength - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/x-matroska',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
          'Content-Length': String(slice.byteLength),
        });
        res.end(slice);
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'video/x-matroska',
        'Content-Length': String(payload.byteLength),
      });
      res.end(payload);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.on('connection', () => {
    connectionCount++;
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    get redirectHits() {
      return redirectHits;
    },
    get cdnRangeHits() {
      return cdnRangeHits;
    },
    get connectionCount() {
      return connectionCount;
    },
    get requestedRanges() {
      return requestedRanges;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('LocalStreamProxy', () => {
  const disposables: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()?.();
    }
  });

  it('rejects localhost and HLS playlist URLs by default', async () => {
    const proxy = new LocalStreamProxy();
    await proxy.start();
    disposables.push(() => proxy.dispose());

    expect(proxy.canProxyUrl('http://127.0.0.1:11470/hash/0')).toBe(false);
    expect(proxy.canProxyUrl('http://localhost:11470/hlsv2/id/master.m3u8')).toBe(false);
    expect(proxy.canProxyUrl('https://cdn.example.com/live/stream.m3u8')).toBe(false);
    expect(proxy.canProxyUrl('https://torrentio.strem.fun/resolve/torbox/abc')).toBe(true);
  });

  it('resolves 302 redirects once, prefetches MKV tail into RAM, and serves multi-block reads accurately', async () => {
    // 5 MiB deterministic payload (spans 3 x 2 MiB blocks + 512 KiB tail)
    const size = 5 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1024) {
      payload.writeUInt32BE(i, i);
    }

    const upstream = await createMockUpstream(payload, true);
    disposables.push(() => upstream.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const rawUrl = `${upstream.baseUrl}/resolve/ep1`;
    const localUrl = proxy.registerStream(rawUrl, true);

    // 1) Open MKV header (first 64 KiB)
    const r1 = await fetch(localUrl, { headers: { Range: 'bytes=0-65535' } });
    expect(r1.status).toBe(206);
    const b1 = Buffer.from(await r1.arrayBuffer());
    expect(b1.equals(payload.subarray(0, 65536))).toBe(true);

    // 2) Seek to MKV Cues at end of file (last 128 KiB) -> served from prefetched tail
    const tailStart = size - 131072;
    const r2 = await fetch(localUrl, { headers: { Range: `bytes=${tailStart}-${size - 1}` } });
    expect(r2.status).toBe(206);
    const b2 = Buffer.from(await r2.arrayBuffer());
    expect(b2.equals(payload.subarray(tailStart, size))).toBe(true);

    // 3) Read across a 2 MiB block boundary (bytes 1.5 MiB -> 2.5 MiB)
    const crossStart = Math.floor(1.5 * 1024 * 1024);
    const crossEnd = Math.floor(2.5 * 1024 * 1024) - 1;
    const r3 = await fetch(localUrl, { headers: { Range: `bytes=${crossStart}-${crossEnd}` } });
    expect(r3.status).toBe(206);
    const b3 = Buffer.from(await r3.arrayBuffer());
    expect(b3.equals(payload.subarray(crossStart, crossEnd + 1))).toBe(true);

    // Critical invariant: addon 302 redirect endpoint was hit ONLY ONCE across all 3 requests!
    expect(upstream.redirectHits).toBe(1);
  });

  it('rejects requests with an invalid session token (403 Forbidden)', async () => {
    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    const port = await proxy.start();
    disposables.push(() => proxy.dispose());

    const res = await fetch(`http://127.0.0.1:${port}/s/deadbeef/s1`);
    expect(res.status).toBe(403);
  });

  it('falls back cleanly when upstream does not support Range requests', async () => {
    const payload = Buffer.from('hello-non-range-stream-content');
    const upstream = await createMockUpstream(payload, false);
    disposables.push(() => upstream.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const localUrl = proxy.registerStream(`${upstream.baseUrl}/resolve/ep1`, true);
    const res = await fetch(localUrl);
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(payload)).toBe(true);
    expect(upstream.redirectHits).toBe(1);
  });

  it('pre-warms Next Episode (Head + Tail) during active playback when allowDuringPlayback is true', async () => {
    const size = 3 * 1024 * 1024;
    const payload = Buffer.alloc(size, 0xab);
    const ep1Upstream = await createMockUpstream(payload, true);
    const ep2Upstream = await createMockUpstream(payload, true);
    disposables.push(() => ep1Upstream.close(), () => ep2Upstream.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    // Episode 1 is actively playing
    proxy.registerStream(`${ep1Upstream.baseUrl}/resolve/ep1`, true);

    // Passive prewarm without allowDuringPlayback is skipped while Ep 1 is active
    const skipped = await proxy.prewarmUrl(`${ep2Upstream.baseUrl}/resolve/ep1`);
    expect(skipped.ok).toBe(false);

    // Next Episode prewarm with allowDuringPlayback=true + prefetchBlocks=2 succeeds
    const warmed = await proxy.prewarmUrl(`${ep2Upstream.baseUrl}/resolve/ep1`, {
      allowDuringPlayback: true,
      prefetchBlocks: 2,
    });
    expect(warmed.ok).toBe(true);
    expect(warmed.bytesWarmed).toBe(2 * PROXY_BLOCK_SIZE + PROXY_TAIL_PREFETCH_SMALL_BYTES);
    expect(ep2Upstream.redirectHits).toBe(1);
  });

  it('reuses keep-alive upstream TCP sockets and serves mid-block seeks via direct-offset burst without discarding leading bytes', async () => {
    // 12 MiB payload (24 x 512 KiB blocks) so far seeks land well outside initial read-ahead
    const size = 12 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) {
      payload.writeUInt32BE(i, i);
    }

    const upstream = await createMockUpstream(payload, true);
    disposables.push(() => upstream.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const localUrl = proxy.registerStream(`${upstream.baseUrl}/resolve/ep1`, true);

    // 1) Initial opening read (warms TCP sockets + Block 0 + Tail)
    const r0 = await fetch(localUrl, { headers: { Range: 'bytes=0-32767' } });
    expect(r0.status).toBe(206);
    expect(Buffer.from(await r0.arrayBuffer()).equals(payload.subarray(0, 32768))).toBe(true);

    // 2) Far mid-block seek: 400 KiB inside Block 16 across into Block 17
    const seekStart = 16 * PROXY_BLOCK_SIZE + 400 * 1024;
    const seekEnd = 17 * PROXY_BLOCK_SIZE + 64 * 1024 - 1;
    const rSeek = await fetch(localUrl, {
      headers: { Range: `bytes=${seekStart}-${seekEnd}` },
    });
    expect(rSeek.status).toBe(206);
    const seekBuf = Buffer.from(await rSeek.arrayBuffer());
    expect(seekBuf.equals(payload.subarray(seekStart, seekEnd + 1))).toBe(true);

    // Direct-offset seek burst must request starting at exact `seekStart` (not blockStart!)
    expect(upstream.requestedRanges.some((r) => r.startsWith(`bytes=${seekStart}-`))).toBe(true);

    // Keep-alive socket preservation: total TCP connections must be strictly fewer than total Range fetches!
    expect(upstream.cdnRangeHits).toBeGreaterThan(upstream.connectionCount);
  });

  it('preempts stale in-flight read-ahead blocks while always preserving Block 0 and active window', () => {
    expect(shouldPreemptStaleBlock(0, 50, 6)).toBe(false);
    expect(shouldPreemptStaleBlock(49, 50, 6)).toBe(false);
    expect(shouldPreemptStaleBlock(50, 50, 6)).toBe(false);
    expect(shouldPreemptStaleBlock(56, 50, 6)).toBe(false);
    expect(shouldPreemptStaleBlock(48, 50, 6)).toBe(true);
    expect(shouldPreemptStaleBlock(57, 50, 6)).toBe(true);
    expect(shouldPreemptStaleBlock(5, 50, 6)).toBe(true);

    // Direct-offset burst triggers only at >= 32 KiB into a block
    expect(computeDirectSeekBurstEnd(10 * PROXY_BLOCK_SIZE + 16 * 1024, 12 * PROXY_BLOCK_SIZE, 20 * PROXY_BLOCK_SIZE)).toBeNull();
    expect(computeDirectSeekBurstEnd(10 * PROXY_BLOCK_SIZE + 128 * 1024, 12 * PROXY_BLOCK_SIZE, 20 * PROXY_BLOCK_SIZE)).toBe(
      11 * PROXY_BLOCK_SIZE - 1,
    );
  });

  it('coalesces rapid scrub-bar drags with 0 ms leading dispatch and trailing final target', async () => {
    const dispatched: number[] = [];
    const coalescer = new SeekCoalescer((t) => dispatched.push(t), 25);

    const t0 = 10_000;
    // Leading click executes immediately
    coalescer.schedule(120, t0);
    expect(dispatched).toEqual([120]);

    // Rapid slider drag fires 4 intermediate targets within 15 ms -> coalesced to final target (260)
    coalescer.schedule(150, t0 + 4);
    coalescer.schedule(190, t0 + 8);
    coalescer.schedule(225, t0 + 12);
    coalescer.schedule(260, t0 + 16);
    expect(dispatched).toEqual([120]);

    await new Promise((r) => setTimeout(r, 45));
    expect(dispatched).toEqual([120, 260]);
    coalescer.cancel();
  });

  it('returns 302 redirect to rawUrl instead of 502 when upstream metadata fails', async () => {
    const failingServer = http.createServer((_req, res) => {
      res.writeHead(503);
      res.end('Temporarily unavailable');
    });
    await new Promise<void>((resolve) => failingServer.listen(0, '127.0.0.1', resolve));
    const addr = failingServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    disposables.push(() => new Promise<void>((resolve) => failingServer.close(() => resolve())));

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const rawUrl = `http://127.0.0.1:${port}/failing.mkv`;
    const localUrl = proxy.registerStream(rawUrl, true);
    const res = await fetch(localUrl, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(rawUrl);
  });

  it('preserves an in-flight prewarm for the starting playback URL when abortBackgroundPrewarms(exceptRawUrl) is called', async () => {
    const size = 2 * 1024 * 1024;
    const payload = Buffer.alloc(size, 0xcd);
    const upstreamA = await createMockUpstream(payload, true);
    const upstreamB = await createMockUpstream(payload, true);
    disposables.push(() => upstreamA.close(), () => upstreamB.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const urlA = `${upstreamA.baseUrl}/resolve/ep1`;
    const urlB = `${upstreamB.baseUrl}/resolve/ep1`;

    // User clicks Play on A (which starts prewarm), while B was prewarmed in background
    await proxy.prewarmUrl(urlA);
    await proxy.prewarmUrl(urlB);
    expect(upstreamA.redirectHits).toBe(1);

    // Playback starts on urlA -> abortBackgroundPrewarms(urlA) keeps urlA's resolved state alive
    proxy.abortBackgroundPrewarms(urlA);
    const localUrl = proxy.registerStream(urlA, true);
    const res = await fetch(localUrl, { headers: { Range: 'bytes=0-16383' } });
    expect(res.status).toBe(206);
    expect(Buffer.from(await res.arrayBuffer()).equals(payload.subarray(0, 16384))).toBe(true);
    // Still only 1 redirect hit on urlA — never aborted & re-requested!
    expect(upstreamA.redirectHits).toBe(1);
  });

  it('falls back cleanly to pipeDirect when an upstream caps 206 responses smaller than PROXY_BLOCK_SIZE', async () => {
    const size = 2 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4) payload.writeUInt32BE(i, i);

    const cappedMax = 128 * 1024; // 128 KiB cap (< 512 KiB PROXY_BLOCK_SIZE)
    const server = http.createServer((req, res) => {
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
      const start = m ? Number(m[1]) : 0;
      const reqEnd = m && m[2] ? Number(m[2]) : size - 1;
      const cappedEnd = Math.min(reqEnd, start + cappedMax - 1, size - 1);
      const slice = payload.subarray(start, cappedEnd + 1);
      res.writeHead(206, {
        'Content-Type': 'video/x-matroska',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${cappedEnd}/${size}`,
        'Content-Length': String(slice.byteLength),
      });
      res.end(slice);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    disposables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const localUrl = proxy.registerStream(`http://127.0.0.1:${port}/capped.mkv`, true);
    const res = await fetch(localUrl, { headers: { Range: 'bytes=0-65535' } });
    expect(res.status).toBe(206);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(payload.subarray(0, 65536))).toBe(true);
  });

  it('never duplicates bytes when a mid-block direct seek burst drops partway through', async () => {
    const size = 10 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4) payload.writeUInt32BE(i, i);

    const seekStart = 12 * PROXY_BLOCK_SIZE + 256 * 1024; // mid-block offset (>= 32 KiB)
    const seekEnd = 13 * PROXY_BLOCK_SIZE - 1; // 256 KiB total burst
    let droppedDirectBurstOnce = false;

    const server = http.createServer((req, res) => {
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      const slice = payload.subarray(start, end + 1);

      res.writeHead(206, {
        'Content-Type': 'video/x-matroska',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(slice.byteLength),
      });

      // Simulate an upstream connection reset halfway through the direct seek burst
      if (start === seekStart && !droppedDirectBurstOnce) {
        droppedDirectBurstOnce = true;
        res.write(slice.subarray(0, 64 * 1024));
        setTimeout(() => res.destroy(), 15);
        return;
      }
      res.end(slice);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    disposables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const localUrl = proxy.registerStream(`http://127.0.0.1:${port}/burst-drop.mkv`, true);
    const r0 = await fetch(localUrl, { headers: { Range: 'bytes=0-16383' } });
    expect(r0.status).toBe(206);
    await r0.arrayBuffer();

    const rSeek = await fetch(localUrl, {
      headers: { Range: `bytes=${seekStart}-${seekEnd}` },
    });
    expect(rSeek.status).toBe(206);
    const body = Buffer.from(await rSeek.arrayBuffer());
    expect(droppedDirectBurstOnce).toBe(true);
    expect(body.byteLength).toBe(seekEnd - seekStart + 1);
    expect(body.equals(payload.subarray(seekStart, seekEnd + 1))).toBe(true);
  });

  it('parses Retry-After seconds, HTTP dates, and exponential backoff safely', () => {
    const now = 1_700_000_000_000;
    expect(parseRetryAfterMs('3', 0, now)).toBe(3000);
    expect(parseRetryAfterMs('0.2', 0, now)).toBe(1000); // clamped to >= 1000ms
    expect(parseRetryAfterMs('60', 0, now)).toBe(15_000); // clamped to <= 15000ms
    expect(parseRetryAfterMs(new Date(now + 4000).toUTCString(), 0, now)).toBe(4000);
    expect(parseRetryAfterMs(undefined, 0, now)).toBe(1200);
    expect(parseRetryAfterMs(undefined, 1, now)).toBe(2400);
    expect(parseRetryAfterMs(undefined, 2, now)).toBe(4800);
  });

  it('streams long sequential reads in coalesced 8 MiB windows (dramatically reducing CDN HTTP requests) while keeping RAM cache hot', async () => {
    const size = 16 * 1024 * 1024; // 16 MiB = 32 x 512 KiB blocks
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) {
      payload.writeUInt32BE(i, i);
    }

    const upstream = await createMockUpstream(payload, true);
    disposables.push(() => upstream.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const localUrl = proxy.registerStream(`${upstream.baseUrl}/resolve/ep1`, true);
    const res = await fetch(localUrl, { headers: { Range: 'bytes=0-' } });
    expect(res.status).toBe(206);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.byteLength).toBe(size);
    expect(body.equals(payload)).toBe(true);

    // Previously 16 MiB fired 32+ separate 512 KiB requests; with 8 MiB sequential windows it must be <= 8 total!
    expect(upstream.cdnRangeHits).toBeLessThanOrEqual(8);

    // Backward scrub into recently streamed region must hit RAM cache with 0 additional upstream requests!
    const hitsBeforeScrub = upstream.cdnRangeHits;
    const scrubStart = 6 * 1024 * 1024;
    const scrubEnd = scrubStart + 256 * 1024 - 1;
    const scrubRes = await fetch(localUrl, {
      headers: { Range: `bytes=${scrubStart}-${scrubEnd}` },
    });
    expect(scrubRes.status).toBe(206);
    const scrubBuf = Buffer.from(await scrubRes.arrayBuffer());
    expect(scrubBuf.equals(payload.subarray(scrubStart, scrubEnd + 1))).toBe(true);
    expect(upstream.cdnRangeHits).toBe(hitsBeforeScrub);
  });

  it('recovers cleanly from mid-stream HTTP 429 rate limits using Retry-After without dropping or duplicating bytes', async () => {
    const size = 10 * 1024 * 1024; // 10 MiB
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) {
      payload.writeUInt32BE(i, i);
    }

    let rateLimitHits = 0;
    const server = http.createServer((req, res) => {
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;

      // Inject 2 consecutive HTTP 429 responses mid-stream (at >= 1.5 MiB)
      if (start >= 3 * PROXY_BLOCK_SIZE && rateLimitHits < 2) {
        rateLimitHits++;
        res.writeHead(429, { 'Retry-After': '1' });
        res.end('Too Many Requests');
        return;
      }

      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'video/x-matroska',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(slice.byteLength),
      });
      res.end(slice);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    disposables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const localUrl = proxy.registerStream(`http://127.0.0.1:${port}/rate-limited.mkv`, true);
    const res = await fetch(localUrl, { headers: { Range: 'bytes=0-' } });
    expect(res.status).toBe(206);
    const body = Buffer.from(await res.arrayBuffer());
    expect(rateLimitHits).toBe(2);
    expect(body.byteLength).toBe(size);
    expect(body.equals(payload)).toBe(true);
  });

  it('dynamically sizes tail prefetch (256 KiB MKV < 2 GiB, 512 KiB MP4/2-4 GiB, 1 MiB >= 4 GiB)', () => {
    expect(computeTailPrefetchBytes(500 * 1024 * 1024, 'https://cdn.example/ep.mkv video/x-matroska')).toBe(
      PROXY_TAIL_PREFETCH_SMALL_BYTES,
    );
    expect(computeTailPrefetchBytes(500 * 1024 * 1024, 'https://cdn.example/ep.mp4 video/mp4')).toBe(
      PROXY_TAIL_PREFETCH_MEDIUM_BYTES,
    );
    expect(computeTailPrefetchBytes(3 * 1024 * 1024 * 1024, 'https://cdn.example/movie.mkv')).toBe(
      PROXY_TAIL_PREFETCH_MEDIUM_BYTES,
    );
    expect(computeTailPrefetchBytes(8 * 1024 * 1024 * 1024, 'https://cdn.example/remux.mkv')).toBe(
      PROXY_TAIL_PREFETCH_BYTES,
    );
  });

  it('streams long unaligned resume/seek ranges in ONE continuous request (no double-TTFB burst) and skips speculative Blocks 1..2 on resume', async () => {
    // 10 MiB deterministic payload
    const size = 10 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) {
      payload.writeUInt32BE(i, i);
    }

    const upstream = await createMockUpstream(payload, true);
    disposables.push(() => upstream.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    // Register with hasStartOffset=true (simulating Continue Watching `start=+363s`)
    const localUrl = proxy.registerStream(`${upstream.baseUrl}/resolve/ep1`, true, {
      hasStartOffset: true,
    });

    // 1) Read opening header (first 32 KiB)
    const r0 = await fetch(localUrl, { headers: { Range: 'bytes=0-32767' } });
    expect(r0.status).toBe(206);
    expect(Buffer.from(await r0.arrayBuffer()).equals(payload.subarray(0, 32768))).toBe(true);

    // Wait briefly so ensureMetadata + tail finish; verify Blocks 1 & 2 were NOT speculatively fetched
    await new Promise((r) => setTimeout(r, 80));
    expect(upstream.requestedRanges.some((r) => r.startsWith(`bytes=${PROXY_BLOCK_SIZE}-`))).toBe(false);
    expect(upstream.requestedRanges.some((r) => r.startsWith(`bytes=${2 * PROXY_BLOCK_SIZE}-`))).toBe(false);

    // 2) Long open-ended unaligned seek (like libmpv jumping to start=+363s -> Range: bytes=4390912-)
    const seekStart = 8 * PROXY_BLOCK_SIZE + 200 * 1024;
    const rangesBeforeSeek = upstream.requestedRanges.length;
    const rSeek = await fetch(localUrl, { headers: { Range: `bytes=${seekStart}-` } });
    expect(rSeek.status).toBe(206);
    const seekBuf = Buffer.from(await rSeek.arrayBuffer());
    expect(seekBuf.equals(payload.subarray(seekStart))).toBe(true);

    // All remaining ~5.8 MiB must have been fetched in ONE single upstream range starting at exact `seekStart`!
    const seekRanges = upstream.requestedRanges.slice(rangesBeforeSeek);
    expect(seekRanges).toEqual([`bytes=${seekStart}-${size - 1}`]);
  });

  it('serves /h/<hashToken> bounded head/tail reads from shared RAM cache with 1 total redirect and rejects unbounded full-file reads', async () => {
    const size = 4 * 1024 * 1024;
    const payload = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1024) {
      payload.writeUInt32BE(i, i);
    }

    const upstream = await createMockUpstream(payload, true);
    disposables.push(() => upstream.close());

    const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
    await proxy.start();
    disposables.push(() => proxy.dispose());

    const rawUrl = `${upstream.baseUrl}/resolve/ep1`;
    const hashUrl = proxy.registerHashProxyUrl(rawUrl);
    expect(hashUrl).toBeTruthy();
    expect(hashUrl).toMatch(/\/h\/[a-f0-9]+\/s\d+\/media\.mkv$/);

    // Also register active playback URL on the same rawUrl
    const playUrl = proxy.registerStream(rawUrl, true);
    expect(playUrl).toMatch(/\/s\/[a-f0-9]+\/s\d+$/);

    // Unbounded GET on /h/ must be rejected with 403
    const fullRes = await fetch(hashUrl!);
    expect(fullRes.status).toBe(403);

    // Bounded head & tail reads (like opensubHash: first 64 KiB + last 64 KiB) succeed from shared cache
    const headRes = await fetch(hashUrl!, { headers: { Range: 'bytes=0-65535' } });
    expect(headRes.status).toBe(206);
    expect(Buffer.from(await headRes.arrayBuffer()).equals(payload.subarray(0, 65536))).toBe(true);

    const tailRes = await fetch(hashUrl!, {
      headers: { Range: `bytes=${size - 65536}-${size - 1}` },
    });
    expect(tailRes.status).toBe(206);
    expect(Buffer.from(await tailRes.arrayBuffer()).equals(payload.subarray(size - 65536))).toBe(true);

    // Playback read on /s/ also hits the exact same resolved stream
    const playRes = await fetch(playUrl, { headers: { Range: 'bytes=0-16383' } });
    expect(playRes.status).toBe(206);
    expect(Buffer.from(await playRes.arrayBuffer()).equals(payload.subarray(0, 16384))).toBe(true);

    // Critical invariant: ONLY ONE 302 redirect across both hash proxy AND playback proxy!
    expect(upstream.redirectHits).toBe(1);
  });
});
