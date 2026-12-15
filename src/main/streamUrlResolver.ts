export interface ResolvedStreamEntry {
  rawUrl: string;
  finalUrl: string;
  resolvedAt: number;
  bytesWarmed: number;
}

const DEFAULT_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes (TorBox CDN links stay valid up to ~3h)
const DEFAULT_WARM_BYTES = 128 * 1024; // 128 KiB: enough to resolve 302s, warm TLS + MKV header
const MAX_CACHE_ENTRIES = 64;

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

/**
 * Resolves Stremio addon / Debrid (e.g. TorBox) 302 redirect URLs in advance and warms
 * DNS + TLS + the first 128 KiB of the direct CDN stream, so clicking Play or Continue Watching
 * skips the 1-4s addon API + redirect cold start.
 *
 * Kept strictly in Main-Process memory (never persisted to disk).
 */
export class StreamUrlResolver {
  private readonly cache = new Map<string, ResolvedStreamEntry>();
  private readonly inFlight = new Map<string, Promise<ResolvedStreamEntry | null>>();
  private backgroundAbort = new AbortController();

  constructor(private readonly ttlMs = DEFAULT_CACHE_TTL_MS) {}

  /**
   * Synchronous O(1) lookup used by MpvController right before `loadfile`.
   */
  getCachedFinalUrl(rawUrl: string): string | null {
    if (!rawUrl || !isHttpUrl(rawUrl) || isLocalhostUrl(rawUrl)) return null;
    const entry = this.cache.get(rawUrl);
    if (!entry) return null;
    if (Date.now() - entry.resolvedAt > this.ttlMs) {
      this.cache.delete(rawUrl);
      return null;
    }
    return entry.finalUrl;
  }

  /**
   * Seeds an already-resolved final CDN URL (e.g. discovered during FastMediaProber
   * header probing) so subsequent playback skips the Debrid 302 redirect round-trip.
   */
  seedResolvedUrl(rawUrl: string, finalUrl: string, bytesWarmed = 0): void {
    if (!rawUrl || !finalUrl || !isHttpUrl(rawUrl) || !isHttpUrl(finalUrl)) return;
    if (isLocalhostUrl(rawUrl) || isLocalhostUrl(finalUrl)) return;
    this.putCache({
      rawUrl,
      finalUrl,
      resolvedAt: Date.now(),
      bytesWarmed,
    });
  }

  /**
   * Immediately cancels all in-flight background pre-warms so active playback gets
   * 100% of bandwidth and Debrid concurrent-request budget.
   */
  abortBackgroundWork(): void {
    this.backgroundAbort.abort();
    this.backgroundAbort = new AbortController();
    this.inFlight.clear();
  }

  /**
   * Follows HTTP redirects for a remote stream URL and reads a small opening byte range
   * so TorBox/Debrid generates the CDN link and warms the edge server before Play is clicked.
   */
  async resolveAndWarm(
    rawUrl: string,
    options?: {
      maxBytes?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<ResolvedStreamEntry | null> {
    if (!rawUrl || !isHttpUrl(rawUrl) || isLocalhostUrl(rawUrl)) return null;

    const cachedFinal = this.getCachedFinalUrl(rawUrl);
    if (cachedFinal) {
      return this.cache.get(rawUrl) ?? null;
    }

    const existing = this.inFlight.get(rawUrl);
    if (existing) return existing;

    const maxBytes = Math.max(4096, options?.maxBytes ?? DEFAULT_WARM_BYTES);
    const timeoutMs = options?.timeoutMs ?? 6000;
    const bgSignal = this.backgroundAbort.signal;

    let task!: Promise<ResolvedStreamEntry | null>;
    task = (async (): Promise<ResolvedStreamEntry | null> => {
      if (bgSignal.aborted || options?.signal?.aborted) {
        return null;
      }
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      bgSignal.addEventListener('abort', onExternalAbort, { once: true });
      options?.signal?.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(rawUrl, {
          method: 'GET',
          redirect: 'follow',
          headers: {
            Range: `bytes=0-${maxBytes - 1}`,
          },
          signal: controller.signal,
        });

        if (!res.ok && res.status !== 206) {
          try {
            await res.body?.cancel();
          } catch {
            // Ignore cancel error
          }
          return null;
        }

        const finalUrl = res.url && isHttpUrl(res.url) ? res.url : rawUrl;
        let bytesWarmed = 0;

        if (res.body) {
          const reader = res.body.getReader();
          try {
            while (bytesWarmed < maxBytes) {
              const { done, value } = await reader.read();
              if (done) break;
              bytesWarmed += value?.byteLength ?? 0;
            }
          } finally {
            try {
              await reader.cancel();
            } catch {
              // Ignore cancel error
            }
          }
        }

        const entry: ResolvedStreamEntry = {
          rawUrl,
          finalUrl,
          resolvedAt: Date.now(),
          bytesWarmed,
        };
        this.putCache(entry);
        return entry;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        bgSignal.removeEventListener('abort', onExternalAbort);
        options?.signal?.removeEventListener('abort', onExternalAbort);
        if (this.inFlight.get(rawUrl) === task) {
          this.inFlight.delete(rawUrl);
        }
      }
    })();

    this.inFlight.set(rawUrl, task);
    return task;
  }

  private putCache(entry: ResolvedStreamEntry): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(entry.rawUrl, entry);
  }
}
