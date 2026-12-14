import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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

function runFfmpegCapture(
  ffmpegPath: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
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
      if (outChunks.length < 256) outChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errChunks.length < 256) errChunks.push(chunk);
    });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code));
  });
}

export interface ActiveSyncMediaSource {
  mediaUrl: string | null;
  hasEmbeddedSubs: boolean;
}

/**
 * Local Auto-Sync Subtitles service using Stremio's bundled `ffmpeg.exe` + `LocalStreamProxy`.
 *
 * Strategy:
 * 1. Fast path (~1-2s, +-50ms accuracy): If the playing MKV has ANY embedded subtitle track,
 *    extract its timestamps and cross-correlate speech intervals across languages.
 * 2. Audio fallback (~3-5s, +-150ms accuracy): If no embedded subtitle track exists,
 *    run `ffmpeg -af silencedetect` on a 3-minute window around `currentTimeSec` and correlate.
 */
export class SubtitleSyncService {
  private readonly ffmpegPath: string | null;

  constructor(private readonly getActiveMediaSource: () => ActiveSyncMediaSource) {
    this.ffmpegPath = findLocalFfmpegPath();
  }

  async autoSync(
    request: SubtitleSyncRequest,
    overrideSource?: ActiveSyncMediaSource,
  ): Promise<SubtitleSyncResult> {
    const targetIntervals = parseSubtitleIntervals(request.subtitleText);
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

    // Method 1: Fast embedded-subtitle cross-correlation (works across ANY languages!)
    if (source.hasEmbeddedSubs) {
      const extracted = await runFfmpegCapture(
        this.ffmpegPath,
        [
          '-nostdin',
          '-loglevel',
          'error',
          '-i',
          source.mediaUrl,
          '-map',
          '0:s:0',
          '-t',
          '900',
          '-f',
          'srt',
          'pipe:1',
        ],
        9000,
      );

      const refIntervals = parseSubtitleIntervals(extracted.stdout);
      if (refIntervals.length >= 5) {
        const result = findBestSyncOffset(refIntervals, targetIntervals, {
          stepSec: 0.05,
          maxOffsetSec: 30,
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

    // Method 2: Audio speech/silence cross-correlation fallback
    const current = Number.isFinite(request.currentTimeSec) ? Math.max(0, request.currentTimeSec) : 0;
    const windowDuration = 180;
    const windowStart = Math.max(0, Math.floor(current - 45));

    const audioRun = await runFfmpegCapture(
      this.ffmpegPath,
      [
        '-nostdin',
        '-ss',
        String(windowStart),
        '-t',
        String(windowDuration),
        '-i',
        source.mediaUrl,
        '-vn',
        '-sn',
        '-af',
        'silencedetect=n=-30dB:d=0.35',
        '-f',
        'null',
        '-',
      ],
      12000,
    );

    const speechIntervals = parseFfmpegSilenceDetect(
      audioRun.stderr,
      windowStart,
      windowDuration,
    );

    if (speechIntervals.length >= 4) {
      const result = findBestSyncOffset(speechIntervals, targetIntervals, {
        stepSec: 0.1,
        maxOffsetSec: 20,
        windowStartSec: windowStart,
        windowEndSec: windowStart + windowDuration,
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
