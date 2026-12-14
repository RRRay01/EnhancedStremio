import type { MpvChapter, SegmentType, SkipSegment } from './types';

const CHAPTER_PATTERNS: Array<{ type: SegmentType; regex: RegExp }> = [
  { type: 'intro', regex: /^(?:op|opening|intro|theme\s*song|opening\s*credits?|main\s*title)\b/i },
  { type: 'recap', regex: /^(?:recap|previously(?:\s+on)?|summary|prologue\s*recap)\b/i },
  { type: 'outro', regex: /^(?:ed|ending|outro|end\s*credits?|closing\s*credits?|credits?)\b/i },
  { type: 'post_credits', regex: /^(?:preview|next\s*episode|epilogue|post[\s-]*credits?|after[\s-]*credits?|stinger)\b/i },
];

/**
 * Converts native MKV chapter markers (from libmpv `chapter-list`) into frame-accurate
 * local skip segments when IntroDB / AniSkip lack entries for an episode.
 */
export function chaptersToSkipSegments(
  chapters: readonly MpvChapter[],
  durationSec: number,
): SkipSegment[] {
  if (!Array.isArray(chapters) || chapters.length === 0) return [];
  const sorted = [...chapters]
    .filter((c) => typeof c.time === 'number' && Number.isFinite(c.time) && c.time >= 0)
    .sort((a, b) => a.time - b.time);

  const segments: SkipSegment[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const ch = sorted[i];
    const title = (ch.title ?? '').trim();
    if (!title) continue;

    const match = CHAPTER_PATTERNS.find((p) => p.regex.test(title));
    if (!match) continue;

    const startSec = ch.time;
    const nextStart = i + 1 < sorted.length ? sorted[i + 1].time : durationSec;
    const endSec = Number.isFinite(nextStart) && nextStart > startSec ? nextStart : 0;
    const len = endSec - startSec;

    // Sanity bounds: skip segments should be 10s .. 240s long
    if (len < 10 || len > 240) continue;

    segments.push({
      type: match.type,
      startSec,
      endSec,
      source: 'chapters',
      confidence: 1,
    });
  }

  return segments;
}

/**
 * Merges remote segments (IntroDB/AniSkip) with native MKV chapter segments,
 * keeping chapter segments for any SegmentType not already covered by remote APIs.
 */
export function mergeChapterFallbackSegments(
  remoteSegments: readonly SkipSegment[],
  chapterSegments: readonly SkipSegment[],
): SkipSegment[] {
  if (chapterSegments.length === 0) return [...remoteSegments];
  const coveredTypes = new Set(remoteSegments.map((s) => s.type));
  const merged = [...remoteSegments];
  for (const chSeg of chapterSegments) {
    if (!coveredTypes.has(chSeg.type)) {
      merged.push(chSeg);
    }
  }
  merged.sort((a, b) => a.startSec - b.startSec);
  return merged;
}
