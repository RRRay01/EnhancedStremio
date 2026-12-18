import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { LookupFunction } from 'node:net';
import type { ProbedSubtitleTrack } from '../shared/types';
import { isLoopbackAllowedForTests, isPrivateOrReservedIp, validateOutboundHttpUrl } from './safeNet';

// Matroska EBML Element IDs
const EBML_ID_HEADER = 0x1a45dfa3;
const EBML_ID_SEGMENT = 0x18538067;
const EBML_ID_SEEKHEAD = 0x114d9b74;
const EBML_ID_SEEK = 0x4dbb;
const EBML_ID_SEEK_ID = 0x53ab;
const EBML_ID_SEEK_POSITION = 0x53ac;
const EBML_ID_TRACKS = 0x1654ae6b;
const EBML_ID_TRACK_ENTRY = 0xae;
const EBML_ID_TRACK_TYPE = 0x83;
const EBML_ID_CODEC_ID = 0x86;
const EBML_ID_NAME = 0x536e;
const EBML_ID_LANGUAGE = 0x22b59c;
const EBML_ID_LANGUAGE_IETF = 0x22b59d;

const TRACK_TYPE_SUBTITLE = 0x11;

const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const DNS_CACHE_MAX_ENTRIES = 512;

interface DnsCacheEntry {
  address: string;
  family: number;
  expiresAt: number;
}

const dnsCache = new Map<string, DnsCacheEntry>();
const dnsInFlight = new Map<string, Promise<{ address: string; family: number }>>();

function resolveIpv4PreferredCached(hostname: string): Promise<{ address: string; family: number }> {
  const key = hostname.toLowerCase();
  const now = Date.now();
  const cached = dnsCache.get(key);
  if (cached && cached.expiresAt > now) {
    return Promise.resolve({ address: cached.address, family: cached.family });
  }
  const pending = dnsInFlight.get(key);
  if (pending) return pending;

  const storeAndResolve = (
    address: string,
    family: number,
    resolve: (value: { address: string; family: number }) => void,
  ) => {
    dnsCache.set(key, { address, family, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
    if (dnsCache.size > DNS_CACHE_MAX_ENTRIES) {
      const oldest = dnsCache.keys().next().value;
      if (oldest !== undefined) dnsCache.delete(oldest);
    }
    resolve({ address, family });
  };

  const promise = new Promise<{ address: string; family: number }>((resolve, reject) => {
    dns.lookup(hostname, { family: 4, all: false }, (err, address) => {
      if (!err && address) {
        dnsInFlight.delete(key);
        storeAndResolve(address, 4, resolve);
        return;
      }
      // Fallback to OS default (allows IPv6-only hosts if no IPv4 A record exists)
      dns.lookup(hostname, { family: 0, all: false }, (fallbackErr, fallbackAddress, fallbackFamily) => {
        dnsInFlight.delete(key);
        if (fallbackErr || !fallbackAddress) {
          reject(err ?? fallbackErr ?? new Error(`DNS lookup failed for ${hostname}`));
          return;
        }
        storeAndResolve(fallbackAddress, fallbackFamily || 4, resolve);
      });
    });
  });

  dnsInFlight.set(key, promise);
  return promise;
}

/**
 * High-concurrency IPv4-preferred DNS lookup with in-memory TTL caching, in-flight
 * deduplication, and automatic IPv6 fallback for IPv6-only CDNs.
 * Prevents concurrent Debrid/CDN probes from serializing on Node's 4-thread libuv DNS pool
 * and avoids ISP IPv6 blackholes when an IPv4 record exists.
 */
export const cachedIpv4Lookup: LookupFunction = (hostname, options, callback) => {
  const wantsAll = typeof options === 'object' && options !== null && options.all === true;

  const deliver = (err: NodeJS.ErrnoException | null, address?: string, family = 4) => {
    const cb = callback as unknown as (
      e: NodeJS.ErrnoException | null,
      a?: string | dns.LookupAddress[],
      f?: number,
    ) => void;
    if (err || !address) {
      cb(err ?? new Error(`DNS lookup failed for ${hostname}`));
      return;
    }
    if (wantsAll) {
      cb(null, [{ address, family }]);
    } else {
      cb(null, address, family);
    }
  };

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    process.nextTick(() => deliver(null, hostname, ipVersion));
    return;
  }

  resolveIpv4PreferredCached(hostname).then(
    ({ address, family }) => deliver(null, address, family),
    (err: NodeJS.ErrnoException) => deliver(err),
  );
};

/**
 * SSRF-hardened variant of `cachedIpv4Lookup` that rejects loopback, RFC 1918 private,
 * link-local, multicast, and unspecified resolved IP addresses.
 */
export const safeCachedIpv4Lookup: LookupFunction = (hostname, options, callback) => {
  const wantsAll = typeof options === 'object' && options !== null && options.all === true;
  const cb = callback as unknown as (
    e: NodeJS.ErrnoException | null,
    a?: string | dns.LookupAddress[],
    f?: number,
  ) => void;

  const deliverChecked = (err: NodeJS.ErrnoException | null, address?: string, family = 4) => {
    if (err || !address) {
      cb(err ?? new Error(`DNS lookup failed for ${hostname}`));
      return;
    }
    if (isPrivateOrReservedIp(address) && !(isLoopbackAllowedForTests() && (address === '127.0.0.1' || address === '::1'))) {
      const blocked = new Error(
        `Blocked outbound request to private/loopback IP (${address})`,
      ) as NodeJS.ErrnoException;
      blocked.code = 'EACCES';
      cb(blocked);
      return;
    }
    if (wantsAll) {
      cb(null, [{ address, family }]);
    } else {
      cb(null, address, family);
    }
  };

  const cleanHost = hostname.trim().replace(/^\[|\]$/g, '');
  const ipVersion = net.isIP(cleanHost);
  if (ipVersion !== 0) {
    process.nextTick(() => deliverChecked(null, cleanHost, ipVersion));
    return;
  }

  resolveIpv4PreferredCached(cleanHost).then(
    ({ address, family }) => deliverChecked(null, address, family),
    (err: NodeJS.ErrnoException) => deliverChecked(err),
  );
};

interface VintResult {
  value: number;
  length: number;
  unknown: boolean;
}

/** Reads an EBML Element ID (preserves the leading length marker bit). */
function readEbmlId(buf: Buffer, offset: number): { id: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 4 || offset + length > buf.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) {
    id = id * 256 + buf[offset + i];
  }
  return { id, length };
}

