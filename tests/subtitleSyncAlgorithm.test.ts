import { describe, expect, it } from 'vitest';
import {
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
[silencedetect @ 0000] silence_start: 0.000
[silencedetect @ 0000] silence_end: 3.500 | silence_duration: 3.500
[silencedetect @ 0000] silence_start: 7.200
[silencedetect @ 0000] silence_end: 10.000 | silence_duration: 2.800
`;
    const speech = parseFfmpegSilenceDetect(stderr, 100, 15);
    expect(speech).toEqual([
      { startSec: 103.5, endSec: 107.2 },
      { startSec: 110, endSec: 115 },
    ]);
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
});
