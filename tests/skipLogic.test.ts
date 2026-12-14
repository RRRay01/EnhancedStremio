import { describe, expect, it } from 'vitest';
import {
  findActiveSegment,
  formatTimestamp,
  mergeSegments,
  normalizeAniSkipResponse,
  normalizeIntroDbResponse,
} from '../src/shared/skipLogic';
import type { SegmentType, SkipSegment } from '../src/shared/types';

describe('normalizeIntroDbResponse', () => {
  it('normalizes valid segments sorted chronologically and respects no_* flags', () => {
    const raw = {
      imdb_id: 'tt0903747',
      intro: {
        start_sec: 120,
        end_sec: 140,
        confidence: 0.95,
        submission_count: 18,
      },
      recap: {
        start_ms: 0,
        end_ms: 45000,
      },
      outro: {
        start_sec: 2700,
        end_sec: 2800,
      },
      post_credits: null,
      no_intro: false,
      no_recap: false,
      no_outro: true, // Confirmed missing -> should be ignored
    };

    expect(normalizeIntroDbResponse(raw)).toEqual([
      {
        type: 'recap',
        startSec: 0,
        endSec: 45,
        source: 'introdb',
        confidence: undefined,
        submissionCount: undefined,
      },
      {
        type: 'intro',
        startSec: 120,
        endSec: 140,
        source: 'introdb',
        confidence: 0.95,
        submissionCount: 18,
      },
    ]);
  });

  it('ignores malformed or sub-second segments', () => {
    expect(
      normalizeIntroDbResponse({
        intro: { start_sec: 10, end_sec: 10.5 },
        recap: { start_sec: -5, end_sec: 20 },
      }),
    ).toEqual([]);
  });
});

describe('normalizeAniSkipResponse', () => {
  it('maps op, ed, and recap results cleanly', () => {
    const raw = {
      found: true,
      results: [
        { skipType: 'op', interval: { startTime: 85.2, endTime: 175.4 } },
        { skipType: 'ed', interval: { startTime: 1320, endTime: 1410 } },
        { skipType: 'recap', interval: { startTime: 0, endTime: 40 } },
      ],
    };

    expect(normalizeAniSkipResponse(raw)).toEqual([
      { type: 'recap', startSec: 0, endSec: 40, source: 'aniskip' },
      { type: 'intro', startSec: 85.2, endSec: 175.4, source: 'aniskip' },
      { type: 'outro', startSec: 1320, endSec: 1410, source: 'aniskip' },
    ]);
  });

  it('returns empty array when found is false', () => {
    expect(normalizeAniSkipResponse({ found: false, results: [] })).toEqual([]);
  });
});

describe('mergeSegments & findActiveSegment', () => {
  const enabledAll: Record<SegmentType, boolean> = {
    intro: true,
    recap: true,
    outro: false,
    post_credits: false,
  };

  it('deduplicates overlapping segments of the same type keeping earlier source', () => {
    const primary: SkipSegment[] = [
      { type: 'intro', startSec: 10, endSec: 70, source: 'introdb', confidence: 0.9 },
    ];
    const secondary: SkipSegment[] = [
      { type: 'intro', startSec: 12, endSec: 72, source: 'aniskip' },
      { type: 'outro', startSec: 1300, endSec: 1390, source: 'aniskip' },
    ];

    expect(mergeSegments(primary, secondary)).toEqual([
      { type: 'intro', startSec: 10, endSec: 70, source: 'introdb', confidence: 0.9 },
      { type: 'outro', startSec: 1300, endSec: 1390, source: 'aniskip' },
    ]);
  });

  it('matches active segment with end buffer and respects enabled types', () => {
    const segments: SkipSegment[] = [
      { type: 'intro', startSec: 10, endSec: 70, source: 'introdb' },
      { type: 'outro', startSec: 1300, endSec: 1390, source: 'introdb' },
    ];

    expect(findActiveSegment(segments, 9.9, enabledAll)).toBeNull();
    expect(findActiveSegment(segments, 10, enabledAll)?.type).toBe('intro');
    expect(findActiveSegment(segments, 69.4, enabledAll)?.type).toBe('intro');
    expect(findActiveSegment(segments, 69.6, enabledAll)).toBeNull();
    // Outro is disabled in enabledAll
    expect(findActiveSegment(segments, 1320, enabledAll)).toBeNull();
  });
});

describe('formatTimestamp', () => {
  it('formats minutes and hours cleanly', () => {
    expect(formatTimestamp(0)).toBe('0:00');
    expect(formatTimestamp(65)).toBe('1:05');
    expect(formatTimestamp(3661)).toBe('1:01:01');
  });
});