/** Reads an EBML Data Size VINT (clears the leading length marker bit). */
function readEbmlSize(buf: Buffer, offset: number): VintResult | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > buf.length) return null;
  const firstVal = first & (mask - 1);
  let value = firstVal;
  let allOnes = firstVal === mask - 1;
  for (let i = 1; i < length; i++) {
    const b = buf[offset + i];
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }
  return { value, length, unknown: allOnes };
}

function readUIntBE(buf: Buffer, offset: number, length: number): number {
  let val = 0;
  const end = Math.min(buf.length, offset + length);
  for (let i = offset; i < end; i++) {
    val = val * 256 + buf[i];
  }
  return val;
}

function normalizeMkvCodec(codecId: string): { codec: string; isAss: boolean } {
  const upper = codecId.toUpperCase();
  if (upper.includes('ASS')) return { codec: 'ass', isAss: true };
  if (upper.includes('SSA')) return { codec: 'ssa', isAss: true };
  if (upper.includes('UTF8')) return { codec: 'subrip', isAss: false };
  if (upper.includes('WEBVTT')) return { codec: 'webvtt', isAss: false };
  if (upper.includes('PGS')) return { codec: 'hdmv_pgs_subtitle', isAss: false };
  if (upper.includes('VOBSUB')) return { codec: 'dvd_subtitle', isAss: false };
  return { codec: codecId.toLowerCase() || 'unknown', isAss: false };
}

const NON_ENGLISH_NAME_HINT =
  /[\u0600-\u06FF\u0400-\u04FF\u3040-\u9FFF\uAC00-\uD7AF\u0590-\u05FF\u0900-\u097F\u0E00-\u0E7F]|\b(?:arabic|ara|french|français|francais|spanish|español|espanol|latino|german|deutsch|portuguese|português|pt-?br|turkish|türkçe|japanese|korean|chinese|mandarin|cantonese|russian|italian|italiano|dutch|nederlands|polish|polski|hindi|hebrew|persian|farsi|indonesian|vietnamese|thai|swedish|norwegian|danish|finnish|greek|czech|hungarian|romanian|ukrainian|malay|filipino|tagalog)\b/i;

function parseTrackEntry(buf: Buffer, start: number, end: number): ProbedSubtitleTrack | null {
  let pos = start;
  let trackType = 0;
  let codecId = '';
  let language = '';
  let languageIetf = '';
  let name = '';

  while (pos < end) {
    const idRes = readEbmlId(buf, pos);
    if (!idRes) break;
    pos += idRes.length;
    const sizeRes = readEbmlSize(buf, pos);
    if (!sizeRes) break;
    pos += sizeRes.length;
    const elemEnd = sizeRes.unknown ? end : Math.min(end, pos + sizeRes.value);

    if (idRes.id === EBML_ID_TRACK_TYPE) {
      trackType = readUIntBE(buf, pos, elemEnd - pos);
    } else if (idRes.id === EBML_ID_CODEC_ID) {
      codecId = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '').trim();
    } else if (idRes.id === EBML_ID_LANGUAGE) {
      language = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '').trim().toLowerCase();
    } else if (idRes.id === EBML_ID_LANGUAGE_IETF) {
      languageIetf = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '').trim().toLowerCase();
    } else if (idRes.id === EBML_ID_NAME) {
      name = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '').trim();
    }

    if (sizeRes.unknown || elemEnd < pos) break;
    pos = elemEnd;
  }

  if (trackType !== TRACK_TYPE_SUBTITLE) return null;
  const { codec, isAss } = normalizeMkvCodec(codecId);

  // Per Matroska RFC 9559 §5.1.4.1.24, omitted Language defaults to "eng" —
  // except when the track Name clearly names a non-English language (common in fansubs).
  let rawLang = languageIetf || language;
  if (!rawLang) {
    rawLang = name && NON_ENGLISH_NAME_HINT.test(name) ? 'und' : 'eng';
  }
  const lang = rawLang.split('-')[0].toLowerCase();
  return {
    language: lang || 'und',
    title: name || undefined,
    codec,
    isAss,
  };
}

