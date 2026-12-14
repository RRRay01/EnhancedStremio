import { describe, expect, it } from 'vitest';
import {
  chaptersToSkipSegments,
  mergeChapterFallbackSegments,
} from '../src/shared/chapterParser';
import { formatMpvPropertyArg, parseMpvPropertyValue } from '../src/main/mpvController';
import { findNextEpisodeFromVideos } from '../src/main/nextEpisodePreloader';

describe('chapterParser', () => {
  it('converts anime MKV chapters into intro, recap, outro, and post_credits segments', () => {
    const chapters = [
      { title: 'Prologue', time: 0 },
      { title: 'Opening', time: 82 },
      { title: 'Part A', time: 172 },
      { title: 'Part B', time: 720 },
      { title: 'Ending', time: 1310 },
      { title: 'Preview', time: 1400 },
    ];

    const segs = chaptersToSkipSegments(chapters, 1435);
    expect(segs).toEqual([
      { type: 'intro', startSec: 82, endSec: 172, source: 'chapters', confidence: 1 },
      { type: 'outro', startSec: 1310, endSec: 1400, source: 'chapters', confidence: 1 },
      { type: 'post_credits', startSec: 1400, endSec: 1435, source: 'chapters', confidence: 1 },
    ]);
  });

  it('fills uncovered segment types from MKV chapters without overriding remote segments', () => {
    const remote = [{ type: 'intro' as const, startSec: 85, endSec: 175, source: 'aniskip' as const }];
    const local = [
      { type: 'intro' as const, startSec: 82, endSec: 172, source: 'chapters' as const },
      { type: 'outro' as const, startSec: 1310, endSec: 1400, source: 'chapters' as const },
    ];

    const merged = mergeChapterFallbackSegments(remote, local);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(remote[0]);
    expect(merged[1]).toEqual(local[1]);
  });
});

describe('findNextEpisodeFromVideos', () => {
  const videos = [
    { season: 1, episode: 14, name: 'Ep 14', released: '2021-01-15T00:00:00Z' },
    { season: 1, episode: 15, name: 'Ep 15', released: '2021-01-22T00:00:00Z' },
    { season: 2, episode: 1, name: 'S2 Premiere', released: '2023-07-06T00:00:00Z' },
    { season: 2, episode: 2, name: 'Future Ep', released: '2099-01-01T00:00:00Z' },
  ];

  it('finds next episode in the same season', () => {
    const next = findNextEpisodeFromVideos('tt12343534', 'Jujutsu Kaisen', 1, 14, videos);
    expect(next?.season).toBe(1);
    expect(next?.episode).toBe(15);
    expect(next?.videoId).toBe('tt12343534:1:15');
  });

  it('crosses season boundary at season finale', () => {
    const next = findNextEpisodeFromVideos('tt12343534', 'Jujutsu Kaisen', 1, 15, videos);
    expect(next?.season).toBe(2);
    expect(next?.episode).toBe(1);
    expect(next?.episodeTitle).toBe('S2 Premiere');
  });

  it('returns null when next episode has not aired yet', () => {
    const next = findNextEpisodeFromVideos('tt12343534', 'Jujutsu Kaisen', 2, 1, videos);
    expect(next).toBeNull();
  });
});

describe('mpv property helpers', () => {
  it('parses mpv strings into expected Stremio ShellVideo JS types', () => {
    expect(parseMpvPropertyValue('pause', 'yes')).toBe(true);
    expect(parseMpvPropertyValue('pause', 'no')).toBe(false);
    expect(parseMpvPropertyValue('time-pos', '123.456')).toBe(123.456);
    expect(parseMpvPropertyValue('aid', '2')).toBe(2);
    expect(parseMpvPropertyValue('sid', 'no')).toBe(false);
    expect(parseMpvPropertyValue('track-list', '[{"id":1,"type":"video"}]')).toEqual([
      { id: 1, type: 'video' },
    ]);
  });

  it('formats JS values into mpv option/property strings', () => {
    expect(formatMpvPropertyArg(true)).toBe('yes');
    expect(formatMpvPropertyArg(false)).toBe('no');
    expect(formatMpvPropertyArg(1.25)).toBe('1.25');
    expect(formatMpvPropertyArg(null)).toBe('');
  });
});
