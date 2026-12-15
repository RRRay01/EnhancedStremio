import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { join } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import {
  findBestSyncOffset,
  parseFfmpegSilenceDetect,
  parseSubtitleIntervals,
} from '../shared/subtitleSyncAlgorithm';
import type { SubtitleSyncRequest, SubtitleSyncResult } from '../shared/types';

export function findLocalFfmpegPath(): string | null {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const candidates = [
    process.env.FFMPEG_BIN ?? '',
    localAppData ? join(localAppData, 'Programs', 'Stremio', 'ffmpeg.exe') : '',
    join(programFiles, 'Stremio', 'ffmpeg.exe'),
    localAppData ? join(localAppData, 'Programs', 'LNV', 'Stremio-4', 'ffmpeg.exe') : '',
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

const ipv4HttpAgent = new http.Agent({ keepAlive: true, family: 4 });
const ipv4HttpsAgent = new https.Agent({ keepAlive: true, family: 4 });

/**
 * Downloads an external subtitle file (SRT / WebVTT / ASS) over IPv4-first HTTP(S),
 * following redirects and transparently decompressing gzip/deflate responses.
 */
function fetchExternalSubtitleText(rawUrl: string, redirectsLeft = 5): Promise<string | null> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      resolve(null);
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      resolve(null);
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    let settled = false;
    const done = (val: string | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = lib.request(
      parsed,
      {
        method: 'GET',
        agent: isHttps ? ipv4HttpsAgent : ipv4HttpAgent,
        headers: {
          'User-Agent': 'Stremio/5.0',
          'Accept-Encoding': 'gzip, deflate',
        },
        timeout: 10_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          try {
            const nextUrl = new URL(res.headers.location, parsed).toString();
            void fetchExternalSubtitleText(nextUrl, redirectsLeft - 1).then(done);
          } catch {
            done(null);
          }
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          done(null);
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        const MAX_BYTES = 5 * 1024 * 1024;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= MAX_BYTES) {
            chunks.push(chunk);
          } else {
            req.destroy();
            done(null);
          }
        });
        res.on('aborted', () => done(null));
        res.on('close', () => {
          if (!res.complete) done(null);
        });
        res.on('end', () => {
          try {
            let buf: Buffer = Buffer.concat(chunks);
            const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
            const maxOut = MAX_BYTES * 4;
            if (enc.includes('gzip') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
              buf = gunzipSync(buf, { maxOutputLength: maxOut });
            } else if (enc.includes('deflate')) {
              buf = inflateSync(buf, { maxOutputLength: maxOut });
            }
            let text: string;
            if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
              const payload = buf.subarray(2);
              text = payload.subarray(0, payload.length & ~1).toString('utf16le');
            } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
              const payload = buf.subarray(2);
              const even = Buffer.from(payload.subarray(0, payload.length & ~1));
              even.swap16();
              text = even.toString('utf16le');
            } else {
              text = buf.toString('utf8');
            }
            done(text.length > 40 ? text : null);
          } catch {
            done(null);
          }
        });
        res.on('error', () => done(null));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      done(null);
    });
    req.on('error', () => done(null));
    req.end();
  });
}

const MAX_FFMPEG_BUFFER_BYTES = 4 * 1024 * 1024;

function runFfmpegCapture(
  ffmpegPath: string,
  args: string[],
  timeoutMs: number,
  onChild?: (child: ChildProcess | null) => void,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onChild?.(child);

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onChild?.(null);
      resolve({
        stdout: Buffer.concat(outChunks, outBytes).toString('utf8'),
        stderr: Buffer.concat(errChunks, errBytes).toString('utf8'),
        exitCode: code,
      });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes < MAX_FFMPEG_BUFFER_BYTES) {
        const take = Math.min(chunk.byteLength, MAX_FFMPEG_BUFFER_BYTES - outBytes);
        outChunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
        outBytes += take;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < MAX_FFMPEG_BUFFER_BYTES) {
        const take = Math.min(chunk.byteLength, MAX_FFMPEG_BUFFER_BYTES - errBytes);
        errChunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
        errBytes += take;
      }
    });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code));
  });
}

export interface ActiveSyncMediaSource {
  mediaUrl: string | null;
  hasEmbeddedSubs: boolean;
  embeddedSubStreamIndex?: number;
  externalSubUrl?: string | null;
  selectedSubIsEmbedded?: boolean;
  currentTimeSec?: number;
}