function parseTracksContainer(buf: Buffer, start: number, end: number): ProbedSubtitleTrack[] {
  const subs: ProbedSubtitleTrack[] = [];
  let pos = start;
  while (pos < end) {
    const idRes = readEbmlId(buf, pos);
    if (!idRes) break;
    pos += idRes.length;
    const sizeRes = readEbmlSize(buf, pos);
    if (!sizeRes) break;
    pos += sizeRes.length;
    const elemEnd = sizeRes.unknown ? end : Math.min(end, pos + sizeRes.value);

    if (idRes.id === EBML_ID_TRACK_ENTRY) {
      const sub = parseTrackEntry(buf, pos, elemEnd);
      if (sub) subs.push(sub);
    }

    if (sizeRes.unknown || elemEnd < pos) break;
    pos = elemEnd;
  }
  return subs;
}

interface SeekHeadTargets {
  tracksRelOffset?: number;
  nextSeekHeadRelOffset?: number;
}

function parseSeekHeadTargets(buf: Buffer, start: number, end: number): SeekHeadTargets {
  let pos = start;
  let tracksRelOffset: number | undefined;
  let nextSeekHeadRelOffset: number | undefined;

  while (pos < end) {
    const idRes = readEbmlId(buf, pos);
    if (!idRes) break;
    pos += idRes.length;
    const sizeRes = readEbmlSize(buf, pos);
    if (!sizeRes) break;
    pos += sizeRes.length;
    const elemEnd = sizeRes.unknown ? end : Math.min(end, pos + sizeRes.value);

    if (idRes.id === EBML_ID_SEEK) {
      let sPos = pos;
      let targetId = 0;
      let seekOffset = -1;
      while (sPos < elemEnd) {
        const sId = readEbmlId(buf, sPos);
        if (!sId) break;
        sPos += sId.length;
        const sSize = readEbmlSize(buf, sPos);
        if (!sSize) break;
        sPos += sSize.length;
        const sEnd = sSize.unknown ? elemEnd : Math.min(elemEnd, sPos + sSize.value);
        if (sId.id === EBML_ID_SEEK_ID) {
          targetId = readUIntBE(buf, sPos, sEnd - sPos);
        } else if (sId.id === EBML_ID_SEEK_POSITION) {
          seekOffset = readUIntBE(buf, sPos, sEnd - sPos);
        }
        if (sSize.unknown || sEnd < sPos) break;
        sPos = sEnd;
      }
      if (seekOffset >= 0) {
        if (targetId === EBML_ID_TRACKS && tracksRelOffset === undefined) {
          tracksRelOffset = seekOffset;
        } else if (targetId === EBML_ID_SEEKHEAD && nextSeekHeadRelOffset === undefined) {
          nextSeekHeadRelOffset = seekOffset;
        }
      }
    }

    if (sizeRes.unknown || elemEnd < pos) break;
    pos = elemEnd;
  }
  return { tracksRelOffset, nextSeekHeadRelOffset };
}

function parseSeekHeadBuffer(buf: Buffer): SeekHeadTargets {
  const firstId = readEbmlId(buf, 0);
  if (!firstId || firstId.id !== EBML_ID_SEEKHEAD) return {};
  const sizeRes = readEbmlSize(buf, firstId.length);
  if (!sizeRes) return {};
  const start = firstId.length + sizeRes.length;
  const end = sizeRes.unknown ? buf.length : Math.min(buf.length, start + sizeRes.value);
  return parseSeekHeadTargets(buf, start, end);
}

export interface MatroskaProbeParseResult {
  isMatroska: boolean;
  foundTracks: boolean;
  tracksComplete: boolean;
  tracks: ProbedSubtitleTrack[];
  tracksStartOffset?: number;
  tracksEndOffset?: number;
  segmentDataStart?: number;
  seekTracksAbsoluteOffset?: number;
  seekHeadAbsoluteOffset?: number;
}

/**
 * Pure in-memory Matroska/WebM EBML parser.
 * Supports incremental streaming checks (`tracksComplete`), exact continuation offsets
 * (`tracksEndOffset`) when multi-language `Tracks` span beyond the initial 32 KiB head,
 * and direct `SeekHead` / secondary-`SeekHead` jumps when fonts/attachments precede `Tracks`.
 */
