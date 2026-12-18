import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

const LOCAL_STREAMING_SERVER_PORT = '11470';
const LOCAL_STREAMING_SERVER_HOSTS = new Set(['127.0.0.1', 'localhost']);

let allowLoopbackForTests = false;

/**
 * Test-only opt-in allowing Vitest mock HTTP servers on `127.0.0.1` to be reached.
 * Strictly inert outside Vitest (`process.env.VITEST !== 'true'`).
 */
export function setAllowLoopbackForTests(enabled: boolean): void {
  allowLoopbackForTests = process.env.VITEST === 'true' && Boolean(enabled);
}

export function isLoopbackAllowedForTests(): boolean {
  return process.env.VITEST === 'true' && allowLoopbackForTests;
}

/**
 * Parses an IPv6 literal (compressed, expanded, or with embedded dotted-quad IPv4 tail)
 * into 8 exact 16-bit big-endian groups. Returns `null` for any malformed literal.
 */
function parseIpv6ToGroups(raw: string): number[] | null {
  const clean = raw.split('%')[0].trim().toLowerCase();
  if (!clean) return null;

  // Handle trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1, 0:0:0:0:0:ffff:127.0.0.1, 64:ff9b::127.0.0.1)
  let work = clean;
  if (work.includes('.')) {
    const lastColon = work.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4Tail = work.slice(lastColon + 1);
    if (isIP(ipv4Tail) !== 4) return null;
    const octets = ipv4Tail.split('.').map((p) => Number.parseInt(p, 10));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = work.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegmentList(doubleColonParts[0]);
  const right = parseSegmentList(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Returns true if an IPv4 or IPv6 literal belongs to a loopback, private (RFC 1918 / RFC 4193),
 * link-local, CGNAT, multicast, broadcast, NAT64/6to4/Teredo embedded private, or unspecified range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  const ver = isIP(ip);
  if (ver === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (ver === 6) {
    return isPrivateOrReservedIpv6(ip);
  }
  // Not a valid IP literal (including malformed ::ffff:...zzz) — fail closed
  return true;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) {
    return true;
  }
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = nums;

  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return true;

  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const g = parseIpv6ToGroups(ip);
  if (!g) return true;

  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  const isAllZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;

  // Unspecified (:: / 0:0:0:0:0:0:0:0) or Loopback (::1 / 0:0:0:0:0:0:0:1)
  if (isAllZeroPrefix6 && (g6 === 0 && (g7 === 0 || g7 === 1))) return true;

  // IPv4-compatible IPv6 (::w.x.y.z, deprecated RFC 4291)
  if (isAllZeroPrefix6) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7));
  }

  // IPv4-mapped IPv6 (::ffff:w.x.y.z, including expanded 0:0:0:0:0:ffff:...)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7));
  }

  // IPv4-translated IPv6 (::ffff:0:w.x.y.z, RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7));
  }

  // Well-known NAT64 prefix (64:ff9b::/96, RFC 6052) and local-use NAT64 (64:ff9b:1::/48, RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true; // Local-use NAT64 is always internal
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIpv4(groupsToIpv4(g6, g7));
    }
  }

  // 6to4 (2002::/16, RFC 3056) embeds IPv4 in groups 1 & 2
  if (g0 === 0x2002) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g1, g2));
  }

  // Teredo (2001:0000::/32, RFC 4380) embeds inverted client IPv4 in groups 6 & 7
  if (g0 === 0x2001 && g1 === 0x0000) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g6 ^ 0xffff, g7 ^ 0xffff));
  }

  // Documentation prefix (2001:db8::/32)
  if (g0 === 0x2001 && g1 === 0x0db8) return true;

  // Discard-only prefix (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

  // fc00::/7 (Unique Local Addresses)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Site-Local, deprecated)
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Strips trailing DNS root dots and IPv6 brackets from a hostname.
 */
