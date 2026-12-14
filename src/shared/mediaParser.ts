import type { MediaContext } from './types';

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeHintType(hint?: string): 'series' | 'movie' | 'unknown' {
  if (!hint) return 'unknown';
  const lower = hint.toLowerCase();
  if (lower === 'series' || lower === 'anime' || lower === 'tv') return 'series';
  if (lower === 'movie' || lower === 'film') return 'movie';
  return 'unknown';
}

function parsePositiveInt(val: string | undefined): number | undefined {
  if (!val || !/^\d+$/.test(val)) return undefined;
  const parsed = Number.parseInt(val, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Parses a Stremio videoId or metaId string such as:
 * - "tt0903747:1:1"
 * - "tt0371746"
 * - "kitsu:7442:12"
 * - "mal:16498:5"
 * - "anilist:16498:5"
 * - "tmdb:1396:1:1"
 */
export function parseVideoId(raw: string, hintType?: string): MediaContext | null {
  const cleaned = safeDecode(raw).trim().replace(/\.json$/i, '');
  if (!cleaned) return null;

  const hinted = normalizeHintType(hintType);

  // IMDb series: tt1234567:season:episode
  const imdbEpisodeMatch = cleaned.match(/^(tt\d+):(\d+):(\d+)$/i);
  if (imdbEpisodeMatch) {
    const imdbId = imdbEpisodeMatch[1].toLowerCase();
    const season = Number.parseInt(imdbEpisodeMatch[2], 10);
    const episode = Number.parseInt(imdbEpisodeMatch[3], 10);
    return {
      rawId: `${imdbId}:${season}:${episode}`,
      imdbId,
      type: 'series',
      season,
      episode,
    };
  }

  // Bare IMDb ID: tt1234567
  const imdbBareMatch = cleaned.match(/^(tt\d+)$/i);
  if (imdbBareMatch) {
    const imdbId = imdbBareMatch[1].toLowerCase();
    return {
      rawId: imdbId,
      imdbId,
      type: hinted === 'unknown' ? 'movie' : hinted,
    };
  }

  // Kitsu: kitsu:7442:12 or kitsu:7442
  const kitsuMatch = cleaned.match(/^kitsu:(\d+)(?::(\d+))?$/i);
  if (kitsuMatch) {
    const kitsuId = Number.parseInt(kitsuMatch[1], 10);
    const episode = parsePositiveInt(kitsuMatch[2]);
    return {
      rawId: episode !== undefined ? `kitsu:${kitsuId}:${episode}` : `kitsu:${kitsuId}`,
      kitsuId,
      type: episode !== undefined ? 'series' : hinted,
      season: episode !== undefined ? 1 : undefined,
      episode,
    };
  }

  // MyAnimeList: mal:16498:5 or mal:16498
  const malMatch = cleaned.match(/^mal:(\d+)(?::(\d+))?$/i);
  if (malMatch) {
    const malId = Number.parseInt(malMatch[1], 10);
    const episode = parsePositiveInt(malMatch[2]);
    return {
      rawId: episode !== undefined ? `mal:${malId}:${episode}` : `mal:${malId}`,
      malId,
      type: episode !== undefined ? 'series' : hinted,
      season: episode !== undefined ? 1 : undefined,
      episode,
    };
  }

  // AniList: anilist:16498:5 or anilist:16498
  const anilistMatch = cleaned.match(/^anilist:(\d+)(?::(\d+))?$/i);
  if (anilistMatch) {
    const anilistId = Number.parseInt(anilistMatch[1], 10);
    const episode = parsePositiveInt(anilistMatch[2]);
    return {
      rawId: episode !== undefined ? `anilist:${anilistId}:${episode}` : `anilist:${anilistId}`,
      anilistId,
      type: episode !== undefined ? 'series' : hinted,
      season: episode !== undefined ? 1 : undefined,
      episode,
    };
  }

  // TMDB series: tmdb:1396:1:1
  const tmdbSeriesMatch = cleaned.match(/^tmdb:(\d+):(\d+):(\d+)$/i);
  if (tmdbSeriesMatch) {
    const tmdbId = tmdbSeriesMatch[1];
    const season = Number.parseInt(tmdbSeriesMatch[2], 10);
    const episode = Number.parseInt(tmdbSeriesMatch[3], 10);
    return {
      rawId: `tmdb:${tmdbId}:${season}:${episode}`,
      type: 'series',
      season,
      episode,
    };
  }

  return null;
}

export interface ParsedPlayerRoute {
  isPlayerRoute: boolean;
  media: MediaContext | null;
}

/**
 * Parses Stremio Web hash URLs like:
 *   #/player/<stream>/<streamTransportUrl>/<metaTransportUrl>/<type>/<metaId>/<videoId>
 *   #/player/<stream>/<streamTransportUrl>/<metaTransportUrl>/series/tt0903747/tt0903747%3A1%3A1
 */
export function parseStremioPlayerHash(hash: string): ParsedPlayerRoute {
  const withoutHash = hash.replace(/^#/, '');
  const pathOnly = withoutHash.split('?')[0] ?? '';
  const rawSegments = pathOnly.split('/').filter((segment) => segment.length > 0);

  if (rawSegments.length === 0 || rawSegments[0].toLowerCase() !== 'player') {
    return { isPlayerRoute: false, media: null };
  }

  const decodedSegments = rawSegments.slice(1).map(safeDecode);

  // Detect explicit type segment ("series", "movie", "anime") if present
  let hintType: string | undefined;
  for (const seg of decodedSegments) {
    const lower = seg.toLowerCase();
    if (lower === 'series' || lower === 'movie' || lower === 'anime') {
      hintType = lower;
    }
  }

  // First pass (reverse): prefer segments that contain episode info (most specific videoId)
  for (let i = decodedSegments.length - 1; i >= 0; i--) {
    const parsed = parseVideoId(decodedSegments[i], hintType);
    if (parsed && parsed.episode !== undefined) {
      return { isPlayerRoute: true, media: parsed };
    }
  }

  // Second pass: check for bare IMDb ID followed by /<season>/<episode> path segments
  for (let i = decodedSegments.length - 1; i >= 0; i--) {
    const parsed = parseVideoId(decodedSegments[i], hintType);
    if (parsed) {
      if (parsed.imdbId && parsed.episode === undefined) {
        const nextSeason = parsePositiveInt(decodedSegments[i + 1]);
        const nextEpisode = parsePositiveInt(decodedSegments[i + 2]);
        if (nextSeason !== undefined && nextEpisode !== undefined) {
          return {
            isPlayerRoute: true,
            media: {
              ...parsed,
              rawId: `${parsed.imdbId}:${nextSeason}:${nextEpisode}`,
              type: 'series',
              season: nextSeason,
              episode: nextEpisode,
            },
          };
        }
      }
      return { isPlayerRoute: true, media: parsed };
    }
  }

  // Third pass: scan inside any encoded URL / JSON segment for an embedded tt-id or kitsu-id
  for (let i = decodedSegments.length - 1; i >= 0; i--) {
    const seg = decodedSegments[i];
    const embeddedEpisode = seg.match(/(tt\d+:\d+:\d+)/i);
    if (embeddedEpisode) {
      return { isPlayerRoute: true, media: parseVideoId(embeddedEpisode[1], hintType) };
    }
    const embeddedKitsu = seg.match(/(kitsu:\d+:\d+)/i);
    if (embeddedKitsu) {
      return { isPlayerRoute: true, media: parseVideoId(embeddedKitsu[1], hintType) };
    }
  }

  return { isPlayerRoute: true, media: null };
}

/**
 * Passively parses Stremio addon HTTP requests such as:
 *   https://v3-cinemeta.strem.io/meta/series/tt0903747.json
 *   https://.../stream/series/tt0903747%3A1%3A1.json
 */
export function parseStremioAddonUrl(url: string): MediaContext | null {
  try {
    const parsedUrl = new URL(url);
    const match = parsedUrl.pathname.match(/\/(meta|stream)\/([^/]+)\/([^/]+?)(?:\.json)?$/i);
    if (!match) return null;
    const typeHint = safeDecode(match[2]);
    const idSegment = safeDecode(match[3]);
    return parseVideoId(idSegment, typeHint);
  } catch {
    return null;
  }
}
