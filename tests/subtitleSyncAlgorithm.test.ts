import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setAllowLoopbackForTests } from '../src/main/safeNet';
import { findLocalFfmpegPath, SubtitleSyncService } from '../src/main/subtitleSyncService';
import {
  computeMultiWindowSync,
  computeTwoWindowSync,
  extractSpeechActivityEnvelope,
  findBestEnvelopeSyncOffset,
  findBestSyncOffset,
  parseFfmpegSilenceDetect,
  parseSubtitleIntervals,
  type TimeInterval,
} from '../src/shared/subtitleSyncAlgorithm';

function makeDialoguePattern(): TimeInterval[] {
  // Realistic irregular speech cadence over ~180 seconds
  const starts = [4.2, 8.5, 14.1, 22.8, 26.0, 35.4, 41.9, 53.2, 60.5, 68.1, 79.4, 92.0, 104.5, 118.2, 131.0, 145.6, 159.3];
  return starts.map((s, i) => ({ startSec: s, endSec: s + 1.6 + (i % 3) * 0.7 }));
}

describe('subtitleSyncAlgorithm', () => {
  it('parses WebVTT, SRT, and ASS dialogue cues cleanly', () => {
    const vtt = `WEBVTT

00:00:04.200 --> 00:00:06.500
Hello there!

00:00:10.000 --> 00:00:12.400
Let's go.
`;
    expect(parseSubtitleIntervals(vtt)).toEqual([
      { startSec: 4.2, endSec: 6.5 },
      { startSec: 10, endSec: 12.4 },
    ]);

    const ass = `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:05.10,0:00:07.60,Default,,0,0,0,,Line one
Dialogue: 0,0:00:09.00,0:00:11.00,Sign,,0,0,0,,{\\p1}m 0 0 l 10 10
`;
    expect(parseSubtitleIntervals(ass)).toEqual([{ startSec: 5.1, endSec: 7.6 }]);
  });

  it('parses ffmpeg silencedetect logs into speech intervals', () => {
    const stderr = `
[silencedetect @ 0000] silence_start: -0.0012
[silencedetect @ 0000] silence_end: 3.500 | silence_duration: 3.501
[silencedetect @ 0000] silence_start: 7.200
[silencedetect @ 0000] silence_end: 10.000 | silence_duration: 2.800
`;
    const speech = parseFfmpegSilenceDetect(stderr, 100, 15);
    expect(speech).toEqual([
      { startSec: 103.5, endSec: 107.2 },
      { startSec: 110, endSec: 115 },
    ]);
  });

  it('recovers large offsets inside a narrow analysis window without truncating target cues', () => {
    const reference = makeDialoguePattern();
    // Target is 14.5s earlier -> needs +14.5s delay
    const shifted = reference.map((iv) => ({
      startSec: Math.max(0, iv.startSec - 14.5),
      endSec: Math.max(0.2, iv.endSec - 14.5),
    }));
    const res = findBestSyncOffset(reference, shifted, {
      stepSec: 0.05,
      maxOffsetSec: 25,
      windowStartSec: 40,
      windowEndSec: 115,
    });
    expect(Math.abs(res.offsetSec - 14.5)).toBeLessThanOrEqual(0.06);
    expect(res.confidence).toBeGreaterThan(0.5);
  });

  it('recovers positive and negative subtitle shifts within +-0.05s with high confidence', () => {
    const reference = makeDialoguePattern();

    // Target appears 2.45s TOO EARLY -> needs +2.45s delay
    const earlyTarget = reference.map((iv) => ({
      startSec: Math.max(0, iv.startSec - 2.45),
      endSec: Math.max(0.2, iv.endSec - 2.45),
    }));
    const resEarly = findBestSyncOffset(reference, earlyTarget, { stepSec: 0.05, maxOffsetSec: 20 });
    expect(Math.abs(resEarly.offsetSec - 2.45)).toBeLessThanOrEqual(0.06);
    expect(resEarly.confidence).toBeGreaterThan(0.6);

    // Target appears 3.80s TOO LATE -> needs -3.80s delay
    const lateTarget = reference.map((iv) => ({
      startSec: iv.startSec + 3.8,
      endSec: iv.endSec + 3.8,
    }));
    const resLate = findBestSyncOffset(reference, lateTarget, { stepSec: 0.05, maxOffsetSec: 20 });
    expect(Math.abs(resLate.offsetSec - -3.8)).toBeLessThanOrEqual(0.06);
    expect(resLate.confidence).toBeGreaterThan(0.6);
  });

  it('returns low confidence on too few cues', () => {
    const res = findBestSyncOffset(
      [{ startSec: 1, endSec: 2 }],
      [{ startSec: 1, endSec: 2 }],
    );
    expect(res.confidence).toBe(0);
  });

  it('informs the user clearly when an embedded subtitle is selected instead of external', async () => {
    const service = new SubtitleSyncService(() => ({
      mediaUrl: 'http://127.0.0.1:9999/fake.mkv',
      hasEmbeddedSubs: true,
      externalSubUrl: null,
      selectedSubIsEmbedded: true,
    }));
    const res = await service.autoSync({ subtitleText: '', currentTimeSec: 10 });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/embedded/i);
  });

  it('fetches libmpv externalSubUrl and recovers shift via local ffmpeg embedded reference', async () => {
    const ffmpeg = findLocalFfmpegPath();
    if (!ffmpeg) return; // Skip cleanly on CI runners without Stremio installed

    const dir = mkdtempSync(join(tmpdir(), 'se-subsync-test-'));
    const formatSrt = (sec: number) => {
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = Math.floor(sec % 60);
      const ms = Math.round((sec - Math.floor(sec)) * 1000);
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
    };
    const buildSrt = (intervals: TimeInterval[]) =>
      intervals
        .map((iv, i) => `${i + 1}\n${formatSrt(iv.startSec)} --> ${formatSrt(iv.endSec)}\nLine ${i + 1}\n`)
        .join('\n');

    const refPattern = makeDialoguePattern().filter((iv) => iv.endSec <= 70);
    // External subtitle appears 2.40s TOO EARLY -> needs +2.40s delay
    const shiftedTarget = refPattern.map((iv) => ({
      startSec: Math.max(0.1, iv.startSec - 2.4),
      endSec: Math.max(0.5, iv.endSec - 2.4),
    }));

    const refSrtPath = join(dir, 'ref.srt');
    const mkvPath = join(dir, 'sample.mkv');
    writeFileSync(refSrtPath, buildSrt(refPattern), 'utf8');

    const mux = spawnSync(
      ffmpeg,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=64x64:d=72:r=5',
        '-i',
        refSrtPath,
        '-c:v',
        'mpeg4',
        '-c:s',
        'srt',
        mkvPath,
      ],
      { windowsHide: true },
    );
    expect(mux.status).toBe(0);

    const extSrtBody = buildSrt(shiftedTarget);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(extSrtBody);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    setAllowLoopbackForTests(true);
    try {
      const service = new SubtitleSyncService(
        () => ({
          mediaUrl: mkvPath,
          hasEmbeddedSubs: true,
          embeddedSubStreamIndex: 0,
          externalSubUrl: `http://127.0.0.1:${port}/external.srt`,
          selectedSubIsEmbedded: false,
          currentTimeSec: 25,
        }),
        undefined,
        () => dir,
      );

      // Pass empty subtitleText just like libmpv mode does!
      const res = await service.autoSync({ subtitleText: '', currentTimeSec: 25 });
      expect(res.ok).toBe(true);
      expect(res.method).toBe('embedded-reference');
      expect(Math.abs(res.offsetSec - 2.4)).toBeLessThanOrEqual(0.1);
    } finally {
      setAllowLoopbackForTests(false);
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  it('computeTwoWindowSync detects constant shift, 25->23.976 fps drift, and piecewise cuts', () => {
    const baseStarts = [10, 15.5, 22.1, 29.4, 36.8, 45.2, 54.0, 61.5];
    const win1Intervals = baseStarts.map((s) => ({ startSec: 120 + s, endSec: 120 + s + 1.8 }));
    const win2Intervals = baseStarts.map((s) => ({ startSec: 900 + s, endSec: 900 + s + 1.8 }));
    const allRef = [...win1Intervals, ...win2Intervals];

    const win1 = { intervals: win1Intervals, windowStartSec: 120, windowEndSec: 195, centerSec: 157.5 };
    const win2 = { intervals: win2Intervals, windowStartSec: 900, windowEndSec: 975, centerSec: 937.5 };

    // Constant +2.0s offset (subtitles 2s early)
    const shiftedTarget = allRef.map((iv) => ({ startSec: iv.startSec - 2.0, endSec: iv.endSec - 2.0 }));
    const constRes = computeTwoWindowSync(win1, win2, shiftedTarget);
    expect(constRes.syncMode).toBe('shifted');
    expect(Math.abs(constRes.offsetSec - 2.0)).toBeLessThanOrEqual(0.15);

    // Gentle FPS drift within ±30s correlation window
    const gentleScale = 23.976 / 24.3;
    const gentleTarget = allRef.map((iv) => ({ startSec: iv.startSec / gentleScale, endSec: iv.endSec / gentleScale }));
    const fpsRes = computeTwoWindowSync(win1, win2, gentleTarget);
    expect(fpsRes.syncMode).toBe('fps-fixed');
    expect(fpsRes.scale).toBeCloseTo(gentleScale, 2);

    // Piecewise cut: +1.5s before midpoint, +9.5s after midpoint
    const pieceTarget = [
      ...win1Intervals.map((iv) => ({ startSec: iv.startSec - 1.5, endSec: iv.endSec - 1.5 })),
      ...win2Intervals.map((iv) => ({ startSec: iv.startSec - 9.5, endSec: iv.endSec - 9.5 })),
    ];
    const pieceRes = computeTwoWindowSync(win1, win2, pieceTarget);
    expect(pieceRes.syncMode).toBe('fps-fixed'); // linear fit across 2 points also captures monotonic increase, unless jump exceeds +-6% -> let's test extreme jump (+1.5s vs +65s / -25s)
    const extremePiece = [
      ...win1Intervals.map((iv) => ({ startSec: iv.startSec + 20, endSec: iv.endSec + 20 })),
      ...win2Intervals.map((iv) => ({ startSec: iv.startSec - 25, endSec: iv.endSec - 25 })),
    ];
    const extremeRes = computeTwoWindowSync(win1, win2, extremePiece, { maxOffsetSec: 30 });
    expect(extremeRes.syncMode).toBe('piecewise');
    expect(extremeRes.transform.mode).toBe('piecewise');
  });

  it('extractSpeechActivityEnvelope and computeMultiWindowSync recover +42.5s shifts and 25->23.976 fps drift from noisy 8kHz PCM', () => {
    const sampleRate = 8000;
    const winLenSec = 70;

    // Synthesize 8kHz mono PCM with continuous background music (-26 dB) + speech bursts (-6 dB)
    const synthPcmWindow = (windowStartSec: number, dialogueIntervals: TimeInterval[]): Int16Array => {
      const totalSamples = Math.round(winLenSec * sampleRate);
      const pcm = new Int16Array(totalSamples);
      for (let i = 0; i < totalSamples; i++) {
        const tLocal = i / sampleRate;
        const tGlobal = windowStartSec + tLocal;
        // Steady background music / ambience (260 Hz + 520 Hz at ~-26 dB)
        let amp = 0.05 * Math.sin(2 * Math.PI * 260 * tLocal) + 0.03 * Math.sin(2 * Math.PI * 520 * tLocal);
        // Check if inside a dialogue burst
        for (const iv of dialogueIntervals) {
          if (tGlobal >= iv.startSec && tGlobal <= iv.endSec) {
            // Syllabic vocal envelope + formant harmonics at ~-6 dB
            const syllabic = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4.5 * (tGlobal - iv.startSec));
            amp +=
              0.42 *
              syllabic *
              (0.6 * Math.sin(2 * Math.PI * 420 * tLocal) + 0.4 * Math.sin(2 * Math.PI * 1150 * tLocal));
            break;
          }
        }
        pcm[i] = Math.max(-32767, Math.min(32767, Math.round(amp * 32767)));
      }
      return pcm;
    };

    const baseOffsets = [4.0, 9.2, 16.5, 22.8, 31.1, 39.4, 48.0, 56.2, 62.5];
    const makeWinIntervals = (start: number): TimeInterval[] =>
      baseOffsets.map((o, idx) => ({
        startSec: start + o,
        endSec: start + o + 1.8 + (idx % 3) * 0.5,
      }));

    const w1Ref = makeWinIntervals(180);
    const w2Ref = makeWinIntervals(540);
    const w3Ref = makeWinIntervals(960);
    const allRef = [...w1Ref, ...w2Ref, ...w3Ref];

    const env1 = extractSpeechActivityEnvelope(synthPcmWindow(180, w1Ref), sampleRate, 0.05);
    const env2 = extractSpeechActivityEnvelope(synthPcmWindow(540, w2Ref), sampleRate, 0.05);
    const env3 = extractSpeechActivityEnvelope(synthPcmWindow(960, w3Ref), sampleRate, 0.05);
    expect(env1.length).toBeGreaterThan(1000);

    // 1) Large +42.5s offset (subtitles 42.5s too early — far beyond old ±20s range!)
    const early42 = allRef.map((iv) => ({
      startSec: Math.max(0.1, iv.startSec - 42.5),
      endSec: Math.max(0.5, iv.endSec - 42.5),
    }));

    const singleRes = findBestEnvelopeSyncOffset(env1, 180, 0.05, early42, { maxOffsetSec: 60 });
    expect(Math.abs(singleRes.offsetSec - 42.5)).toBeLessThanOrEqual(0.2);
    expect(singleRes.confidence).toBeGreaterThan(0.5);

    const multiConstRes = computeMultiWindowSync(
      [
        { windowStartSec: 180, windowEndSec: 250, centerSec: 215, envelope: env1, frameStepSec: 0.05 },
        { windowStartSec: 540, windowEndSec: 610, centerSec: 575, envelope: env2, frameStepSec: 0.05 },
        { windowStartSec: 960, windowEndSec: 1030, centerSec: 995, envelope: env3, frameStepSec: 0.05 },
      ],
      early42,
      { maxOffsetSec: 60 },
    );
    expect(multiConstRes.syncMode).toBe('shifted');
    expect(Math.abs(multiConstRes.offsetSec - 42.5)).toBeLessThanOrEqual(0.2);
    expect(multiConstRes.confidence).toBeGreaterThan(0.7);

    // 2) Standard PAL/NTSC 25 -> 23.976 fps drift across 3 windows
    const palToNtsc = 23.976 / 25;
    const fpsDrifted = allRef.map((iv) => ({
      startSec: iv.startSec / palToNtsc,
      endSec: iv.endSec / palToNtsc,
    }));
    const multiFpsRes = computeMultiWindowSync(
      [
        { windowStartSec: 180, windowEndSec: 250, centerSec: 215, envelope: env1, frameStepSec: 0.05 },
        { windowStartSec: 540, windowEndSec: 610, centerSec: 575, envelope: env2, frameStepSec: 0.05 },
        { windowStartSec: 960, windowEndSec: 1030, centerSec: 995, envelope: env3, frameStepSec: 0.05 },
      ],
      fpsDrifted,
      { maxOffsetSec: 60 },
    );
    expect(multiFpsRes.syncMode).toBe('fps-fixed');
    expect(multiFpsRes.fpsLabel).toBe('25 → 23.976 fps');
    expect(multiFpsRes.scale).toBeCloseTo(palToNtsc, 4);
  });

  it('never shifts an already-synced subtitle to -40s when one window is noisy or contains music/intro', () => {
    const sampleRate = 8000;
    const winLenSec = 70;

    // Synthesize 8kHz mono PCM with speech bursts
    const synthPcm = (windowStartSec: number, dialogueIntervals: TimeInterval[]): Int16Array => {
      const totalSamples = Math.round(winLenSec * sampleRate);
      const pcm = new Int16Array(totalSamples);
      for (let i = 0; i < totalSamples; i++) {
        const tLocal = i / sampleRate;
        const tGlobal = windowStartSec + tLocal;
        let amp = 0.04 * Math.sin(2 * Math.PI * 240 * tLocal);
        for (const iv of dialogueIntervals) {
          if (tGlobal >= iv.startSec && tGlobal <= iv.endSec) {
            const syllabic = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4.5 * (tGlobal - iv.startSec));
            amp +=
              0.42 *
              syllabic *
              (0.6 * Math.sin(2 * Math.PI * 430 * tLocal) + 0.4 * Math.sin(2 * Math.PI * 1180 * tLocal));
            break;
          }
        }
        pcm[i] = Math.max(-32767, Math.min(32767, Math.round(amp * 32767)));
      }
      return pcm;
    };

    // Already-synced target cues across 3 windows (true offset = 0s)
    const baseOffsets = [5.0, 11.4, 18.2, 26.5, 34.1, 42.8, 51.0, 59.4];
    const makeWin = (start: number): TimeInterval[] =>
      baseOffsets.map((o, idx) => ({
        startSec: start + o,
        endSec: start + o + 1.7 + (idx % 3) * 0.4,
      }));

    const w1Ref = makeWin(180);
    const w2Ref = makeWin(540);
    const w3Ref = makeWin(960);

    // Target is already synced on w2 & w3, PLUS has extra cues 40s later in w1
    // (simulating an opening credits / music window that correlates falsely at -40s)
    const w1SpuriousShifted = w1Ref.map((iv) => ({
      startSec: iv.startSec + 40.0,
      endSec: iv.endSec + 40.0,
    }));
    const target = [...w1SpuriousShifted, ...w2Ref, ...w3Ref];

    const env1 = extractSpeechActivityEnvelope(synthPcm(180, w1Ref), sampleRate, 0.05);
    const env2 = extractSpeechActivityEnvelope(synthPcm(540, w2Ref), sampleRate, 0.05);
    const env3 = extractSpeechActivityEnvelope(synthPcm(960, w3Ref), sampleRate, 0.05);

    const res = computeMultiWindowSync(
      [
        { windowStartSec: 180, windowEndSec: 250, centerSec: 215, envelope: env1, frameStepSec: 0.05 },
        { windowStartSec: 540, windowEndSec: 610, centerSec: 575, envelope: env2, frameStepSec: 0.05 },
        { windowStartSec: 960, windowEndSec: 1030, centerSec: 995, envelope: env3, frameStepSec: 0.05 },
      ],
      target,
      { maxOffsetSec: 60 },
    );

    expect(res.syncMode).toBe('in-sync');
    expect(Math.abs(res.offsetSec)).toBeLessThanOrEqual(0.25);

    // Also test a 2-window case where window 1 is noisy music / unrelated audio and window 2 is
    // already in sync (0s): must stay in-sync at 0s and never apply a fake -40s shift or warp!
    const noisyMusicIntervals: TimeInterval[] = [
      { startSec: 183, endSec: 187.5 },
      { startSec: 194, endSec: 199.2 },
      { startSec: 208, endSec: 214.0 },
      { startSec: 223, endSec: 228.5 },
      { startSec: 237, endSec: 243.0 },
    ];
    const noisyEnv1 = extractSpeechActivityEnvelope(synthPcm(180, noisyMusicIntervals), sampleRate, 0.05);
    const twoWinRes = computeMultiWindowSync(
      [
        { windowStartSec: 180, windowEndSec: 250, centerSec: 215, envelope: noisyEnv1, frameStepSec: 0.05 },
        { windowStartSec: 540, windowEndSec: 610, centerSec: 575, envelope: env2, frameStepSec: 0.05 },
      ],
      [...w1SpuriousShifted, ...w2Ref],
      { maxOffsetSec: 60 },
    );
    expect(twoWinRes.syncMode).toBe('in-sync');
    expect(Math.abs(twoWinRes.offsetSec)).toBeLessThanOrEqual(0.25);

    // Single-window zero-offset hysteresis: when 0s already aligns cleanly, an unrelated
    // repetition at -40s must NOT hijack the offset away from 0s.
    const dualPeakTarget = [...w2Ref, ...w2Ref.map((iv) => ({ startSec: iv.startSec + 40, endSec: iv.endSec + 40 }))];
    const zeroHysteresisRes = findBestEnvelopeSyncOffset(env2, 540, 0.05, dualPeakTarget, { maxOffsetSec: 60 });
    expect(Math.abs(zeroHysteresisRes.offsetSec)).toBeLessThanOrEqual(0.25);
  });

  it('rejects random uncorrelated dialogue over +-60s instead of hallucinating a large shift', () => {
    // Deterministic PRNG for reproducible uncorrelated intervals
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };

    const makeRandomIntervals = (start: number, count: number): TimeInterval[] => {
      const out: TimeInterval[] = [];
      let t = start + 2;
      for (let i = 0; i < count; i++) {
        const dur = 1.0 + rand() * 2.2;
        out.push({ startSec: t, endSec: t + dur });
        t += dur + 1.5 + rand() * 5.0;
      }
      return out;
    };

    const ref1 = makeRandomIntervals(200, 12);
    const ref2 = makeRandomIntervals(700, 12);
    // Completely unrelated target subtitle intervals
    const unrelatedTarget = [...makeRandomIntervals(140, 22), ...makeRandomIntervals(640, 22)];

    const res = computeMultiWindowSync(
      [
        { windowStartSec: 200, windowEndSec: 275, centerSec: 237.5, intervals: ref1 },
        { windowStartSec: 700, windowEndSec: 775, centerSec: 737.5, intervals: ref2 },
      ],
      unrelatedTarget,
      { maxOffsetSec: 60 },
    );

    // Must never confidently claim a large shift like -40s on uncorrelated intervals
    const acceptedLargeShift = res.syncMode !== 'unverified' && res.confidence >= 0.3 && Math.abs(res.offsetSec) > 8;
    expect(acceptedLargeShift).toBe(false);
  });
});

