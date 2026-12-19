import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { createSafeIpv4Lookup, validateOutboundHttpUrl } from './safeNet';

const safeResolverLookup = createSafeIpv4Lookup(false) as unknown as LookupFunction;

export interface ResolvedStreamEntry {
  rawUrl: string;
  finalUrl: string;
  resolvedAt: number;
  bytesWarmed: number;
}

const DEFAULT_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes (TorBox CDN links stay valid up to ~3h)
const DEFAULT_WARM_BYTES = 128 * 1024; // 128 KiB: enough to resolve 302s, warm TLS + MKV header
const MAX_CACHE_ENTRIES = 64;
const MAX_REDIRECTS = 6;

interface SharedResolveTask {
  promise: Promise<ResolvedStreamEntry | null>;
  controller: AbortController;
  activeCallers: number;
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
  private readonly inFlight = new Map<string, SharedResolveTask>();
  private backgroundAbort = new AbortController();
  private readonly httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 6,
    family: 4,
    lookup: safeResolverLookup,
  });
  private readonly httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 6,
    family: 4,
    lookup: safeResolverLookup,
  });

  constructor(private readonly ttlMs = DEFAULT_CACHE_TTL_MS) {}

  /**
   * Synchronous O(1) lookup used by MpvController right before `loadfile`.
   */
  getCachedFinalUrl(rawUrl: string): string | null {
    if (!rawUrl || !validateOutboundHttpUrl(rawUrl)) return null;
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
    if (!rawUrl || !finalUrl) return;
    if (!validateOutboundHttpUrl(rawUrl) || !validateOutboundHttpUrl(finalUrl)) return;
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
    for (const entry of this.inFlight.values()) {
      entry.controller.abort();
    }
    this.inFlight.clear();
  }

  dispose(): void {
    this.abortBackgroundWork();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  private async warmOnceSafe(
    urlStr: string,
    maxBytes: number,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ finalUrl: string; bytesWarmed: number } | null> {
    if (signal.aborted) return null;

    const reqController = new AbortController();
    const onAbort = () => reqController.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => reqController.abort(), timeoutMs);

    const requestOneHop = (
      parsed: URL,
    ): Promise<
      | { kind: 'redirect'; nextUrl: string }
      | { kind: 'ok'; finalUrl: string; bytesWarmed: number }
      | null
    > =>
      new Promise((resolve) => {
        if (reqController.signal.aborted) {
          resolve(null);
          return;
        }
        const isHttps = parsed.protocol === 'https:';
        const mod = isHttps ? https : http;
        const agent = isHttps ? this.httpsAgent : this.httpAgent;
        let settled = false;
        let req: http.ClientRequest | null = null;
        const finish = (
          val:
            | { kind: 'redirect'; nextUrl: string }
            | { kind: 'ok'; finalUrl: string; bytesWarmed: number }
            | null,
        ) => {
          if (settled) return;
          settled = true;
          reqController.signal.removeEventListener('abort', onHopAbort);
          resolve(val);
        };
        const onHopAbort = () => {
          req?.destroy();
          finish(null);
        };
        reqController.signal.addEventListener('abort', onHopAbort, { once: true });

        try {
          req = mod.request(
            parsed,
            {
              method: 'GET',
              agent,
              timeout: timeoutMs,
              headers: {
                Range: `bytes=0-${maxBytes - 1}`,
                'User-Agent': 'StremioEnhanced/1.6',
                Accept: '*/*',
              },
            },
            (res) => {
              const status = res.statusCode ?? 0;
              if (
                status === 301 ||
                status === 302 ||
                status === 303 ||
                status === 307 ||
                status === 308
              ) {
                const location = res.headers.location;
                res.resume();
                if (!location) {
                  finish(null);
                  return;
                }
                try {
                  finish({ kind: 'redirect', nextUrl: new URL(location, parsed).toString() });
                } catch {
                  finish(null);
                }
                return;
              }

              if (status < 200 || status >= 300) {
                res.resume();
                finish(null);
                return;
              }

              let bytesWarmed = 0;
              res.on('data', (chunk: Buffer) => {
                if (settled) return;
                bytesWarmed += chunk.byteLength;
                if (bytesWarmed >= maxBytes) {
                  res.destroy();
                  finish({
                    kind: 'ok',
                    finalUrl: parsed.toString(),
                    bytesWarmed: maxBytes,
                  });
                }
              });
              res.on('end', () => {
                finish({
                  kind: 'ok',
                  finalUrl: parsed.toString(),
                  bytesWarmed: Math.min(bytesWarmed, maxBytes),
                });
              });
              res.on('error', () => finish(null));
              res.on('close', () => {
                if (!settled) {
                  finish(
                    bytesWarmed > 0
                      ? { kind: 'ok', finalUrl: parsed.toString(), bytesWarmed: Math.min(bytesWarmed, maxBytes) }
                      : null,
                  );
                }
              });
            },
          );
          req.on('timeout', () => {
            req?.destroy();
            finish(null);
          });
          req.on('error', () => finish(null));
          req.end();
        } catch {
          finish(null);
        }
      });

    try {
      let currentUrl = urlStr;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (reqController.signal.aborted) return null;
        const parsed = validateOutboundHttpUrl(currentUrl);
        if (!parsed) return null;

        const hopResult = await requestOneHop(parsed);
        if (!hopResult) return null;
        if (hopResult.kind === 'redirect') {
          if (hop === MAX_REDIRECTS) return null;
          currentUrl = hopResult.nextUrl;
          continue;
        }
        return {
          finalUrl: hopResult.finalUrl,
          bytesWarmed: hopResult.bytesWarmed,
        };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Follows HTTP redirects for a remote stream URL (re-validating every redirect hop)
   * and reads a small opening byte range so TorBox/Debrid generates the CDN link and
   * warms the edge server before Play is clicked.
   * Ref-counts concurrent callers so one caller aborting never aborts another active caller.
   */
  async resolveAndWarm(
    rawUrl: string,
    options?: {
      maxBytes?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<ResolvedStreamEntry | null> {
    if (!rawUrl || !validateOutboundHttpUrl(rawUrl)) return null;

    const cachedFinal = this.getCachedFinalUrl(rawUrl);
    if (cachedFinal) {
      return this.cache.get(rawUrl) ?? null;
    }

    const bgSignal = this.backgroundAbort.signal;
    if (bgSignal.aborted || options?.signal?.aborted) {
      return null;
    }

    const attachCaller = (shared: SharedResolveTask): Promise<ResolvedStreamEntry | null> => {
      shared.activeCallers++;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (val: ResolvedStreamEntry | null) => {
          if (settled) return;
          settled = true;
          options?.signal?.removeEventListener('abort', onCallerAbort);
          resolve(val);
        };
        const onCallerAbort = () => {
          shared.activeCallers = Math.max(0, shared.activeCallers - 1);
          if (shared.activeCallers === 0) {
            if (this.inFlight.get(rawUrl) === shared) {
              this.inFlight.delete(rawUrl);
            }
            shared.controller.abort();
          }
          finish(null);
        };
        if (options?.signal?.aborted) {
          onCallerAbort();
          return;
        }
        options?.signal?.addEventListener('abort', onCallerAbort, { once: true });
        void shared.promise.then(finish, () => finish(null));
      });
    };

    const existing = this.inFlight.get(rawUrl);
    if (existing) {
      return attachCaller(existing);
    }

    const maxBytes = Math.max(4096, options?.maxBytes ?? DEFAULT_WARM_BYTES);
    const timeoutMs = options?.timeoutMs ?? 6000;
    const sharedController = new AbortController();
    const onBgAbort = () => sharedController.abort();
    bgSignal.addEventListener('abort', onBgAbort, { once: true });

    const work = (async (): Promise<ResolvedStreamEntry | null> => {
      try {
        const result = await this.warmOnceSafe(rawUrl, maxBytes, timeoutMs, sharedController.signal);
        if (!result || sharedController.signal.aborted) return null;
        const entry: ResolvedStreamEntry = {
          rawUrl,
          finalUrl: result.finalUrl,
          resolvedAt: Date.now(),
          bytesWarmed: result.bytesWarmed,
        };
        this.putCache(entry);
        return entry;
      } catch {
        return null;
      } finally {
        bgSignal.removeEventListener('abort', onBgAbort);
        if (this.inFlight.get(rawUrl)?.controller === sharedController) {
          this.inFlight.delete(rawUrl);
        }
      }
    })();

    const shared: SharedResolveTask = {
      promise: work,
      controller: sharedController,
      activeCallers: 0,
    };
    this.inFlight.set(rawUrl, shared);
    return attachCaller(shared);
  }

  private putCache(entry: ResolvedStreamEntry): void {
    this.cache.delete(entry.rawUrl);
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(entry.rawUrl, entry);
  }
}