function normalizeHostname(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/**
 * Returns true ONLY when the parsed URL points strictly to Stremio's local streaming server
 * (`http://127.0.0.1:11470/...` or `http://localhost:11470/...`).
 */
export function isAllowedLocalStreamingServerUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'http:') return false;
  const host = normalizeHostname(parsed.hostname);
  return LOCAL_STREAMING_SERVER_HOSTS.has(host) && parsed.port === LOCAL_STREAMING_SERVER_PORT;
}

export interface SafeUrlOptions {
  allowLocalStreamingServer?: boolean;
}

/**
 * Validates that a raw URL is an `http:` or `https:` URL and does not directly target
 * loopback, private, or link-local hosts (unless `allowLocalStreamingServer` is explicitly
 * enabled and the URL matches `http://127.0.0.1:11470` / `http://localhost:11470`).
 */
export function validateOutboundHttpUrl(
  rawUrl: string,
  options?: SafeUrlOptions,
): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (options?.allowLocalStreamingServer && isAllowedLocalStreamingServerUrl(parsed)) {
    return parsed;
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) return null;

  if (isLoopbackAllowedForTests() && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1')) {
    return parsed;
  }

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return null;
  }

  // If hostname is a literal IP (v4 or v6), block private/reserved ranges immediately.
  if (isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname)) {
    return null;
  }

  return parsed;
}

type NodeLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/**
 * Custom DNS lookup callback for `http.request` / `https.request` that forces IPv4 resolution
 * and blocks any resolved private, loopback, link-local, or unspecified IP address (preventing
 * both direct SSRF and DNS rebinding).
 */
export function createSafeIpv4Lookup(
  allowLocalStreamingServer = false,
): (hostname: string, options: dns.LookupOptions, callback: NodeLookupCallback) => void {
  return (hostname, options, callback) => {
    const cleanHost = normalizeHostname(hostname);
    const wantAll = Boolean(options && typeof options === 'object' && options.all);

    if (
      (allowLocalStreamingServer || isLoopbackAllowedForTests()) &&
      LOCAL_STREAMING_SERVER_HOSTS.has(cleanHost)
    ) {
      if (wantAll) {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
      } else {
        callback(null, '127.0.0.1', 4);
      }
      return;
    }

    if (
      cleanHost === 'localhost' ||
      cleanHost.endsWith('.localhost') ||
      cleanHost.endsWith('.local') ||
      cleanHost.endsWith('.internal')
    ) {
      const blockedErr = new Error(
        `Blocked outbound request to local hostname (${cleanHost})`,
      ) as NodeJS.ErrnoException;
      blockedErr.code = 'EACCES';
      callback(blockedErr, wantAll ? [] : '');
      return;
    }

    dns.lookup(cleanHost, { family: 4, all: true }, (err, addresses) => {
      if (err) {
        callback(err, wantAll ? [] : '');
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        const emptyErr = new Error(`DNS lookup returned no IPv4 address for ${cleanHost}`) as NodeJS.ErrnoException;
        emptyErr.code = 'ENOTFOUND';
        callback(emptyErr, wantAll ? [] : '');
        return;
      }
      for (const entry of list) {
        if (isPrivateOrReservedIp(entry.address)) {
          const blockedErr = new Error(
            `Blocked outbound request to private/loopback IP (${entry.address})`,
          ) as NodeJS.ErrnoException;
          blockedErr.code = 'EACCES';
          callback(blockedErr, wantAll ? [] : '');
          return;
        }
      }
      if (wantAll) {
        callback(null, list);
      } else {
        callback(null, list[0].address, list[0].family);
      }
    });
  };
}

export interface SafeJsonRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
  maxRedirects?: number;
}

export interface SafeJsonResponse<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
  transientError: boolean;
}

const sharedSafeLookup = createSafeIpv4Lookup(false) as unknown as LookupFunction;
const sharedJsonHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 24,
  family: 4,
  lookup: sharedSafeLookup,
});
const sharedJsonHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 24,
  family: 4,
  lookup: sharedSafeLookup,
});

/**
 * Shared IPv4-preferred, SSRF-safe JSON HTTP(S) client with redirect re-validation,
 * response size caps, timeout, and AbortSignal support.
 */
