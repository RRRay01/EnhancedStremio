import { describe, expect, it } from 'vitest';
import {
  buildRetimedVtt,
  computeNormalizedContentHash,
  decodeSubtitleBuffer,
  getPreviewCueAtTime,
  parseSubtitleCues,
} from '../src/shared/subtitleRetimer';

describe('subtitleRetimer', () => {
  it('decodes raw Windows-1256 (CP1256) Arabic bytes cleanly and marks repaired=true', () => {
    // "مرحبا" in Windows-1256: م=0xE3, ر=0xD1, ح=0xCD, ب=0xC8, ا=0xC7
    const cp1256Bytes = Buffer.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]);
    const res = decodeSubtitleBuffer(cp1256Bytes);
    expect(res.encoding).toBe('windows-1256');
    expect(res.repaired).toBe(true);
    expect(res.text).toBe('مرحبا');

    // Valid UTF-8 stays utf8 & repaired=false
    const utf8Bytes = Buffer.from('مرحبا بالعالم', 'utf8');
    const utfRes = decodeSubtitleBuffer(utf8Bytes);
    expect(utfRes.encoding).toBe('utf8');
    expect(utfRes.repaired).toBe(false);
    expect(utfRes.text).toBe('مرحبا بالعالم');

    // Odd-length UTF-16BE doesn't throw and trims safely
    const oddBe = Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00]);
    const beRes = decodeSubtitleBuffer(oddBe);
    expect(beRes.encoding).toBe('utf16be');
    expect(beRes.text).toBe('A');
  });

  it('parses SRT, VTT, and ASS (stripping tags & skipping drawings) and hashes duplicates identically', () => {
    const srtA = `1
00:00:02,000 --> 00:00:04,000
<b>أهلاً بكم</b>

2
00:00:05,500 --> 00:00:08,000
كيف حالك اليوم؟
`;
    const srtB = `1
00:00:03,000 --> 00:00:05,000
أهلاً بكم!

2
00:00:06,500 --> 00:00:09,000
كيف حالك اليوم
`;
    const cuesA = parseSubtitleCues(srtA);
    const cuesB = parseSubtitleCues(srtB);
    expect(cuesA).toHaveLength(2);
    expect(cuesA[0].text).toBe('أهلاً بكم');
    expect(computeNormalizedContentHash(cuesA)).toBe(computeNormalizedContentHash(cuesB));

    const ass = `[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(100,200)}مرحبا\\Nيا صديقي
Dialogue: 0,0:00:04.00,0:00:06.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 100
`;
    const assCues = parseSubtitleCues(ass);
    expect(assCues).toHaveLength(1);
    expect(assCues[0].text).toBe('مرحبا\nيا صديقي');
  });

  it('builds FPS-stretched and piecewise retimed WebVTT and resolves live preview cues', () => {
    const cues = [
      { startSec: 100, endSec: 102, text: 'السطر الأول' },
      { startSec: 1000, endSec: 1003, text: 'السطر الثاني' },
    ];
    const scale = 23.976 / 25;
    const vtt = buildRetimedVtt(cues, {
      mode: 'fps-fixed',
      scale,
      offsetSec: 0,
      fpsLabel: '25 → 23.976 fps',
    });
    expect(vtt).toContain('WEBVTT');
    const parsedBack = parseSubtitleCues(vtt);
    expect(parsedBack[0].startSec).toBeCloseTo(100 * scale, 2);
    expect(parsedBack[1].startSec).toBeCloseTo(1000 * scale, 2);

    const pieceVtt = buildRetimedVtt(cues, {
      mode: 'piecewise',
      splitSec: 500,
      offsetBefore: 2.0,
      offsetAfter: 7.0,
    });
    const parsedPiece = parseSubtitleCues(pieceVtt);
    expect(parsedPiece[0].startSec).toBeCloseTo(102, 2);
    expect(parsedPiece[1].startSec).toBeCloseTo(1007, 2);

    const preview = getPreviewCueAtTime(cues, 1008, {
      mode: 'piecewise',
      splitSec: 500,
      offsetBefore: 2.0,
      offsetAfter: 7.0,
    });
    expect(preview?.text).toBe('السطر الثاني');
  });
});
