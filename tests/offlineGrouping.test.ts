import { describe, expect, it } from 'vitest';
import {
  buildOfflineLibraryViewModel,
  extractEpisodeDisplayName,
  extractOfflineSeriesTitle,
  formatEpisodeTag,
  formatStorageBytes,
  isSeriesDownloadItem,
} from '../src/shared/offlineGrouping';
import type { DownloadItem } from '../src/shared/types';

function makeItem(overrides: Partial<DownloadItem>): DownloadItem {
  return {
    id: overrides.id ?? 'dl-1',
    title: overrides.title ?? 'Sample Movie',
    type: overrides.type ?? 'movie',
    fileName: overrides.fileName ?? 'sample.mkv',
    filePath: overrides.filePath ?? '/videos/sample.mkv',
    sourceUrl: overrides.sourceUrl ?? 'https://example.com/video.mkv',
    status: overrides.status ?? 'completed',
    bytesDownloaded: overrides.bytesDownloaded ?? 1_500_000_000,
    totalBytes: overrides.totalBytes ?? 1_500_000_000,
    speedBytesPerSec: overrides.speedBytesPerSec ?? 0,
    subtitlePaths: overrides.subtitlePaths ?? [],
    createdAt: overrides.createdAt ?? 1_000,
    completedAt: overrides.completedAt ?? 2_000,
    imdbId: overrides.imdbId,
    season: overrides.season,
    episode: overrides.episode,
    poster: overrides.poster,
    error: overrides.error,
  };
}