export function parseMatroskaSubtitleTracks(buf: Buffer): MatroskaProbeParseResult {
  if (buf.length < 12) {
    return { isMatroska: false, foundTracks: false, tracksComplete: false, tracks: [] };
  }

  // Check if buffer starts directly with a Tracks element (targeted SeekHead follow-up fetch)
  const firstId = readEbmlId(buf, 0);
  if (firstId && firstId.id === EBML_ID_TRACKS) {
    const sizeRes = readEbmlSize(buf, firstId.length);
    if (sizeRes) {
      const start = firstId.length + sizeRes.length;
      const tracksComplete = !sizeRes.unknown && start + sizeRes.value <= buf.length;
      const end = sizeRes.unknown ? buf.length : Math.min(buf.length, start + sizeRes.value);
      return {
        isMatroska: true,
        foundTracks: true,
        tracksComplete,
        tracks: parseTracksContainer(buf, start, end),
        tracksStartOffset: 0,
        tracksEndOffset: sizeRes.unknown ? undefined : start + sizeRes.value,
      };
    }
  }

  if (!firstId || firstId.id !== EBML_ID_HEADER) {
    return { isMatroska: false, foundTracks: false, tracksComplete: false, tracks: [] };
  }

  let pos = 0;
  let segmentDataStart = -1;
  let seekTracksRelOffset: number | undefined;
  let nextSeekHeadRelOffset: number | undefined;

  while (pos < buf.length) {
    const idRes = readEbmlId(buf, pos);
    if (!idRes) break;
    pos += idRes.length;
    const sizeRes = readEbmlSize(buf, pos);
    if (!sizeRes) break;
    pos += sizeRes.length;

    if (idRes.id === EBML_ID_SEGMENT) {
      segmentDataStart = pos;
      const segEnd = sizeRes.unknown ? buf.length : Math.min(buf.length, pos + sizeRes.value);
      let childPos = pos;
      while (childPos < segEnd) {
        const elemStart = childPos;
        const cId = readEbmlId(buf, childPos);
        if (!cId) break;
        childPos += cId.length;
        const cSize = readEbmlSize(buf, childPos);
        if (!cSize) break;
        childPos += cSize.length;
        const cEnd = cSize.unknown ? segEnd : Math.min(segEnd, childPos + cSize.value);

        if (cId.id === EBML_ID_TRACKS) {
          const tracksComplete = !cSize.unknown && childPos + cSize.value <= buf.length;
          return {
            isMatroska: true,
            foundTracks: true,
            tracksComplete,
            tracks: parseTracksContainer(buf, childPos, cEnd),
            tracksStartOffset: elemStart,
            tracksEndOffset: cSize.unknown ? undefined : childPos + cSize.value,
            segmentDataStart,
          };
        }
        if (cId.id === EBML_ID_SEEKHEAD && seekTracksRelOffset === undefined) {
          const targets = parseSeekHeadTargets(buf, childPos, cEnd);
          if (targets.tracksRelOffset !== undefined) {
            seekTracksRelOffset = targets.tracksRelOffset;
          }
          if (targets.nextSeekHeadRelOffset !== undefined && nextSeekHeadRelOffset === undefined) {
            nextSeekHeadRelOffset = targets.nextSeekHeadRelOffset;
          }
        }

        if (cSize.unknown || cEnd < childPos) break;
        childPos = cEnd;
      }
      break;
    }

    const nextPos = sizeRes.unknown ? buf.length : pos + sizeRes.value;
    if (sizeRes.unknown || nextPos < pos) break;
    pos = nextPos;
  }

  return {
    isMatroska: true,
    foundTracks: false,
    tracksComplete: false,
    tracks: [],
    segmentDataStart: segmentDataStart >= 0 ? segmentDataStart : undefined,
    seekTracksAbsoluteOffset:
      segmentDataStart >= 0 && seekTracksRelOffset !== undefined
        ? segmentDataStart + seekTracksRelOffset
        : undefined,
    seekHeadAbsoluteOffset:
      segmentDataStart >= 0 && nextSeekHeadRelOffset !== undefined
        ? segmentDataStart + nextSeekHeadRelOffset
        : undefined,
  };
}

function decodeIso639Packed(packed: number): string {
  const c1 = ((packed >> 10) & 0x1f) + 0x60;
  const c2 = ((packed >> 5) & 0x1f) + 0x60;
  const c3 = (packed & 0x1f) + 0x60;
  const str = String.fromCharCode(c1, c2, c3);
  return /^[a-z]{3}$/.test(str) ? str : 'und';
}

function parseMp4Boxes(
  buf: Buffer,
  start: number,
  end: number,
  onBox: (
    type: string,
    dataStart: number,
    boxEnd: number,
    complete: boolean,
    boxStart: number,
    fullBoxEnd: number,
  ) => void,
): void {
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    let headerLen = 8;
    if (size === 1 && pos + 16 <= end) {
      size = Number(buf.readBigUInt64BE(pos + 8));
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerLen) break;
    const fullBoxEnd = pos + size;
    const complete = fullBoxEnd <= end;
    const boxEnd = Math.min(end, fullBoxEnd);
    onBox(type, pos + headerLen, boxEnd, complete, pos, fullBoxEnd);
    if (!complete) break;
    pos += size;
  }
}

