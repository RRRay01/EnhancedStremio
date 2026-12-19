import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setAllowLoopbackForTests } from '../src/main/safeNet';
import { StreamUrlResolver } from '../src/main/streamUrlResolver';

async function startMockRedirectServer() {
  let resolveHits = 0;
  let cdnHits = 0;
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/resolve/slow')) {
      resolveHits++;
      // Keep connection hanging until aborted
      return;
    }
    if (url.startsWith('/resolve/')) {
      resolveHits++;
      const name = url.slice('/resolve/'.length);
      const delayMs = name === 'ep2' ? 30 : 0;
      const send = () => {
        res.writeHead(302, { Location: `/cdn/${name}.mkv?token=abc` });
        res.end();
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
      return;
    }
    if (url.startsWith('/cdn/')) {
      cdnHits++;
      const buf = Buffer.alloc(192 * 1024, 0x55);
      res.writeHead(206, {
        'Content-Length': String(buf.byteLength),
        'Content-Range': `bytes 0-${buf.byteLength - 1}/${buf.byteLength}`,
      });
      res.end(buf);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get resolveHits() {
      return resolveHits;
    },
    get cdnHits() {
      return cdnHits;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('StreamUrlResolver', () => {
  beforeEach(() => {
    setAllowLoopbackForTests(true);
  });

  afterEach(() => {
    setAllowLoopbackForTests(false);
  });

  it('resolves redirected Debrid URLs, caps warmed bytes, and caches final URL synchronously', async () => {
    const srv = await startMockRedirectServer();
    const resolver = new StreamUrlResolver(60_000);
    try {
      const rawUrl = `${srv.baseUrl}/resolve/ep1`;
      const finalUrl = `${srv.baseUrl}/cdn/ep1.mkv?token=abc`;

      expect(resolver.getCachedFinalUrl(rawUrl)).toBeNull();

      const entry = await resolver.resolveAndWarm(rawUrl, { maxBytes: 128 * 1024 });
      expect(entry).not.toBeNull();
      expect(entry?.finalUrl).toBe(finalUrl);
      expect(entry?.bytesWarmed).toBe(128 * 1024);
      expect(resolver.getCachedFinalUrl(rawUrl)).toBe(finalUrl);
      expect(srv.resolveHits).toBe(1);
      expect(srv.cdnHits).toBe(1);

      // Second call hits cache without another network request
      const cachedEntry = await resolver.resolveAndWarm(rawUrl);
      expect(cachedEntry?.finalUrl).toBe(finalUrl);
      expect(srv.resolveHits).toBe(1);
    } finally {
      resolver.dispose();
      await srv.close();
    }
  });

  it('blocks localhost URLs when loopback test override is off', async () => {
    setAllowLoopbackForTests(false);
    const resolver = new StreamUrlResolver();
    try {
      const res = await resolver.resolveAndWarm('http://127.0.0.1:11470/hash/0');
      expect(res).toBeNull();
    } finally {
      resolver.dispose();
    }
  });

  it('deduplicates concurrent resolves for the same URL', async () => {
    const srv = await startMockRedirectServer();
    const resolver = new StreamUrlResolver();
    try {
      const rawUrl = `${srv.baseUrl}/resolve/ep2`;
      const finalUrl = `${srv.baseUrl}/cdn/ep2.mkv?token=abc`;

      const [a, b] = await Promise.all([
        resolver.resolveAndWarm(rawUrl, { maxBytes: 8192 }),
        resolver.resolveAndWarm(rawUrl, { maxBytes: 8192 }),
      ]);

      expect(srv.resolveHits).toBe(1);
      expect(a?.finalUrl).toBe(finalUrl);
      expect(b?.finalUrl).toBe(finalUrl);
    } finally {
      resolver.dispose();
      await srv.close();
    }
  });

  it('aborts in-flight background warms when abortBackgroundWork() is called', async () => {
    const srv = await startMockRedirectServer();
    const resolver = new StreamUrlResolver();
    try {
      const rawUrl = `${srv.baseUrl}/resolve/slow`;
      const pending = resolver.resolveAndWarm(rawUrl);
      await new Promise((r) => setTimeout(r, 25));
      resolver.abortBackgroundWork();
      const result = await pending;

      expect(result).toBeNull();
      expect(resolver.getCachedFinalUrl(rawUrl)).toBeNull();
    } finally {
      resolver.dispose();
      await srv.close();
    }
  });

  it('expires cached entries after TTL', async () => {
    const srv = await startMockRedirectServer();
    const resolver = new StreamUrlResolver(20);
    try {
      const rawUrl = `${srv.baseUrl}/resolve/ttl`;
      const finalUrl = `${srv.baseUrl}/cdn/ttl.mkv?token=abc`;

      await resolver.resolveAndWarm(rawUrl, { maxBytes: 4096 });
      expect(resolver.getCachedFinalUrl(rawUrl)).toBe(finalUrl);

      await new Promise((r) => setTimeout(r, 35));
      expect(resolver.getCachedFinalUrl(rawUrl)).toBeNull();
    } finally {
      resolver.dispose();
      await srv.close();
    }
  });
});