describe('offlineGrouping', () => {
  it('formats storage bytes cleanly across B, KB, MB, and GB', () => {
    expect(formatStorageBytes(0)).toBe('0 B');
    expect(formatStorageBytes(-50)).toBe('0 B');
    expect(formatStorageBytes(512)).toBe('512 B');
    expect(formatStorageBytes(2048)).toBe('2 KB');
    expect(formatStorageBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatStorageBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB');
  });

  it('extracts clean series titles and episode tags', () => {
    const ep = makeItem({
      title: 'Breaking Bad - S01E03 - And the Bag Is in the River',
      type: 'series',
      season: 1,
      episode: 3,
    });
    expect(isSeriesDownloadItem(ep)).toBe(true);
    expect(extractOfflineSeriesTitle(ep)).toBe('Breaking Bad');
    expect(formatEpisodeTag(ep)).toBe('S01E03');
    expect(extractEpisodeDisplayName(ep, 'Breaking Bad')).toBe('And the Bag Is in the River');

    const epNoSubtitle = makeItem({
      title: 'Severance - S01E02',
      type: 'series',
      season: 1,
      episode: 2,
    });
    expect(extractEpisodeDisplayName(epNoSubtitle, 'Severance')).toBe('Episode 2');

    const parsedFromTitle = makeItem({
      title: 'Frieren S02E11',
      type: 'movie',
    });
    expect(isSeriesDownloadItem(parsedFromTitle)).toBe(true);
    expect(extractOfflineSeriesTitle(parsedFromTitle)).toBe('Frieren');
    expect(formatEpisodeTag(parsedFromTitle)).toBe('S02E11');
  });

  it('groups series episodes by imdbId, sorts episodes chronologically, and separates movies and active queue', () => {
    const items: DownloadItem[] = [
      makeItem({
        id: 'ep-3',
        title: 'Severance - S01E03',
        type: 'series',
        imdbId: 'tt11280740',
        season: 1,
        episode: 3,
        bytesDownloaded: 800_000_000,
        totalBytes: 800_000_000,
        subtitlePaths: ['/subs/ep3.vtt'],
        completedAt: 5000,
      }),
      makeItem({
        id: 'ep-1',
        title: 'Severance - S01E01',
        type: 'series',
        imdbId: 'tt11280740',
        season: 1,
        episode: 1,
        poster: 'https://img.example/sev.jpg',
        bytesDownloaded: 700_000_000,
        totalBytes: 700_000_000,
        subtitlePaths: ['/subs/ep1-en.vtt', '/subs/ep1-ar.vtt'],
        completedAt: 3000,
      }),
      makeItem({
        id: 'mov-1',
        title: 'Dune Part Two',
        type: 'movie',
        imdbId: 'tt15239678',
        bytesDownloaded: 4_000_000_000,
        totalBytes: 4_000_000_000,
        completedAt: 9000,
      }),
      makeItem({
        id: 'act-1',
        title: 'Interstellar',
        type: 'movie',
        status: 'downloading',
        bytesDownloaded: 500_000_000,
        totalBytes: 2_000_000_000,
      }),
      makeItem({
        id: 'act-2',
        title: 'Andor - S02E01',
        type: 'series',
        status: 'paused',
        bytesDownloaded: 100_000_000,
        totalBytes: 900_000_000,
      }),
      makeItem({
        id: 'can-1',
        title: 'Cancelled File',
        status: 'cancelled',
      }),
    ];

    const vm = buildOfflineLibraryViewModel(items, '', 'all');
    expect(vm.completedCount).toBe(3);
    expect(vm.activeCount).toBe(1); // downloading or queued
    expect(vm.seriesCount).toBe(1);
    expect(vm.movieCount).toBe(1);
    expect(vm.totalStoredBytes).toBe(5_500_000_000);

    expect(vm.activeItems.map((i) => i.id)).toEqual(['act-1', 'act-2']);
    expect(vm.movieItems.map((i) => i.id)).toEqual(['mov-1']);
    expect(vm.seriesGroups).toHaveLength(1);
    expect(vm.seriesGroups[0].title).toBe('Severance');
    expect(vm.seriesGroups[0].poster).toBe('https://img.example/sev.jpg');
    expect(vm.seriesGroups[0].subtitleCount).toBe(3);
    expect(vm.seriesGroups[0].totalBytes).toBe(1_500_000_000);
    expect(vm.seriesGroups[0].episodes.map((e) => e.id)).toEqual(['ep-1', 'ep-3']);
  });

  it('supports category filters and live search by title, episode tag, or filename', () => {
    const items: DownloadItem[] = [
      makeItem({
        id: 'ep-1',
        title: 'Attack on Titan - S04E07',
        fileName: 'aot_s04e07.mkv',
        type: 'series',
        season: 4,
        episode: 7,
      }),
      makeItem({
        id: 'mov-1',
        title: 'Spirited Away',
        fileName: 'spirited_away_1080p.mkv',
        type: 'movie',
      }),
      makeItem({
        id: 'act-1',
        title: 'Jujutsu Kaisen - S02E05',
        type: 'series',
        status: 'queued',
      }),
    ];

    const moviesOnly = buildOfflineLibraryViewModel(items, '', 'movies');
    expect(moviesOnly.movieItems.map((i) => i.id)).toEqual(['mov-1']);
    expect(moviesOnly.seriesGroups).toHaveLength(0);
    expect(moviesOnly.activeItems).toHaveLength(0);

    const seriesOnly = buildOfflineLibraryViewModel(items, '', 'series');
    expect(seriesOnly.seriesGroups).toHaveLength(1);
    expect(seriesOnly.movieItems).toHaveLength(0);

    const queueOnly = buildOfflineLibraryViewModel(items, '', 'active');
    expect(queueOnly.activeItems.map((i) => i.id)).toEqual(['act-1']);
    expect(queueOnly.movieItems).toHaveLength(0);
    expect(queueOnly.seriesGroups).toHaveLength(0);

    const searchByEp = buildOfflineLibraryViewModel(items, 's04e07', 'all');
    expect(searchByEp.seriesGroups).toHaveLength(1);
    expect(searchByEp.movieItems).toHaveLength(0);

    const searchByFilename = buildOfflineLibraryViewModel(items, '1080p', 'all');
    expect(searchByFilename.movieItems.map((i) => i.id)).toEqual(['mov-1']);
    expect(searchByFilename.seriesGroups).toHaveLength(0);
  });

  it('recovers clean series title and episode tag from fileName when title is generic Stremio page title', () => {
    const genericItem = makeItem({
      id: 'dl-generic',
      title: 'Stremio – Freedom to Stream',
      type: 'series',
      fileName: '[Yameii] Witch Hat Atelier - S01E13 [English Dub 1080p].mkv',
      season: undefined,
      episode: undefined,
    });

    expect(isSeriesDownloadItem(genericItem)).toBe(true);
    expect(extractOfflineSeriesTitle(genericItem)).toBe('Witch Hat Atelier');
    expect(formatEpisodeTag(genericItem)).toBe('S01E13');
    expect(extractEpisodeDisplayName(genericItem, 'Witch Hat Atelier')).toBe('Episode 13');
  });
});
