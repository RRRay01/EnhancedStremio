import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamUrlResolver } from '../src/main/streamUrlResolver';

function makeChunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
  });
}

describe('StreamUrlResolver', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves redirected Debrid URLs, caps warmed bytes, and caches final URL synchronously', async () => {
    const rawUrl = 'https://addon.example.com/torbox/resolve/ep1';
    const finalUrl = 'https://cdn-eu.torbox.app/storage/ep1.mkv?token=abc';

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const body = makeChunkedStream([
        new Uint8Array(64 * 1024),
        new Uint8Array(64 * 1024),
        new Uint8Array(64 * 1024),
      ]);
      const res = new Response(body, { status: 206 });
      Object.defineProperty(res, 'url', { value: finalUrl });
      return res;
    });

    const resolver = new StreamUrlResolver(60_000);
    expect(resolver.getCachedFinalUrl(rawUrl)).toBeNull();

    const entry = await resolver.resolveAndWarm(rawUrl, { maxBytes: 128 * 1024 });
    expect(entry).not.toBeNull();
    expect(entry?.finalUrl).toBe(finalUrl);
    expect(entry?.bytesWarmed).toBe(128 * 1024);
    expect(resolver.getCachedFinalUrl(rawUrl)).toBe(finalUrl);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call hits cache without another network request
    const cachedEntry = await resolver.resolveAndWarm(rawUrl);
    expect(cachedEntry?.finalUrl).toBe(finalUrl);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ignores localhost URLs (does not cache local streaming server URLs)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const resolver = new StreamUrlResolver();
    const res = await resolver.resolveAndWarm('http://127.0.0.1:11470/hash/0');
    expect(res).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent resolves for the same URL', async () => {
    const rawUrl = 'https://addon.example.com/torbox/ep2';
    const finalUrl = 'https://cdn-eu.torbox.app/storage/ep2.mkv';

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      const res = new Response(makeChunkedStream([new Uint8Array(8192)]), { status: 206 });
      Object.defineProperty(res, 'url', { value: finalUrl });
      return res;
    });

    const resolver = new StreamUrlResolver();
    const [a, b] = await Promise.all([
      resolver.resolveAndWarm(rawUrl, { maxBytes: 8192 }),
      resolver.resolveAndWarm(rawUrl, { maxBytes: 8192 }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a?.finalUrl).toBe(finalUrl);
    expect(b?.finalUrl).toBe(finalUrl);
  });

  it('aborts in-flight background warms when abortBackgroundWork() is called', async () => {
    const rawUrl = 'https://addon.example.com/torbox/slow';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const resolver = new StreamUrlResolver();
    const pending = resolver.resolveAndWarm(rawUrl);
    resolver.abortBackgroundWork();
    const result = await pending;

    expect(result).toBeNull();
    expect(resolver.getCachedFinalUrl(rawUrl)).toBeNull();
  });

  it('expires cached entries after TTL', async () => {
    const rawUrl = 'https://addon.example.com/torbox/ttl';
    const finalUrl = 'https://cdn-eu.torbox.app/storage/ttl.mkv';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const res = new Response(makeChunkedStream([new Uint8Array(4096)]), { status: 206 });
      Object.defineProperty(res, 'url', { value: finalUrl });
      return res;
    });

    const resolver = new StreamUrlResolver(10);
    await resolver.resolveAndWarm(rawUrl, { maxBytes: 4096 });
    expect(resolver.getCachedFinalUrl(rawUrl)).toBe(finalUrl);

    await new Promise((r) => setTimeout(r, 25));
    expect(resolver.getCachedFinalUrl(rawUrl)).toBeNull();
  });
});
