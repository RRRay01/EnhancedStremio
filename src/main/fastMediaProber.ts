import http from 'node:http';
import https from 'node:https';
import type { ProbedSubtitleTrack } from '../shared/types';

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

    if (sizeRes.unknown || elemEnd <= pos) break;
    pos = elemEnd;
  }

  if (trackType !== TRACK_TYPE_SUBTITLE) return null;
  const { codec, isAss } = normalizeMkvCodec(codecId);
  const lang = (languageIetf || language || 'und').split('-')[0].toLowerCase();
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

    if (sizeRes.unknown || elemEnd <= pos) break;
    pos = elemEnd;
  }
  return subs;
}

function parseSeekHeadForTracks(buf: Buffer, start: number, end: number): number | undefined {
  let pos = start;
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
        if (sSize.unknown || sEnd <= sPos) break;
        sPos = sEnd;
      }
      if (targetId === EBML_ID_TRACKS && seekOffset >= 0) {
        return seekOffset;
      }
    }

    if (sizeRes.unknown || elemEnd <= pos) break;
    pos = elemEnd;
  }
  return undefined;
}

export interface MatroskaProbeParseResult {
  isMatroska: boolean;
  foundTracks: boolean;
  tracksComplete: boolean;
  tracks: ProbedSubtitleTrack[];
  seekTracksAbsoluteOffset?: number;
}

/**
 * Pure in-memory Matroska/WebM EBML parser.
 * Supports incremental streaming checks (`tracksComplete`) so HTTP probes can abort
 * as soon as the full `Tracks` element arrives (typically 8–24 KiB) or jump immediately
 * via `SeekHead` when fonts/attachments precede `Tracks`.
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
      };
    }
  }

  if (!firstId || firstId.id !== EBML_ID_HEADER) {
    return { isMatroska: false, foundTracks: false, tracksComplete: false, tracks: [] };
  }

  let pos = 0;
  let segmentDataStart = -1;
  let seekTracksRelOffset: number | undefined;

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
          };
        }
        if (cId.id === EBML_ID_SEEKHEAD && seekTracksRelOffset === undefined) {
          seekTracksRelOffset = parseSeekHeadForTracks(buf, childPos, cEnd);
        }

        if (cSize.unknown || cEnd <= childPos) break;
        childPos = cEnd;
      }
      break;
    }

    const nextPos = sizeRes.unknown ? buf.length : pos + sizeRes.value;
    if (nextPos <= pos) break;
    pos = nextPos;
  }

  return {
    isMatroska: true,
    foundTracks: false,
    tracksComplete: false,
    tracks: [],
    seekTracksAbsoluteOffset:
      segmentDataStart >= 0 && seekTracksRelOffset !== undefined
        ? segmentDataStart + seekTracksRelOffset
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
  onBox: (type: string, dataStart: number, boxEnd: number, complete: boolean) => void,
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
    const complete = pos + size <= end;
    const boxEnd = Math.min(end, pos + size);
    onBox(type, pos + headerLen, boxEnd, complete);
    if (!complete) break;
    pos += size;
  }
}

/**
 * Pure in-memory MP4/M4V `moov -> trak -> mdia` subtitle track parser.
 */
export function parseMp4SubtitleTracks(buf: Buffer): {
  isMp4: boolean;
  foundMoov: boolean;
  moovComplete: boolean;
  tracks: ProbedSubtitleTrack[];
} {
  if (buf.length < 12) return { isMp4: false, foundMoov: false, moovComplete: false, tracks: [] };
  const ftyp = buf.toString('ascii', 4, 8);
  const isMp4 = ftyp === 'ftyp' || ftyp === 'moov' || ftyp === 'wide' || ftyp === 'free';
  if (!isMp4) return { isMp4: false, foundMoov: false, moovComplete: false, tracks: [] };

  let foundMoov = false;
  let moovComplete = false;
  const tracks: ProbedSubtitleTrack[] = [];

  parseMp4Boxes(buf, 0, buf.length, (type, dataStart, boxEnd, complete) => {
    if (type !== 'moov') return;
    foundMoov = true;
    moovComplete = complete;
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
  });

  return { isMp4: true, foundMoov, moovComplete, tracks };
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
    if (mkv.foundTracks) {
      return { parsed: true, tracks: mkv.tracks };
    }
    return {
      parsed: false,
      tracks: [],
      seekTracksAbsoluteOffset: mkv.seekTracksAbsoluteOffset,
    };
  }
  const mp4 = parseMp4SubtitleTracks(buf);
  if (mp4.isMp4 && mp4.foundMoov) {
    return { parsed: true, tracks: mp4.tracks };
  }
  return { parsed: false, tracks: [] };
}

export interface FastProbeResult {
  tracks: ProbedSubtitleTrack[];
  finalUrl: string;
  bytesRead: number;
}

const MAX_HEADER_BYTES = 256 * 1024;
const MAX_SEEK_BYTES = 96 * 1024;
const MAX_REDIRECTS = 5;

