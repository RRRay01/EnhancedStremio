import dns from 'node:dns';
import { isIP } from 'node:net';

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
 * Returns true if an IPv4 or IPv6 literal belongs to a loopback, private (RFC 1918 / RFC 4193),
 * link-local, CGNAT, multicast, broadcast, or unspecified range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (isIP(mapped) === 4) {
      return isPrivateOrReservedIpv4(mapped);
    }
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIpv4(ipv4);
      }
    }
    return true;
  }

  const ver = isIP(ip);
  if (ver === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (ver === 6) {
    return isPrivateOrReservedIpv6(ip);
  }
  // Not a valid IP literal
  return true;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;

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
  // Unspecified (::) or loopback (::1)
  if (ip === '::' || ip === '::1') return true;
  // Strip zone index if present (e.g. fe80::1%eth0)
  const clean = ip.split('%')[0];
  const firstGroup = clean.split(':')[0] || '0';
  const firstWord = Number.parseInt(firstGroup, 16);
  if (!Number.isFinite(firstWord)) return true;

  // fc00::/7 (Unique Local Addresses)
  if ((firstWord & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local)
  if ((firstWord & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Site-Local, deprecated)
  if ((firstWord & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((firstWord & 0xff00) === 0xff00) return true;
  // 100::/64 (Discard-only)
  if (firstWord === 0x0100) return true;

  return false;
}

/**
 * Returns true ONLY when the parsed URL points strictly to Stremio's local streaming server
 * (`http://127.0.0.1:11470/...` or `http://localhost:11470/...`).
 */
export function isAllowedLocalStreamingServerUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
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

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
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
    const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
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