function parseMoovTracks(buf: Buffer, dataStart: number, boxEnd: number): ProbedSubtitleTrack[] {
  const tracks: ProbedSubtitleTrack[] = [];
  parseMp4Boxes(buf, dataStart, boxEnd, (t2, d2, e2) => {
    if (t2 !== 'trak') return;
    parseMp4Boxes(buf, d2, e2, (t3, d3, e3) => {
      if (t3 !== 'mdia') return;
      let lang = 'und';
      let handler = '';
      let title = '';
      parseMp4Boxes(buf, d3, e3, (t4, d4, e4) => {
        if (t4 === 'mdhd' && d4 + 22 <= e4) {
          const version = buf[d4];
          const langOffset = version === 1 ? d4 + 32 : d4 + 20;
          if (langOffset + 2 <= e4) {
            lang = decodeIso639Packed(buf.readUInt16BE(langOffset));
          }
        } else if (t4 === 'hdlr' && d4 + 12 <= e4) {
          handler = buf.toString('ascii', d4 + 8, d4 + 12);
          if (d4 + 24 < e4) {
            title = buf.toString('utf8', d4 + 24, e4).replace(/\0+$/, '').trim();
          }
        }
      });
      if (handler === 'sbtl' || handler === 'subt' || handler === 'text') {
        tracks.push({
          language: lang,
          title: title || undefined,
          codec: 'mov_text',
          isAss: false,
        });
      }
    });
  });
  return tracks;
}

const VALID_MOOV_CHILD_BOXES = new Set(['mvhd', 'trak', 'udta', 'iods', 'mvex', 'meta', 'free']);

/**
 * Pure in-memory MP4/M4V `moov -> trak -> mdia` subtitle track parser.
 */
export function parseMp4SubtitleTracks(buf: Buffer): {
  isMp4: boolean;
  foundMoov: boolean;
  moovComplete: boolean;
  moovStartOffset?: number;
  moovEndOffset?: number;
  tracks: ProbedSubtitleTrack[];
} {
  if (buf.length < 12) return { isMp4: false, foundMoov: false, moovComplete: false, tracks: [] };
  const ftyp = buf.toString('ascii', 4, 8);
  const isMp4 =
    ftyp === 'ftyp' || ftyp === 'moov' || ftyp === 'wide' || ftyp === 'free' || ftyp === 'mdat';
  if (!isMp4) return { isMp4: false, foundMoov: false, moovComplete: false, tracks: [] };

  let foundMoov = false;
  let moovComplete = false;
  let moovStartOffset: number | undefined;
  let moovEndOffset: number | undefined;
  let tracks: ProbedSubtitleTrack[] = [];

  parseMp4Boxes(buf, 0, buf.length, (type, dataStart, boxEnd, complete, boxStart, fullBoxEnd) => {
    if (type !== 'moov') return;
    foundMoov = true;
    moovComplete = complete;
    moovStartOffset = boxStart;
    moovEndOffset = fullBoxEnd;
    tracks = parseMoovTracks(buf, dataStart, boxEnd);
  });

  return { isMp4: true, foundMoov, moovComplete, moovStartOffset, moovEndOffset, tracks };
}

/**
 * Locates and parses a `moov` atom inside an arbitrary unaligned MP4 tail buffer
 * (handles non-faststart MP4/M4V files whose `moov` sits after `mdat` at EOF).
 */
export function parseMp4MoovFromTailBuffer(buf: Buffer): {
  foundMoov: boolean;
  moovComplete: boolean;
  tracks: ProbedSubtitleTrack[];
} {
  const sig = Buffer.from('moov', 'ascii');
  let searchFrom = 4;
  while (searchFrom + 12 <= buf.length) {
    const idx = buf.indexOf(sig, searchFrom);
    if (idx < 0) break;
    searchFrom = idx + 4;
    const boxStart = idx - 4;
    if (boxStart < 0 || idx + 12 > buf.length) continue;

    let size = buf.readUInt32BE(boxStart);
    let dataStart = idx + 4;
    if (size === 1 && boxStart + 16 <= buf.length) {
      size = Number(buf.readBigUInt64BE(idx + 4));
      dataStart = boxStart + 16;
    } else if (size === 0) {
      size = buf.length - boxStart;
    }
    if (size < 16 || dataStart + 8 > buf.length) continue;

    // Verify first child inside `moov` is a real MP4 box to avoid false matches in `mdat`
    const firstChildType = buf.toString('ascii', dataStart + 4, dataStart + 8);
    if (!VALID_MOOV_CHILD_BOXES.has(firstChildType)) continue;

    const fullEnd = boxStart + size;
    const moovComplete = fullEnd <= buf.length;
    const boxEnd = Math.min(buf.length, fullEnd);
    return {
      foundMoov: true,
      moovComplete,
      tracks: parseMoovTracks(buf, dataStart, boxEnd),
    };
  }
  return { foundMoov: false, moovComplete: false, tracks: [] };
}

/**
 * Synchronous in-memory header parser (for reusing an already-prefetched RAM buffer
 * from LocalStreamProxy without making any network request).
 */
export function parseSubtitleTracksFromHeaderBuffer(buf: Buffer): {
  parsed: boolean;
  tracks: ProbedSubtitleTrack[];
  seekTracksAbsoluteOffset?: number;
} {
  const mkv = parseMatroskaSubtitleTracks(buf);
  if (mkv.isMatroska) {
    if (mkv.foundTracks && mkv.tracksComplete) {
      return { parsed: true, tracks: mkv.tracks };
    }
    return {
      parsed: false,
      tracks: [],
      seekTracksAbsoluteOffset: mkv.seekTracksAbsoluteOffset,
    };
  }
  const mp4 = parseMp4SubtitleTracks(buf);
  if (mp4.isMp4 && mp4.foundMoov && mp4.moovComplete) {
    return { parsed: true, tracks: mp4.tracks };
  }
  return { parsed: false, tracks: [] };
}