export class FastMediaProber {
  private readonly httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 16,
    family: 4,
  });

  private readonly httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 16,
    family: 4,
  });

  private fetchRangeIncremental(
    rawUrl: string,
    start: number,
    end: number,
    timeoutMs: number,
    signal?: AbortSignal,
    shouldStopEarly?: (buf: Buffer) => boolean,
    redirectDepth = 0,
  ): Promise<{ buffer: Buffer; finalUrl: string } | null> {
    if (signal?.aborted || redirectDepth > MAX_REDIRECTS) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        resolve(null);
        return;
      }

      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const maxLen = Math.max(1, end - start + 1);
      let settled = false;
      const done = (result: { buffer: Buffer; finalUrl: string } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const req = mod.request(
        parsed,
        {
          method: 'GET',
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          headers: {
            Range: `bytes=${start}-${end}`,
            'User-Agent': 'StremioEnhanced/1.3',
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
              ).then(done);
            } catch {
              done(null);
            }
            return;
          }

          if (status !== 200 && status !== 206) {
            res.resume();
            done(null);
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          let lastCheckAt = 0;

          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            const remaining = maxLen - total;
            if (remaining <= 0) {
              res.destroy();
              done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl });
              return;
            }
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            chunks.push(slice);
            total += slice.length;

            if (total >= maxLen) {
              res.destroy();
              done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl });
              return;
            }

            // Incrementally check whether we already have the complete Tracks/moov or a far SeekHead offset
            if (shouldStopEarly && total >= 2048 && total - lastCheckAt >= 2048) {
              lastCheckAt = total;
              const current = Buffer.concat(chunks, total);
              if (shouldStopEarly(current)) {
                res.destroy();
                done({ buffer: current, finalUrl: rawUrl });
              }
            }
          });
          res.on('end', () => {
            done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl });
          });
          res.on('error', () => {
            if (total > 0 && shouldStopEarly) {
              done({ buffer: Buffer.concat(chunks, total), finalUrl: rawUrl });
            } else {
              done(null);
            }
          });
        },
      );

      const onAbort = () => {
        req.destroy();
        done(null);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        req.destroy();
        done(null);
      }, timeoutMs);

      req.on('error', () => done(null));
      req.end();
    });
  }

  /**
   * Probes an HTTP(S) MKV/WebM/MP4 stream's embedded subtitle tracks in-memory
   * without spawning ffprobe. Stops streaming as soon as `Tracks` is complete
   * (often 8–24 KiB) or jumps directly to `SeekHead`'s Tracks offset.
   */
  async probeUrl(
    rawUrl: string,
    timeoutMs = 2600,
    signal?: AbortSignal,
  ): Promise<FastProbeResult | null> {
    const head = await this.fetchRangeIncremental(
      rawUrl,
      0,
      MAX_HEADER_BYTES - 1,
      timeoutMs,
      signal,
      (buf) => {
        const mkv = parseMatroskaSubtitleTracks(buf);
        if (mkv.isMatroska) {
          if (mkv.tracksComplete) return true;
          // If SeekHead tells us Tracks sits past MAX_HEADER_BYTES (e.g. after 10MB of anime fonts),
          // stop immediately after the first few KiB and jump straight there!
          if (
            mkv.seekTracksAbsoluteOffset !== undefined &&
            mkv.seekTracksAbsoluteOffset > MAX_HEADER_BYTES - 4096
          ) {
            return true;
          }
          return false;
        }
        const mp4 = parseMp4SubtitleTracks(buf);
        if (mp4.isMp4) {
          return mp4.moovComplete;
        }
        // Not MKV and not MP4 — no reason to keep downloading 256 KiB
        return buf.length >= 4096;
      },
    );
    if (!head || head.buffer.length < 16) return null;

    const mkv = parseMatroskaSubtitleTracks(head.buffer);
    if (mkv.isMatroska) {
      if (mkv.foundTracks) {
        return { tracks: mkv.tracks, finalUrl: head.finalUrl, bytesRead: head.buffer.length };
      }
      if (
        mkv.seekTracksAbsoluteOffset !== undefined &&
        mkv.seekTracksAbsoluteOffset > 0 &&
        !signal?.aborted
      ) {
        const tail = await this.fetchRangeIncremental(
          head.finalUrl,
          mkv.seekTracksAbsoluteOffset,
          mkv.seekTracksAbsoluteOffset + MAX_SEEK_BYTES - 1,
          timeoutMs,
          signal,
          (buf) => parseMatroskaSubtitleTracks(buf).tracksComplete,
        );
        if (tail && tail.buffer.length > 8) {
          const parsedTail = parseMatroskaSubtitleTracks(tail.buffer);
          if (parsedTail.foundTracks) {
            return {
              tracks: parsedTail.tracks,
              finalUrl: head.finalUrl,
              bytesRead: head.buffer.length + tail.buffer.length,
            };
          }
        }
      }
      return null;
    }

    const mp4 = parseMp4SubtitleTracks(head.buffer);
    if (mp4.isMp4 && mp4.foundMoov) {
      return { tracks: mp4.tracks, finalUrl: head.finalUrl, bytesRead: head.buffer.length };
    }

    return null;
  }

  dispose(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}
