import { inflateRawSync, inflateSync } from 'node:zlib';
import type { StremioStreamRaw } from '../shared/types';

const MAX_PLAYER_HASH_LEN = 32 * 1024;
const MAX_DECODED_BYTES = 24 * 1024;
const MAX_INFLATED_BYTES = 64 * 1024;
const VALID_INFO_HASH_RE = /^[a-f0-9]{40}$/i;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

/**
 * Safely decodes the stream payload embedded in a Stremio Web `#/player/<zlib+base64 stream>/...`
 * hash URL (used on Continue Watching cards and Details stream rows).
 * Enforces strict size caps on both compressed input and zlib decompression output.
 */
export function decodeStremioPlayerHashStream(playerHash: string): StremioStreamRaw | null {
  if (typeof playerHash !== 'string' || playerHash.length === 0 || playerHash.length > MAX_PLAYER_HASH_LEN) {
    return null;
  }

  const withoutHash = playerHash.trim().replace(/^#/, '');
  const pathOnly = withoutHash.split('?')[0] ?? '';
  const rawSegments = pathOnly.split('/').filter((s) => s.length > 0);
  if (rawSegments.length < 2 || rawSegments[0].toLowerCase() !== 'player') {
    return null;
  }

  let encodedStream = rawSegments[1];
  try {
    encodedStream = decodeURIComponent(encodedStream);
  } catch {
    return null;
  }
  if (!encodedStream || encodedStream.length > MAX_PLAYER_HASH_LEN) {
    return null;
  }

  // Normalize URL-safe base64 and missing padding
  const normalizedB64 = encodedStream.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const padLen = (4 - (normalizedB64.length % 4)) % 4;
  const b64 = normalizedB64 + '='.repeat(padLen);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return null;
  }

  const rawBuf = Buffer.from(b64, 'base64');
  if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_DECODED_BYTES) {
    return null;
  }

  let jsonText: string | null = null;
  if (rawBuf[0] === 0x7b) {
    // Plain uncompressed JSON object
    jsonText = rawBuf.toString('utf8');
  } else {
    try {
      jsonText = inflateSync(rawBuf, { maxOutputLength: MAX_INFLATED_BYTES }).toString('utf8');
    } catch {
      try {
        jsonText = inflateRawSync(rawBuf, { maxOutputLength: MAX_INFLATED_BYTES }).toString('utf8');
      } catch {
        return null;
      }
    }
  }

  if (!jsonText) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : '';
  const hasHttpUrl = /^https?:\/\//i.test(rawUrl);
  const rawInfoHash = typeof obj.infoHash === 'string' ? obj.infoHash.trim().toLowerCase() : '';
  const hasInfoHash = VALID_INFO_HASH_RE.test(rawInfoHash);

  if (!hasHttpUrl && !hasInfoHash) {
    return null;
  }

  const stream: StremioStreamRaw = {};
  if (hasHttpUrl) stream.url = rawUrl;
  if (hasInfoHash) stream.infoHash = rawInfoHash;
  if (typeof obj.fileIdx === 'number' && Number.isInteger(obj.fileIdx) && obj.fileIdx >= 0) {
    stream.fileIdx = obj.fileIdx;
  }
  if (typeof obj.name === 'string') stream.name = obj.name;
  if (typeof obj.title === 'string') stream.title = obj.title;
  if (typeof obj.description === 'string') stream.description = obj.description;
  if (obj.behaviorHints && typeof obj.behaviorHints === 'object' && !Array.isArray(obj.behaviorHints)) {
    const bh = obj.behaviorHints as Record<string, unknown>;
    stream.behaviorHints = {
      ...(typeof bh.bingeGroup === 'string' ? { bingeGroup: bh.bingeGroup } : {}),
      ...(typeof bh.filename === 'string' ? { filename: bh.filename } : {}),
      ...(typeof bh.videoSize === 'number' && Number.isFinite(bh.videoSize) ? { videoSize: bh.videoSize } : {}),
      ...(typeof bh.notWebReady === 'boolean' ? { notWebReady: bh.notWebReady } : {}),
    };
  }

  return stream;
}

/**
 * Rewrites Stremio local streaming server `/opensubHash` and `/subtitleSignature` requests so
 * their `videoUrl` routes through LocalStreamProxy's read-only `/h/<hashToken>/...` endpoint.
 * Shares the single Debrid 302 redirect and RAM-cached Head + Tail with libmpv instead of
 * triggering two duplicate TorBox API + CDN downloads during video startup.
 */
export function rewriteLocalHashRequestUrl(
  requestUrl: string,
  registerHashProxyUrl: (rawVideoUrl: string) => string | null,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' || parsed.port !== '11470' || !isLoopbackHost(parsed.hostname)) {
    return null;
  }

  if (parsed.pathname !== '/opensubHash' && parsed.pathname !== '/subtitleSignature') {
    return null;
  }

  const videoUrl = parsed.searchParams.get('videoUrl')?.trim();
  if (!videoUrl || !/^https?:\/\//i.test(videoUrl)) {
    return null;
  }

  try {
    const targetParsed = new URL(videoUrl);
    if (isLoopbackHost(targetParsed.hostname)) {
      return null;
    }
  } catch {
    return null;
  }

  const proxiedUrl = registerHashProxyUrl(videoUrl);
  if (!proxiedUrl) {
    return null;
  }

  parsed.searchParams.set('videoUrl', proxiedUrl);
  return parsed.toString();
}