export function fetchJsonSafe<T = unknown>(
  rawUrl: string,
  options?: SafeJsonRequestOptions,
): Promise<SafeJsonResponse<T>> {
  const method = options?.method ?? 'GET';
  const timeoutMs = options?.timeoutMs ?? 6_000;
  const maxBytes = options?.maxBytes ?? 8 * 1024 * 1024;
  const maxRedirects = options?.maxRedirects ?? 4;

  const runHop = (targetUrl: string, redirectsLeft: number): Promise<SafeJsonResponse<T>> =>
    new Promise((resolve) => {
      if (options?.signal?.aborted) {
        resolve({ ok: false, status: 0, data: null, transientError: true });
        return;
      }

      const parsed = validateOutboundHttpUrl(targetUrl);
      if (!parsed) {
        resolve({ ok: false, status: 0, data: null, transientError: false });
        return;
      }

      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const bodyBuf = options?.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
      let settled = false;
      let req: http.ClientRequest | null = null;
      let resRef: http.IncomingMessage | null = null;

      const onAbort = () => {
        try {
          req?.destroy();
          resRef?.destroy();
        } catch {
          // Ignore destroy errors
        }
        finish({ ok: false, status: 0, data: null, transientError: true });
      };

      const timer = setTimeout(() => {
        try {
          req?.destroy();
          resRef?.destroy();
        } catch {
          // Ignore timeout destroy errors
        }
        finish({ ok: false, status: 0, data: null, transientError: true });
      }, timeoutMs);

      const finish = (out: SafeJsonResponse<T>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        resolve(out);
      };

      options?.signal?.addEventListener('abort', onAbort, { once: true });

      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(options?.headers ?? {}),
      };
      if (bodyBuf) {
        headers['Content-Length'] = String(bodyBuf.byteLength);
      }

      try {
        req = mod.request(
          parsed,
          {
            method,
            agent: isHttps ? sharedJsonHttpsAgent : sharedJsonHttpAgent,
            headers,
            timeout: timeoutMs,
          },
          (res) => {
            resRef = res;
            const status = res.statusCode ?? 0;

            if (
              status >= 300 &&
              status < 400 &&
              res.headers.location &&
              redirectsLeft > 0 &&
              method === 'GET'
            ) {
              res.resume();
              try {
                const nextUrl = new URL(res.headers.location, parsed).toString();
                clearTimeout(timer);
                options?.signal?.removeEventListener('abort', onAbort);
                settled = true;
                void runHop(nextUrl, redirectsLeft - 1).then(resolve);
              } catch {
                finish({ ok: false, status, data: null, transientError: false });
              }
              return;
            }

            if (status < 200 || status >= 300) {
              res.resume();
              finish({
                ok: false,
                status,
                data: null,
                transientError: status === 429 || status >= 500,
              });
              return;
            }

            const chunks: Buffer[] = [];
            let total = 0;
            res.on('data', (chunk: Buffer) => {
              total += chunk.byteLength;
              if (total > maxBytes) {
                res.destroy();
                finish({ ok: false, status, data: null, transientError: false });
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (!res.complete) {
                finish({ ok: false, status, data: null, transientError: true });
                return;
              }
              try {
                const parsedJson = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
                finish({ ok: true, status, data: parsedJson, transientError: false });
              } catch {
                finish({ ok: false, status, data: null, transientError: false });
              }
            });
            res.on('close', () => {
              if (!settled) {
                finish({ ok: false, status, data: null, transientError: true });
              }
            });
            res.on('error', () => {
              finish({ ok: false, status, data: null, transientError: true });
            });
          },
        );
      } catch {
        finish({ ok: false, status: 0, data: null, transientError: true });
        return;
      }

      req.on('timeout', () => {
        req?.destroy();
        finish({ ok: false, status: 0, data: null, transientError: true });
      });
      req.on('error', () => {
        finish({ ok: false, status: 0, data: null, transientError: true });
      });

      if (bodyBuf) {
        req.write(bodyBuf);
      }
      req.end();
    });

  return runHop(rawUrl, maxRedirects);
}