/**
 * Local Auto-Sync Subtitles service using Stremio's bundled `ffmpeg.exe` + `LocalStreamProxy`.
 *
 * Strategy:
 * 1. Resolve external subtitle text from the renderer (HTML5 mode) OR directly from `libmpv`'s
 *    active external subtitle track URL (native `libmpv` mode).
 * 2. Fast path (~2-5s, +-50ms accuracy): Fast-seek (`-ss` + `-copyts`) a 75s window around the
 *    current playback position, extract an embedded text subtitle track, and cross-correlate
 *    speech intervals across languages.
 * 3. Audio fallback (~3-6s, +-150ms accuracy): If no embedded text subtitle track exists,
 *    run `ffmpeg -af silencedetect` on a 75s window around `currentTimeSec` and correlate.
 */
export class SubtitleSyncService {
  private readonly ffmpegPath: string | null;
  private activeChild: ChildProcess | null = null;
  private runSeq = 0;

  constructor(private readonly getActiveMediaSource: () => ActiveSyncMediaSource) {
    this.ffmpegPath = findLocalFfmpegPath();
  }

  private killActiveChild(): void {
    if (this.activeChild) {
      try {
        this.activeChild.kill('SIGKILL');
      } catch {
        // Ignore
      }
      this.activeChild = null;
    }
  }

  dispose(): void {
    this.runSeq++;
    this.killActiveChild();
    ipv4HttpAgent.destroy();
    ipv4HttpsAgent.destroy();
  }

