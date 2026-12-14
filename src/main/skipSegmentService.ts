import {
  mergeSegments,
  normalizeAniSkipResponse,
  normalizeIntroDbResponse,
} from '../shared/skipLogic';
import type { MediaContext, SkipLookupRequest, SkipLookupResponse, SkipSegment } from '../shared/types';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 250;
const FETCH_TIMEOUT_MS = 5000;
const USER_AGENT = 'StremioEnhancedCustom/1.0 (+https://github.com/local/stremio-enhanced)';

async function fetchJsonWithTimeout(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface ArmEntry {
  myanimelist?: number | null;
}

function extractMalIdFromArm(data: unknown, season?: number): number | null {
  if (!data) return null;
  if (Array.isArray(data)) {
    const valid = (data as ArmEntry[]).filter(
      (entry) => typeof entry?.myanimelist === 'number' && entry.myanimelist > 0,
    );
    if (valid.length === 0) return null;
    if (season !== undefined && season >= 1 && season <= valid.length) {
      return valid[season - 1].myanimelist ?? valid[0].myanimelist ?? null;
    }
    return valid[0].myanimelist ?? null;
  }
  const single = data as ArmEntry;
  if (typeof single.myanimelist === 'number' && single.myanimelist > 0) {
    return single.myanimelist;
  }
  return null;
}

export class SkipSegmentService {
  private readonly segmentCache = new Map<string, CacheEntry<SkipLookupResponse>>();
  private readonly malIdCache = new Map<string, CacheEntry<number | null>>();

  private getCached<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    // Refresh LRU order
    cache.delete(key);
    cache.set(key, entry);
    return entry.value;
  }

  private setCached<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  private async resolveMalId(media: MediaContext): Promise<number | null> {
    if (media.malId && media.malId > 0) return media.malId;

    if (media.kitsuId) {
      const cacheKey = `kitsu:${media.kitsuId}`;
      const cached = this.getCached(this.malIdCache, cacheKey);
      if (cached !== undefined) return cached;

      const data = await fetchJsonWithTimeout(
        `https://arm.haglund.dev/api/v2/ids?source=kitsu&id=${encodeURIComponent(String(media.kitsuId))}`,
      );
      const malId = extractMalIdFromArm(data);
      this.setCached(this.malIdCache, cacheKey, malId);
      return malId;
    }

    if (media.anilistId) {
      const cacheKey = `anilist:${media.anilistId}`;
      const cached = this.getCached(this.malIdCache, cacheKey);
      if (cached !== undefined) return cached;

      const data = await fetchJsonWithTimeout(
        `https://arm.haglund.dev/api/v2/ids?source=anilist&id=${encodeURIComponent(String(media.anilistId))}`,
      );
      const malId = extractMalIdFromArm(data);
      this.setCached(this.malIdCache, cacheKey, malId);
      return malId;
    }

    if (media.imdbId) {
      const cacheKey = `imdb:${media.imdbId}:s${media.season ?? 1}`;
      const cached = this.getCached(this.malIdCache, cacheKey);
      if (cached !== undefined) return cached;

      const data = await fetchJsonWithTimeout(
        `https://arm.haglund.dev/api/v2/imdb?id=${encodeURIComponent(media.imdbId)}`,
      );
      const malId = extractMalIdFromArm(data, media.season);
      this.setCached(this.malIdCache, cacheKey, malId);
      return malId;
    }

    return null;
  }

  private async queryIntroDb(media: MediaContext): Promise<SkipSegment[]> {
    if (!media.imdbId) return [];

    const params = new URLSearchParams({ imdb_id: media.imdbId });
    if (media.season !== undefined && media.episode !== undefined) {
      params.set('season', String(media.season));
      params.set('episode', String(media.episode));
    } else if (media.type === 'movie') {
      params.set('is_movie', 'true');
    } else {
      return [];
    }

    const data = await fetchJsonWithTimeout(`https://api.introdb.app/segments?${params.toString()}`);
    return normalizeIntroDbResponse(data);
  }

  private async queryAniSkip(media: MediaContext, duration?: number): Promise<SkipSegment[]> {
    if (media.episode === undefined) return [];
    const malId = await this.resolveMalId(media);
    if (!malId) return [];

    const epLength = duration && Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
    const url =
      `https://api.aniskip.com/v2/skip-times/${malId}/${media.episode}` +
      `?types=op&types=ed&types=recap&episodeLength=${epLength}`;

    const data = await fetchJsonWithTimeout(url);
    return normalizeAniSkipResponse(data);
  }

  async lookup(request: SkipLookupRequest): Promise<SkipLookupResponse> {
    const { media, duration } = request;
    const durationBucket = duration && Number.isFinite(duration) ? Math.round(duration / 30) * 30 : 0;
    const cacheKey = `${media.rawId}:${durationBucket}`;

    const cached = this.getCached(this.segmentCache, cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }

    const sourcesQueried: string[] = [];
    let introDbSegments: SkipSegment[] = [];
    let aniSkipSegments: SkipSegment[] = [];

    if (media.imdbId) {
      sourcesQueried.push('introdb');
      introDbSegments = await this.queryIntroDb(media);
    }

    const shouldQueryAniSkip =
      media.episode !== undefined &&
      (media.malId !== undefined ||
        media.kitsuId !== undefined ||
        media.anilistId !== undefined ||
        introDbSegments.length === 0);

    if (shouldQueryAniSkip) {
      sourcesQueried.push('aniskip');
      aniSkipSegments = await this.queryAniSkip(media, duration);
    }

    const merged = mergeSegments(introDbSegments, aniSkipSegments);
    const result: SkipLookupResponse = {
      segments: merged,
      cached: false,
      sourcesQueried,
    };

    this.setCached(this.segmentCache, cacheKey, result);
    return result;
  }
}
