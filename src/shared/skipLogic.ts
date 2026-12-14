import type { SegmentType, SkipSegment } from './types';

export const SEGMENT_LABELS: Record<SegmentType, string> = {
  intro: 'Intro',
  recap: 'Recap',
  outro: 'Outro',
  post_credits: 'Post-Credits',
};

function isValidNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

interface IntroDbSegmentRaw {
  start_sec?: number;
  end_sec?: number;
  start_ms?: number;
  end_ms?: number;
  confidence?: number;
  submission_count?: number;
}

interface IntroDbResponseRaw {
  intro?: IntroDbSegmentRaw | null;
  recap?: IntroDbSegmentRaw | null;
  outro?: IntroDbSegmentRaw | null;
  post_credits?: IntroDbSegmentRaw | null;
  no_intro?: boolean;
  no_recap?: boolean;
  no_outro?: boolean;
}

function parseIntroDbSegment(
  type: SegmentType,
  raw: IntroDbSegmentRaw | null | undefined,
): SkipSegment | null {
  if (!raw || typeof raw !== 'object') return null;

  const startSec = isValidNumber(raw.start_sec)
    ? raw.start_sec
    : isValidNumber(raw.start_ms)
      ? raw.start_ms / 1000
      : NaN;

  const endSec = isValidNumber(raw.end_sec)
    ? raw.end_sec
    : isValidNumber(raw.end_ms)
      ? raw.end_ms / 1000
      : NaN;

  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return null;
  if (startSec < 0 || endSec <= startSec + 1) return null;

  return {
    type,
    startSec,
    endSec,
    source: 'introdb',
    confidence: isValidNumber(raw.confidence) ? raw.confidence : undefined,
    submissionCount: isValidNumber(raw.submission_count) ? raw.submission_count : undefined,
  };
}

export function normalizeIntroDbResponse(data: unknown): SkipSegment[] {
  if (!data || typeof data !== 'object') return [];
  const raw = data as IntroDbResponseRaw;
  const results: SkipSegment[] = [];

  const entries: Array<[SegmentType, IntroDbSegmentRaw | null | undefined, boolean | undefined]> = [
    ['recap', raw.recap, raw.no_recap],
    ['intro', raw.intro, raw.no_intro],
    ['outro', raw.outro, raw.no_outro],
    ['post_credits', raw.post_credits, false],
  ];

  for (const [type, segRaw, confirmedMissing] of entries) {
    if (confirmedMissing) continue;
    const parsed = parseIntroDbSegment(type, segRaw);
    if (parsed) results.push(parsed);
  }

  return results.sort((a, b) => a.startSec - b.startSec);
}

interface AniSkipResultItem {
  skipType?: string;
  interval?: {
    startTime?: number;
    endTime?: number;
  };
}

interface AniSkipResponseRaw {
  found?: boolean;
  results?: AniSkipResultItem[];
}

function mapAniSkipType(skipType: string | undefined): SegmentType | null {
  switch (skipType) {
    case 'op':
    case 'mixed-op':
      return 'intro';
    case 'ed':
    case 'mixed-ed':
      return 'outro';
    case 'recap':
      return 'recap';
    default:
      return null;
  }
}

export function normalizeAniSkipResponse(data: unknown): SkipSegment[] {
  if (!data || typeof data !== 'object') return [];
  const raw = data as AniSkipResponseRaw;
  if (!raw.found || !Array.isArray(raw.results)) return [];

  const results: SkipSegment[] = [];
  for (const item of raw.results) {
    const type = mapAniSkipType(item?.skipType);
    const startSec = item?.interval?.startTime;
    const endSec = item?.interval?.endTime;

    if (!type || !isValidNumber(startSec) || !isValidNumber(endSec)) continue;
    if (startSec < 0 || endSec <= startSec + 1) continue;

    results.push({
      type,
      startSec,
      endSec,
      source: 'aniskip',
    });
  }

  return results.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Merges segment lists, preferring earlier lists when two segments of the same
 * type overlap significantly.
 */
export function mergeSegments(...lists: SkipSegment[][]): SkipSegment[] {
  const merged: SkipSegment[] = [];

  for (const list of lists) {
    for (const candidate of list) {
      const overlapsSameType = merged.some(
        (existing) =>
          existing.type === candidate.type &&
          Math.min(existing.endSec, candidate.endSec) - Math.max(existing.startSec, candidate.startSec) > 2,
      );
      if (!overlapsSameType) {
        merged.push(candidate);
      }
    }
  }

  return merged.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Finds the currently active segment at `currentTime`, leaving a short buffer
 * before `endSec` so the button disappears right as the segment finishes.
 */
export function findActiveSegment(
  segments: SkipSegment[],
  currentTime: number,
  enabledTypes: Record<SegmentType, boolean>,
  endBufferSec = 0.5,
): SkipSegment | null {
  if (!Number.isFinite(currentTime) || currentTime < 0) return null;

  for (const seg of segments) {
    if (!enabledTypes[seg.type]) continue;
    if (currentTime >= seg.startSec && currentTime < seg.endSec - endBufferSec) {
      return seg;
    }
  }
  return null;
}

export function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}