  async autoSync(
    request: SubtitleSyncRequest,
    overrideSource?: ActiveSyncMediaSource,
  ): Promise<SubtitleSyncResult> {
    const mySeq = ++this.runSeq;
    this.killActiveChild();
    const source = overrideSource ?? this.getActiveMediaSource();
    if (!source.mediaUrl) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Start playing a video first to auto-sync subtitles.',
      };
    }

    const tryFetchSubUrl = async (rawUrl: string): Promise<ReturnType<typeof parseSubtitleIntervals>> => {
      const direct = await fetchExternalSubtitleText(rawUrl);
      if (direct) {
        const parsed = parseSubtitleIntervals(direct);
        if (parsed.length >= 5) return parsed;
      }
      // Fallback via Stremio's local streaming server converter (handles .zip, .gz, CP1256, UTF-16, SUB/IDX, etc.)
      if (!/^http:\/\/(?:127\.0\.0\.1|localhost):11470\/subtitles\.vtt/i.test(rawUrl)) {
        const convertedUrl = `http://127.0.0.1:11470/subtitles.vtt?from=${encodeURIComponent(rawUrl)}`;
        const converted = await fetchExternalSubtitleText(convertedUrl);
        if (converted) {
          const parsed = parseSubtitleIntervals(converted);
          if (parsed.length >= 5) return parsed;
        }
      }
      return [];
    };

    let targetIntervals: ReturnType<typeof parseSubtitleIntervals> = [];
    let hadAnySource = false;

    if (typeof request.subtitleUrl === 'string' && /^https?:\/\//i.test(request.subtitleUrl)) {
      hadAnySource = true;
      targetIntervals = await tryFetchSubUrl(request.subtitleUrl);
    }

    if (
      targetIntervals.length < 5 &&
      typeof request.subtitleText === 'string' &&
      request.subtitleText.trim().length > 40
    ) {
      hadAnySource = true;
      const parsed = parseSubtitleIntervals(request.subtitleText);
      if (parsed.length > targetIntervals.length) {
        targetIntervals = parsed;
      }
    }

    if (
      targetIntervals.length < 5 &&
      source.externalSubUrl &&
      source.externalSubUrl !== request.subtitleUrl
    ) {
      hadAnySource = true;
      const parsed = await tryFetchSubUrl(source.externalSubUrl);
      if (parsed.length > targetIntervals.length) {
        targetIntervals = parsed;
      }
    }

    if (!hadAnySource) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: source.selectedSubIsEmbedded
          ? 'The active subtitle is embedded in the video (already synced). Select an external subtitle first.'
          : 'Load an external subtitle (e.g. SubSource / SubDL / OpenSubtitles) first.',
      };
    }

    if (targetIntervals.length < 5) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: targetIntervals.length,
        message: 'Active external subtitle has too few cues to auto-sync.',
      };
    }

    if (!this.ffmpegPath) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Local ffmpeg.exe was not found in Stremio installation.',
      };
    }

    const rawCurrent =
      Number.isFinite(request.currentTimeSec) && request.currentTimeSec > 0
        ? request.currentTimeSec
        : (source.currentTimeSec ?? 0);
    const current = Number.isFinite(rawCurrent) ? Math.max(0, rawCurrent) : 0;
    const windowDuration = 75;
    const primaryStart = Math.max(0, Math.floor(current - 15));

    // Method 1: Fast embedded-subtitle cross-correlation (works across ANY languages!)
    if (source.hasEmbeddedSubs) {
      const subIdx = source.embeddedSubStreamIndex ?? 0;
      const candidateStarts = primaryStart < 180 ? [primaryStart, 180] : [primaryStart];

      for (const winStart of candidateStarts) {
        if (mySeq !== this.runSeq) {
          return {
            ok: false,
            offsetSec: 0,
            confidence: 0,
            method: 'none',
            matchedCues: 0,
            message: 'Auto-sync superseded by a newer request.',
          };
        }
        const extracted = await runFfmpegCapture(
          this.ffmpegPath,
          [
            '-nostdin',
            '-loglevel',
            'error',
            '-ss',
            String(winStart),
            '-copyts',
            '-i',
            source.mediaUrl,
            '-t',
            String(windowDuration),
            '-vn',
            '-an',
            '-map',
            `0:s:${subIdx}`,
            '-f',
            'srt',
            'pipe:1',
          ],
          20_000,
          (child) => {
            if (mySeq === this.runSeq) this.activeChild = child;
          },
        );

        const refIntervals = parseSubtitleIntervals(extracted.stdout);
        if (refIntervals.length >= 5) {
          const result = findBestSyncOffset(refIntervals, targetIntervals, {
            stepSec: 0.05,
            maxOffsetSec: 30,
            windowStartSec: winStart,
            windowEndSec: winStart + windowDuration,
          });
          if (result.confidence >= 0.25) {
            const sign = result.offsetSec >= 0 ? '+' : '';
            return {
              ok: true,
              offsetSec: result.offsetSec,
              confidence: result.confidence,
              method: 'embedded-reference',
              matchedCues: result.matchedCues,
              message: `Synced ${sign}${result.offsetSec.toFixed(2)}s (${Math.round(result.confidence * 100)}% match via embedded track)`,
            };
          }
        }
      }
    }

    // Method 2: Audio speech/silence cross-correlation fallback
    if (mySeq !== this.runSeq) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Auto-sync superseded by a newer request.',
      };
    }
    const audioRun = await runFfmpegCapture(
      this.ffmpegPath,
      [
        '-nostdin',
        '-ss',
        String(primaryStart),
        '-i',
        source.mediaUrl,
        '-t',
        String(windowDuration),
        '-vn',
        '-sn',
        '-af',
        'silencedetect=n=-30dB:d=0.35',
        '-f',
        'null',
        '-',
      ],
      20_000,
      (child) => {
        if (mySeq === this.runSeq) this.activeChild = child;
      },
    );

    const speechIntervals = parseFfmpegSilenceDetect(
      audioRun.stderr,
      primaryStart,
      windowDuration,
    );

    if (speechIntervals.length >= 4) {
      const result = findBestSyncOffset(speechIntervals, targetIntervals, {
        stepSec: 0.1,
        maxOffsetSec: 20,
        windowStartSec: primaryStart,
        windowEndSec: primaryStart + windowDuration,
      });
      if (result.confidence >= 0.22) {
        const sign = result.offsetSec >= 0 ? '+' : '';
        return {
          ok: true,
          offsetSec: result.offsetSec,
          confidence: result.confidence,
          method: 'audio-silence',
          matchedCues: result.matchedCues,
          message: `Synced ${sign}${result.offsetSec.toFixed(2)}s (${Math.round(result.confidence * 100)}% match via audio speech)`,
        };
      }
    }

    return {
      ok: false,
      offsetSec: 0,
      confidence: 0,
      method: 'none',
      matchedCues: 0,
      message: 'Could not find a high-confidence alignment. Try nudging manually by +-0.1s.',
    };
  }
}
