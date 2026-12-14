import http, { type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStreamProxy } from '../src/main/localStreamProxy';

interface MockUpstream {
  server: Server;
  baseUrl: string;
  redirectHits: number;
  cdnRangeHits: number;
  close: () => Promise<void>;
}

async function createMockUpstream(payload: Buffer, supportRanges = true): Promise<MockUpstream> {
  let redirectHits = 0;
  let cdnRangeHits = 0;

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
    expect(warmed.bytesWarmed).toBe(2 * 1024 * 1024 + 512 * 1024);
    expect(ep2Upstream.redirectHits).toBe(1);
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
});
