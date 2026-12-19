import type { DownloadItem } from './types';

export type OfflineFilterMode = 'all' | 'movies' | 'series' | 'active';

export interface OfflineSeriesGroup {
  key: string;
  imdbId?: string;
  title: string;
  poster?: string;
  episodes: DownloadItem[];
  totalBytes: number;
  subtitleCount: number;
  latestCompletedAt: number;
}

export interface OfflineLibraryViewModel {
  activeItems: DownloadItem[];
  seriesGroups: OfflineSeriesGroup[];
  movieItems: DownloadItem[];
  totalStoredBytes: number;
  completedCount: number;
  activeCount: number;
  seriesCount: number;
  movieCount: number;
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${Math.round(bytes)} B`;
}

export function isActiveDownloadStatus(status: DownloadItem['status']): boolean {
  return status === 'downloading' || status === 'queued' || status === 'paused' || status === 'error';
}

export function isSeriesDownloadItem(item: DownloadItem): boolean {
  if (item.type === 'series') return true;
  if (typeof item.season === 'number' || typeof item.episode === 'number') return true;
  return /\bS\d{1,2}E\d{1,4}\b/i.test(item.title) || /\bS\d{1,2}E\d{1,4}\b/i.test(item.fileName || '');
}

const GENERIC_STREMIO_TITLE_RE = /^stremio(?:\s*[-–—:|]\s*freedom to stream)?$/i;

function extractTitleFromFileName(fileName: string): string {
  const withoutExt = fileName.replace(/\.[a-z0-9]{2,5}$/i, '');
  const beforeEpisode = withoutExt
    .replace(/[\s._-]+S\d{1,2}E\d{1,4}.*$/i, '')
    .replace(/[\s._-]+(?:2160p|1080p|720p|480p|4k|webrip|web-dl|bluray|hevc|x265|x264).*$/i, '');
  const cleaned = beforeEpisode
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned;
}

/**
 * Strips trailing episode markers (e.g. " - S01E03", " S01E105") so episodes of the
 * same series collapse cleanly into a single show group. Also recovers real titles
 * when an older download saved the generic Stremio window title.
 */
export function extractOfflineSeriesTitle(item: DownloadItem): string {
  const cleaned = item.title
    .replace(/\s*[-–:|]\s*S\d{1,2}E\d{1,4}.*$/i, '')
    .replace(/\s+S\d{1,2}E\d{1,4}.*$/i, '')
    .trim();
  if (cleaned && !GENERIC_STREMIO_TITLE_RE.test(cleaned)) {
    return cleaned;
  }
  const fromFile = extractTitleFromFileName(item.fileName || '');
  if (fromFile && !GENERIC_STREMIO_TITLE_RE.test(fromFile)) {
    return fromFile;
  }
  return cleaned || item.title;
}

export function extractOfflineMovieTitle(item: DownloadItem): string {
  const trimmed = item.title.trim();
  if (trimmed && !GENERIC_STREMIO_TITLE_RE.test(trimmed)) {
    return trimmed;
  }
  const fromFile = extractTitleFromFileName(item.fileName || '');
  if (fromFile && !GENERIC_STREMIO_TITLE_RE.test(fromFile)) {
    return fromFile;
  }
  return trimmed || item.fileName || item.imdbId || 'Offline Video';
}

export function formatEpisodeTag(item: DownloadItem): string {
  if (typeof item.season === 'number' && typeof item.episode === 'number') {
    return `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}`;
  }
  const match = item.title.match(/\b(S\d{1,2}E\d{1,4})\b/i) ?? item.fileName?.match(/\b(S\d{1,2}E\d{1,4})\b/i);
  return match ? match[1].toUpperCase() : '';
}

/**
 * Strips the redundant series title and SxxExx code from an episode's title so
 * rows inside a grouped Series card show only the concise episode name.
 */
export function extractEpisodeDisplayName(item: DownloadItem, seriesTitle: string): string {
  let label = item.title.trim();
  const escapedSeries = seriesTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (escapedSeries) {
    label = label.replace(new RegExp(`^${escapedSeries}\\s*[-–:|]?\\s*`, 'i'), '').trim();
  }
  label = label
    .replace(/^stremio\s*[-–—:|]\s*freedom to stream\s*[-–:|]?\s*/i, '')
    .replace(/^S\d{1,2}E\d{1,4}\s*[-–:|]?\s*/i, '')
    .trim();
  if (label && !GENERIC_STREMIO_TITLE_RE.test(label)) return label;
  if (typeof item.episode === 'number') return `Episode ${item.episode}`;
  const tag = formatEpisodeTag(item);
  const epMatch = tag.match(/E(\d+)$/i);
  if (epMatch) return `Episode ${Number(epMatch[1])}`;
  return GENERIC_STREMIO_TITLE_RE.test(item.title.trim()) ? (item.fileName || seriesTitle) : item.title;
}

function getItemByteSize(item: DownloadItem): number {
  return Math.max(item.bytesDownloaded || 0, item.totalBytes || 0);
}

/**
 * Organizes flat download records into active queue rows, grouped series shelves,
 * and standalone movie cards, with live search and category filtering.
 */
export function buildOfflineLibraryViewModel(
  items: DownloadItem[],
  query = '',
  filter: OfflineFilterMode = 'all',
): OfflineLibraryViewModel {
  const q = query.trim().toLowerCase();

  let totalStoredBytes = 0;
  let completedCount = 0;
  let activeCount = 0;
  const allSeriesKeys = new Set<string>();
  let movieCount = 0;

  for (const item of items) {
    if (item.status === 'completed') {
      completedCount++;
      totalStoredBytes += getItemByteSize(item);
      if (isSeriesDownloadItem(item)) {
        const key = item.imdbId
          ? `imdb:${item.imdbId.toLowerCase()}`
          : `title:${extractOfflineSeriesTitle(item).toLowerCase()}`;
        allSeriesKeys.add(key);
      } else {
        movieCount++;
      }
    } else if (item.status === 'downloading' || item.status === 'queued') {
      activeCount++;
    }
  }

  const matchesQuery = (item: DownloadItem): boolean => {
    if (!q) return true;
    const epTag = formatEpisodeTag(item).toLowerCase();
    const displayTitle = isSeriesDownloadItem(item)
      ? extractOfflineSeriesTitle(item).toLowerCase()
      : extractOfflineMovieTitle(item).toLowerCase();
    return (
      item.title.toLowerCase().includes(q) ||
      displayTitle.includes(q) ||
      item.fileName.toLowerCase().includes(q) ||
      (item.imdbId?.toLowerCase().includes(q) ?? false) ||
      epTag.includes(q)
    );
  };

  const activeItems: DownloadItem[] = [];
  const movieItems: DownloadItem[] = [];
  const seriesMap = new Map<string, OfflineSeriesGroup>();

  for (const item of items) {
    if (!matchesQuery(item)) continue;

    if (isActiveDownloadStatus(item.status)) {
      if (filter === 'all' || filter === 'active') {
        activeItems.push(item);
      }
      continue;
    }

    if (item.status !== 'completed') continue;

    const isSeries = isSeriesDownloadItem(item);
    if (isSeries) {
      if (filter !== 'all' && filter !== 'series') continue;
      const groupTitle = extractOfflineSeriesTitle(item);
      const key = item.imdbId
        ? `imdb:${item.imdbId.toLowerCase()}`
        : `title:${groupTitle.toLowerCase()}`;
      const existing = seriesMap.get(key);
      const bytes = getItemByteSize(item);
      const completedAt = item.completedAt ?? item.createdAt;
      if (existing) {
        existing.episodes.push(item);
        existing.totalBytes += bytes;
        existing.subtitleCount += item.subtitlePaths.length;
        if (!existing.poster && item.poster) existing.poster = item.poster;
        if (completedAt > existing.latestCompletedAt) {
          existing.latestCompletedAt = completedAt;
        }
      } else {
        seriesMap.set(key, {
          key,
          imdbId: item.imdbId,
          title: groupTitle,
          poster: item.poster,
          episodes: [item],
          totalBytes: bytes,
          subtitleCount: item.subtitlePaths.length,
          latestCompletedAt: completedAt,
        });
      }
    } else {
      if (filter !== 'all' && filter !== 'movies') continue;
      movieItems.push(item);
    }
  }

  const seriesGroups = Array.from(seriesMap.values())
    .map((group) => ({
      ...group,
      episodes: [...group.episodes].sort((a, b) => {
        const sA = a.season ?? 0;
        const sB = b.season ?? 0;
        if (sA !== sB) return sA - sB;
        const eA = a.episode ?? 0;
        const eB = b.episode ?? 0;
        if (eA !== eB) return eA - eB;
        return a.title.localeCompare(b.title);
      }),
    }))
    .sort((a, b) => b.latestCompletedAt - a.latestCompletedAt);

  movieItems.sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt));

  return {
    activeItems,
    seriesGroups,
    movieItems,
    totalStoredBytes,
    completedCount,
    activeCount,
    seriesCount: allSeriesKeys.size,
    movieCount,
  };
}