export interface FastProbeResult {
  tracks: ProbedSubtitleTrack[];
  finalUrl: string;
  bytesRead: number;
}

export interface FastProbeDetailedResult {
  result: FastProbeResult | null;
  httpStatus?: number;
}

const INITIAL_HEAD_BYTES = 32 * 1024;
const MAX_CONTINUATION_BYTES = 256 * 1024;
const MAX_SEEK_BYTES = 96 * 1024;
const MP4_TAIL_BYTES = 256 * 1024;
const MAX_REDIRECTS = 5;

function parseTotalSizeFromContentRange(header: string | undefined): number | undefined {
  if (!header) return undefined;
  const m = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(header.trim());
  if (!m) return undefined;
  const total = Number(m[1]);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

export class FastMediaProber {
  private readonly httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 64,
    maxFreeSockets: 32,
    lookup: safeCachedIpv4Lookup,
  });

  private readonly httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 64,
    maxFreeSockets: 32,
    lookup: safeCachedIpv4Lookup,
  });

  private fetchRangeIncremental(
    rawUrl: string,
    start: number,
    end: number,
    timeoutMs: number,
    signal?: AbortSignal,
    shouldStopEarly?: (buf: Buffer) => boolean,
    redirectDepth = 0,
    statusOut?: { httpStatus?: number },
  ): Promise<{ buffer: Buffer; finalUrl: string; totalSize?: number } | null> {
    if (signal?.aborted || redirectDepth > MAX_REDIRECTS) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      const parsed = validateOutboundHttpUrl(rawUrl);
      if (!parsed) {
        resolve(null);
        return;
      }

      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const maxLen = Math.max(1, end - start + 1);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | null = null;
      const done = (result: { buffer: Buffer; finalUrl: string; totalSize?: number } | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      let req: http.ClientRequest;
      try {
        req = mod.request(
          parsed,
          {
            method: 'GET',
            agent: isHttps ? this.httpsAgent : this.httpAgent,
            headers: {
              Range: `bytes=${start}-${end}`,
              'User-Agent': 'StremioEnhanced/1.5',
              Accept: '*/*',
            },
          },
          (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400 && res.headers.location) {
              res.resume();
              try {
                const nextUrl = new URL(res.headers.location, parsed).toString();
                void this.fetchRangeIncremental(
                  nextUrl,
                  start,
                  end,
                  timeoutMs,
                  signal,
                  shouldStopEarly,
                  redirectDepth + 1,
                  statusOut,
                )
                  .then(done)
                  .catch(() => done(null));
              } catch {
                done(null);
              }
              return;
            }

          if (status !== 206 && !(status === 200 && start === 0)) {
            if (statusOut) statusOut.httpStatus = status;
            res.resume();
            done(null);
            return;
          }

          const contentLength = Number(res.headers['content-length'] ?? '0');
          const totalSize =
            parseTotalSizeFromContentRange(res.headers['content-range']) ??
            (status === 200 && Number.isFinite(contentLength) && contentLength > 0
              ? contentLength
              : undefined);

          // CRITICAL FOR 100x SPEED: When the server honors our small Range request
          // (`status === 206` and `contentLength <= maxLen`), let the tiny response drain
          // naturally to `'end'` instead of calling `res.destroy()`. Destroying `res` tears
          // down the underlying TCP+TLS socket and kills keep-alive pooling!
          // Only abort early if the server ignored Range (`200 OK` or `contentLength > maxLen` or unknown).
          const preserveKeepAlive =
            status === 206 && Number.isFinite(contentLength) && contentLength > 0 && contentLength <= maxLen;

          const chunks: Buffer[] = [];
          let total = 0;
          let lastCheckAt = 0;

          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            const remaining = maxLen - total;
            if (remaining <= 0) {
              done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl, totalSize });
              if (!preserveKeepAlive) res.destroy();
              return;
            }
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            chunks.push(slice);
            total += slice.length;

            if (total >= maxLen) {
              if (preserveKeepAlive) {
                // Wait for natural 'end' (fires on same tick or next micro-packet) so socket returns to pool
                return;
              }
              done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl, totalSize });
              res.destroy();
              return;
            }

            if (!preserveKeepAlive && shouldStopEarly && total >= 2048 && total - lastCheckAt >= 2048) {
              lastCheckAt = total;
              const current = Buffer.concat(chunks, total);
              if (shouldStopEarly(current)) {
                done({ buffer: current, finalUrl: rawUrl, totalSize });
                res.destroy();
              }
            }
          });
          res.on('end', () => {
            done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl, totalSize });
          });
          res.on('aborted', () => done(null));
          res.on('close', () => {
            if (!settled && !res.complete) {
              done(null);
            }
          });
          res.on('error', () => {
            if (total > 0 && shouldStopEarly) {
              done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl, totalSize });
            } else {
              done(null);
            }
          });
        },
        );
      } catch {
        done(null);
        return;
      }

      onAbort = () => {
        req.destroy();
        done(null);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        req.destroy();
        done(null);
      }, timeoutMs);

      req.on('error', () => done(null));
      req.end();
    });
  }

  private async fetchTracksAtOffset(
    finalUrl: string,
    offset: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ tracks: ProbedSubtitleTrack[]; bytesRead: number } | null> {
    if (offset <= 0 || signal?.aborted) return null;
    const first = await this.fetchRangeIncremental(
      finalUrl,
      offset,
      offset + MAX_SEEK_BYTES - 1,
      timeoutMs,
      signal,
      (buf) => parseMatroskaSubtitleTracks(buf).tracksComplete,
    );
    if (!first || first.buffer.length <= 8) return null;

    const parsed = parseMatroskaSubtitleTracks(first.buffer);
    if (!parsed.foundTracks) return null;

    if (signal?.aborted) return null;
    if (parsed.tracksComplete) {
      return { tracks: parsed.tracks, bytesRead: first.buffer.length };
    }

    // Tracks exceeded MAX_SEEK_BYTES (rare, e.g. 40+ styled ASS tracks) — fetch exact remainder
    const nextStart = offset + first.buffer.length;
    const targetEnd = parsed.tracksEndOffset
      ? Math.min(offset + parsed.tracksEndOffset - 1, nextStart + MAX_CONTINUATION_BYTES - 1)
      : nextStart + MAX_SEEK_BYTES - 1;
    if (targetEnd >= nextStart) {
      const more = await this.fetchRangeIncremental(
        finalUrl,
        nextStart,
        targetEnd,
        timeoutMs,
        signal,
      );
      if (!signal?.aborted && more && more.buffer.length > 0) {
        const combined = Buffer.concat([first.buffer, more.buffer]);
        const reparsed = parseMatroskaSubtitleTracks(combined);
        if (reparsed.foundTracks && reparsed.tracksComplete) {
          return {
            tracks: reparsed.tracks,
            bytesRead: first.buffer.length + more.buffer.length,
          };
        }
      }
    }

    return null;
  }

  /**
   * Probes an HTTP(S) MKV/WebM/MP4 stream's embedded subtitle tracks in-memory
   * without spawning ffprobe.
   *
   * Speed architecture:
   * - Requests a tiny 32 KiB head (`Range: bytes=0-32767`) and lets it complete cleanly so
   *   warm TLS sockets are reused across up to 64 concurrent keep-alive connections!
   * - Uses cached IPv4 DNS so concurrent probes to the same Debrid/CDN host never block.
   * - Automatically fetches exact continuation bytes if a multi-language MKV `Tracks`
   *   element or MP4 `moov` atom spans past 32 KiB.
   * - Follows both primary and secondary Matroska `SeekHead` pointers and fetches the
   *   end-of-file tail for non-faststart MP4s whose `moov` sits behind `mdat`.
   */
  async probeUrl(
    rawUrl: string,
    timeoutMs = 1800,
    signal?: AbortSignal,
  ): Promise<FastProbeResult | null> {
    const detailed = await this.probeUrlDetailed(rawUrl, timeoutMs, signal);
    return detailed.result;
  }

  /**
   * Like `probeUrl()`, but also surfaces non-2xx HTTP status codes (e.g. 429, 500, 503)
   * so callers can immediately trip a Debrid/TorBox circuit breaker instead of retrying.
   */
  async probeUrlDetailed(
    rawUrl: string,
    timeoutMs = 1800,
    signal?: AbortSignal,
  ): Promise<FastProbeDetailedResult> {
    const statusOut: { httpStatus?: number } = {};
    const head = await this.fetchRangeIncremental(
      rawUrl,
      0,
      INITIAL_HEAD_BYTES - 1,
      timeoutMs,
      signal,
      (buf) => {
        const mkv = parseMatroskaSubtitleTracks(buf);
        if (mkv.isMatroska) {
          if (mkv.tracksComplete) return true;
          if (
            mkv.seekTracksAbsoluteOffset !== undefined &&
            mkv.seekTracksAbsoluteOffset > INITIAL_HEAD_BYTES - 4096
          ) {
            return true;
          }
          return false;
        }
        const mp4 = parseMp4SubtitleTracks(buf);
        if (mp4.isMp4) {
          return mp4.moovComplete;
        }
        // Not MKV and not MP4 — abort early if server ignored Range
        return buf.length >= 4096;
      },
      0,
      statusOut,
    );
    if (!head || head.buffer.length < 16) {
      return { result: null, httpStatus: statusOut.httpStatus };
    }

    const result = await this.parseHeadAndFollowups(head, timeoutMs, signal);
    return { result, httpStatus: statusOut.httpStatus };
  }

  private async parseHeadAndFollowups(
    head: { buffer: Buffer; finalUrl: string; totalSize?: number },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<FastProbeResult | null> {
    let bytesRead = head.buffer.length;

    const mkv = parseMatroskaSubtitleTracks(head.buffer);
    if (mkv.isMatroska) {
      if (mkv.foundTracks) {
        if (signal?.aborted) return null;
        if (mkv.tracksComplete) {
          return { tracks: mkv.tracks, finalUrl: head.finalUrl, bytesRead };
        }
        // Tracks started within the first 32 KiB but extended past it (very common on
        // 30+ language Netflix/Disney+ WEB-DLs where Arabic sits near the end of Tracks!).
        const contStart = head.buffer.length;
        const contEnd = mkv.tracksEndOffset
          ? Math.min(mkv.tracksEndOffset - 1, contStart + MAX_CONTINUATION_BYTES - 1)
          : contStart + MAX_SEEK_BYTES - 1;
        if (contEnd >= contStart) {
          const more = await this.fetchRangeIncremental(
            head.finalUrl,
            contStart,
            contEnd,
            timeoutMs,
            signal,
          );
          if (!signal?.aborted && more && more.buffer.length > 0) {
            bytesRead += more.buffer.length;
            const combined = Buffer.concat([head.buffer, more.buffer]);
            const fullMkv = parseMatroskaSubtitleTracks(combined);
            if (fullMkv.foundTracks && fullMkv.tracksComplete) {
              return { tracks: fullMkv.tracks, finalUrl: head.finalUrl, bytesRead };
            }
          }
        }
        return null;
      }

      // Direct SeekHead jump to Tracks (e.g. anime with fonts/attachments before Tracks)
      if (mkv.seekTracksAbsoluteOffset !== undefined && mkv.seekTracksAbsoluteOffset > 0) {
        const jumped = await this.fetchTracksAtOffset(
          head.finalUrl,
          mkv.seekTracksAbsoluteOffset,
          timeoutMs,
          signal,
        );
        if (jumped) {
          return {
            tracks: jumped.tracks,
            finalUrl: head.finalUrl,
            bytesRead: bytesRead + jumped.bytesRead,
          };
        }
      }

      // Secondary SeekHead jump (some muxers put Tracks at EOF referenced by a second SeekHead)
      if (
        mkv.seekHeadAbsoluteOffset !== undefined &&
        mkv.seekHeadAbsoluteOffset > 0 &&
        mkv.segmentDataStart !== undefined &&
        !signal?.aborted
      ) {
        const secHead = await this.fetchRangeIncremental(
          head.finalUrl,
          mkv.seekHeadAbsoluteOffset,
          mkv.seekHeadAbsoluteOffset + 8191,
          timeoutMs,
          signal,
        );
        if (secHead && secHead.buffer.length > 8) {
          bytesRead += secHead.buffer.length;
          const secTargets = parseSeekHeadBuffer(secHead.buffer);
          if (secTargets.tracksRelOffset !== undefined) {
            const absTracks = mkv.segmentDataStart + secTargets.tracksRelOffset;
            const jumped = await this.fetchTracksAtOffset(
              head.finalUrl,
              absTracks,
              timeoutMs,
              signal,
            );
            if (jumped) {
              return {
                tracks: jumped.tracks,
                finalUrl: head.finalUrl,
                bytesRead: bytesRead + jumped.bytesRead,
              };
            }
          }
        }
      }

      return null;
    }

    const mp4 = parseMp4SubtitleTracks(head.buffer);
    if (mp4.isMp4) {
      if (mp4.foundMoov) {
        if (signal?.aborted) return null;
        if (mp4.moovComplete) {
          return { tracks: mp4.tracks, finalUrl: head.finalUrl, bytesRead };
        }
        const contStart = head.buffer.length;
        const contEnd = mp4.moovEndOffset
          ? Math.min(mp4.moovEndOffset - 1, contStart + MAX_CONTINUATION_BYTES - 1)
          : contStart + MAX_SEEK_BYTES - 1;
        if (contEnd >= contStart) {
          const more = await this.fetchRangeIncremental(
            head.finalUrl,
            contStart,
            contEnd,
            timeoutMs,
            signal,
          );
          if (!signal?.aborted && more && more.buffer.length > 0) {
            bytesRead += more.buffer.length;
            const combined = Buffer.concat([head.buffer, more.buffer]);
            const fullMp4 = parseMp4SubtitleTracks(combined);
            if (fullMp4.foundMoov && fullMp4.moovComplete) {
              return { tracks: fullMp4.tracks, finalUrl: head.finalUrl, bytesRead };
            }
          }
        }
        return null;
      }

      // Non-faststart MP4/M4V: `moov` is at the end of the file after `mdat`!
      if (head.totalSize && head.totalSize > head.buffer.length && !signal?.aborted) {
        const tailStart = Math.max(head.buffer.length, head.totalSize - MP4_TAIL_BYTES);
        const tailEnd = head.totalSize - 1;
        const tail = await this.fetchRangeIncremental(
          head.finalUrl,
          tailStart,
          tailEnd,
          timeoutMs,
          signal,
        );
        if (!signal?.aborted && tail && tail.buffer.length > 16) {
          bytesRead += tail.buffer.length;
          const tailMoov = parseMp4MoovFromTailBuffer(tail.buffer);
          if (tailMoov.foundMoov && tailMoov.moovComplete) {
            return { tracks: tailMoov.tracks, finalUrl: head.finalUrl, bytesRead };
          }
        }
      }
    }

    return null;
  }

  dispose(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}
