import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  buildTasteProfile,
  rankForTasteProfile,
  rankSimilarCandidates,
  type MetaCandidate,
} from '../shared/recommendationScoring';
import type {
  RecommendationItem,
  RecommendationResponse,
  StremioLibrarySnapshot,
} from '../shared/types';

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';
const ANILIST_URL = 'https://graphql.anilist.co';
const ARM_BASE = 'https://arm.haglund.dev/api/v2';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const REQUEST_TIMEOUT_MS = 6000;
const MAX_REC_CACHE_ENTRIES = 60;
const MAX_META_CACHE_ENTRIES = 250;
const MAX_CATALOG_CACHE_ENTRIES = 40;
const MAX_ARM_CACHE_ENTRIES = 300;

interface CacheEntry {
  fetchedAt: number;
  response: RecommendationResponse;
}

interface RawCinemetaMeta {
  id?: string;
  imdb_id?: string;
  type?: string;
  name?: string;
  poster?: string;
  releaseInfo?: string;
  imdbRating?: string;
  genres?: string[];
  cast?: string[];
  director?: string[];
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function toMetaCandidate(raw: RawCinemetaMeta, fallbackType: 'movie' | 'series'): MetaCandidate | null {
  const id = raw.imdb_id || raw.id;
  if (!id || !/^tt\d+$/i.test(id) || !raw.name) return null;
  const type = raw.type === 'movie' || raw.type === 'series' ? raw.type : fallbackType;
  return {
    id,
    type,
    name: raw.name,
    poster: raw.poster,
    releaseInfo: raw.releaseInfo,
    imdbRating: raw.imdbRating,
    genres: Array.isArray(raw.genres) ? raw.genres : [],
    cast: Array.isArray(raw.cast) ? raw.cast : [],
    director: Array.isArray(raw.director) ? raw.director : [],
  };
}

export class RecommendationService {
  private readonly cachePath: string;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly metaCache = new Map<string, MetaCandidate>();
  private readonly catalogCache = new Map<string, { fetchedAt: number; metas: MetaCandidate[] }>();
  private readonly armImdbToMal = new Map<string, number | null>();
  private readonly armMalToImdb = new Map<number, string | null>();

  constructor(userDataDir: string) {
    this.cachePath = join(userDataDir, 'recommendations-cache.json');
    this.loadCache();
  }

  private loadCache(): void {
    try {
      if (!existsSync(this.cachePath)) return;
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as Record<string, CacheEntry>;
      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed)) {
        if (entry && now - entry.fetchedAt < CACHE_TTL_MS && Array.isArray(entry.response?.items)) {
          this.cache.set(key, entry);
        }
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private saveCache(): void {
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      const recent = Array.from(this.cache.entries()).slice(-60);
      writeFileSync(this.cachePath, JSON.stringify(Object.fromEntries(recent), null, 2), 'utf8');
    } catch {
      // Ignore write failures
    }
  }

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
      else break;
    }
  }

  private async fetchMeta(type: 'movie' | 'series', imdbId: string): Promise<MetaCandidate | null> {
    const key = `${type}:${imdbId}`;
    const existing = this.metaCache.get(key);
    if (existing) return existing;

    const json = await fetchJson<{ meta?: RawCinemetaMeta }>(
      `${CINEMETA_BASE}/meta/${encodeURIComponent(type)}/${encodeURIComponent(imdbId)}.json`,
    );
    const meta = json?.meta ? toMetaCandidate(json.meta, type) : null;
    if (meta) this.setBounded(this.metaCache, key, meta, MAX_META_CACHE_ENTRIES);
    return meta;
  }

  private async fetchGenreCatalog(
    type: 'movie' | 'series',
    genre: string,
  ): Promise<MetaCandidate[]> {
    const key = `${type}:${genre.toLowerCase()}`;
    const existing = this.catalogCache.get(key);
    if (existing && Date.now() - existing.fetchedAt < CACHE_TTL_MS) {
      return existing.metas;
    }

    const json = await fetchJson<{ metas?: RawCinemetaMeta[] }>(
      `${CINEMETA_BASE}/catalog/${encodeURIComponent(type)}/top/genre=${encodeURIComponent(genre)}.json`,
    );
    if (!json) return [];
    const metas = (json.metas ?? [])
      .map((m) => toMetaCandidate(m, type))
      .filter((m): m is MetaCandidate => m !== null);
    if (metas.length > 0) {
      this.setBounded(
        this.catalogCache,
        key,
        { fetchedAt: Date.now(), metas },
        MAX_CATALOG_CACHE_ENTRIES,
      );
    }
    return metas;
  }

  private async fetchAniListSimilar(
    imdbId: string,
    seedType: 'movie' | 'series',
  ): Promise<RecommendationItem[]> {
    // 1. Map IMDb -> MAL ID via ARM (bounded cache)
    const imdbKey = imdbId.toLowerCase();
    let malId: number | null;
    if (this.armImdbToMal.has(imdbKey)) {
      malId = this.armImdbToMal.get(imdbKey) ?? null;
    } else {
      const arm = await fetchJson<Array<{ myanimelist?: number | null }>>(
        `${ARM_BASE}/imdb?id=${encodeURIComponent(imdbId)}`,
      );
      malId = Array.isArray(arm)
        ? (arm.find((row) => typeof row.myanimelist === 'number' && row.myanimelist > 0)
            ?.myanimelist ?? null)
        : null;
      if (arm !== null) {
        this.setBounded(this.armImdbToMal, imdbKey, malId, MAX_ARM_CACHE_ENTRIES);
      }
    }
    if (!malId) return [];

    // 2. Query AniList community-voted recommendations (100% keyless)
    const query = `
      query ($idMal: Int) {
        Media(idMal: $idMal, type: ANIME) {
          recommendations(sort: RATING_DESC, perPage: 12) {
            nodes {
              rating
              mediaRecommendation {
                idMal
                format
                title { english romaji }
                coverImage { large }
                averageScore
                genres
                seasonYear
              }
            }
          }
        }
      }
    `;

    const gql = await fetchJson<{
      data?: {
        Media?: {
          recommendations?: {
            nodes?: Array<{
              rating?: number;
              mediaRecommendation?: {
                idMal?: number;
                format?: string;
                title?: { english?: string; romaji?: string };
                coverImage?: { large?: string };
                averageScore?: number;
                genres?: string[];
                seasonYear?: number;
              };
            }>;
          };
        };
      };
    }>(ANILIST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { idMal: malId } }),
    });

    const nodes = gql?.data?.Media?.recommendations?.nodes ?? [];
    if (nodes.length === 0) return [];

    // 3. Map top recommended MAL IDs back to IMDb IDs in parallel
    const mapped = await Promise.all(
      nodes.slice(0, 10).map(async (node, idx): Promise<RecommendationItem | null> => {
        const rec = node.mediaRecommendation;
        if (!rec?.idMal) return null;
        let recImdb: string | null;
        if (this.armMalToImdb.has(rec.idMal)) {
          recImdb = this.armMalToImdb.get(rec.idMal) ?? null;
        } else {
          const back = await fetchJson<{ imdb?: string | null }>(
            `${ARM_BASE}/ids?source=myanimelist&id=${rec.idMal}`,
          );
          recImdb =
            typeof back?.imdb === 'string' && /^tt\d+$/i.test(back.imdb) ? back.imdb : null;
          if (back !== null) {
            this.setBounded(this.armMalToImdb, rec.idMal, recImdb, MAX_ARM_CACHE_ENTRIES);
          }
        }
        if (!recImdb || recImdb.toLowerCase() === imdbId.toLowerCase()) return null;

        const recType: 'movie' | 'series' =
          rec.format === 'MOVIE' ? 'movie' : rec.format ? 'series' : seedType;
        const name = rec.title?.english || rec.title?.romaji || recImdb;
        const score = 100 - idx * 3 + Math.min(20, (node.rating ?? 0) / 100);
        const genres = Array.isArray(rec.genres) ? rec.genres.slice(0, 3) : [];
        const ratingStr =
          typeof rec.averageScore === 'number' && rec.averageScore > 0
            ? (rec.averageScore / 10).toFixed(1)
            : undefined;

        return {
          id: recImdb,
          type: recType,
          name,
          poster: rec.coverImage?.large,
          year: rec.seasonYear ? String(rec.seasonYear) : undefined,
          imdbRating: ratingStr,
          genres,
          reason:
            (node.rating ?? 0) >= 20
              ? `Fans also loved · ${genres.slice(0, 2).join(', ') || 'Anime'}`
              : genres.slice(0, 2).join(', ') || 'Similar anime',
          score: Math.round(score * 10) / 10,
          source: 'anilist',
        };
      }),
    );

    const dedup = new Map<string, RecommendationItem>();
    for (const item of mapped) {
      if (item && !dedup.has(item.id.toLowerCase())) {
        dedup.set(item.id.toLowerCase(), item);
      }
    }
    return Array.from(dedup.values());
  }

  async getMoreLikeThis(request: {
    type: 'movie' | 'series';
    imdbId: string;
  }): Promise<RecommendationResponse> {
    const key = `similar:${request.type}:${request.imdbId.toLowerCase()}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { ...cached.response, cached: true };
    }

    const seed = await this.fetchMeta(request.type, request.imdbId);
    if (!seed) {
      return {
        items: [],
        sourceLabel: 'Cinemeta',
        cached: false,
        fetchedAt: Date.now(),
        error: 'Metadata unavailable for this title.',
      };
    }

    const isAnimation = (seed.genres ?? []).some((g) => /animation|anime/i.test(g));
    const seedGenres = (seed.genres ?? []).slice(0, 3);
    if (seedGenres.length === 0) seedGenres.push('Drama');

    const [aniListItems, ...catalogLists] = await Promise.all([
      isAnimation ? this.fetchAniListSimilar(request.imdbId, request.type) : Promise.resolve([]),
      ...seedGenres.map((genre) => this.fetchGenreCatalog(request.type, genre)),
    ]);

    const cinemetaItems = rankSimilarCandidates(seed, catalogLists.flat(), 12);

    // Merge AniList community recommendations first (for anime), then Cinemeta matches
    const merged: RecommendationItem[] = [];
    const seen = new Set<string>([request.imdbId.toLowerCase()]);
    for (const item of [...aniListItems, ...cinemetaItems]) {
      const norm = item.id.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      merged.push(item);
      if (merged.length >= 12) break;
    }

    const sourceLabel =
      aniListItems.length > 0 ? 'AniList + Cinemeta' : 'Cinemeta Similarity';
    const response: RecommendationResponse = {
      items: merged,
      sourceLabel,
      cached: false,
      fetchedAt: Date.now(),
    };
    if (merged.length > 0) {
      this.setBounded(
        this.cache,
        key,
        { fetchedAt: Date.now(), response },
        MAX_REC_CACHE_ENTRIES,
      );
      this.saveCache();
    }
    return response;
  }

  async getPersonalizedRecommendations(
    snapshot: StremioLibrarySnapshot,
  ): Promise<RecommendationResponse> {
    // Build a stable cache key from the user's top 8 deduplicated library IDs (highest weight wins!)
    const seedEntries: Array<{ id: string; type: 'movie' | 'series'; weight: number }> = [];
    const seenSeeds = new Set<string>();
    const excludeIds = new Set<string>();

    const collect = (
      items: StremioLibrarySnapshot['watching'],
      weight: number,
      maxSeeds: number,
    ) => {
      let added = 0;
      for (const item of items) {
        if (!item.id || !/^tt\d+$/i.test(item.id)) continue;
        const normId = item.id.toLowerCase();
        excludeIds.add(normId);
        const t = item.type === 'movie' ? 'movie' : item.type === 'series' ? 'series' : null;
        if (t && added < maxSeeds) {
          const seedKey = `${t}:${normId}`;
          if (seenSeeds.has(seedKey)) continue;
          seenSeeds.add(seedKey);
          seedEntries.push({ id: item.id, type: t, weight });
          added++;
        }
      }
    };

    collect(snapshot.watching, 3.0, 4);
    collect(snapshot.watchlist, 2.0, 4);
    collect(snapshot.watched, 1.5, 4);

    if (seedEntries.length === 0) {
      // Cold-start fallback: popular series + movies
      const [topSeries, topMovies] = await Promise.all([
        this.fetchGenreCatalog('series', 'Drama'),
        this.fetchGenreCatalog('movie', 'Action'),
      ]);
      const items: RecommendationItem[] = [...topSeries.slice(0, 8), ...topMovies.slice(0, 8)].map(
        (m, idx) => ({
          id: m.id,
          type: m.type,
          name: m.name,
          poster: m.poster,
          year: m.releaseInfo,
          imdbRating: m.imdbRating,
          genres: m.genres ?? [],
          reason: m.imdbRating ? `Top Rated · ★ ${m.imdbRating}` : 'Popular pick',
          score: 80 - idx,
          source: 'cinemeta',
        }),
      );
      return {
        items,
        sourceLabel: 'Popular Picks',
        cached: false,
        fetchedAt: Date.now(),
      };
    }

    const sig = seedEntries
      .slice(0, 8)
      .map((s) => s.id)
      .join(',');
    const cacheKey = `forYou:${sig}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      // Still filter out anything newly added to watching/watchlist/watched
      const filtered = cached.response.items.filter((it) => !excludeIds.has(it.id.toLowerCase()));
      return { ...cached.response, items: filtered, cached: true };
    }

    const uniqueSeeds = seedEntries.slice(0, 8);

    const metas = await Promise.all(
      uniqueSeeds.map(async (s) => {
        const meta = await this.fetchMeta(s.type, s.id);
        return meta ? { meta, weight: s.weight } : null;
      }),
    );
    const validSeeds = metas.filter((m): m is { meta: MetaCandidate; weight: number } => m !== null);
    const profile = buildTasteProfile(validSeeds, excludeIds);

    const primaryType: 'movie' | 'series' = profile.preferSeries ? 'series' : 'movie';
    const secondaryType: 'movie' | 'series' = profile.preferSeries ? 'movie' : 'series';
    const topGenres = profile.topGenres.length > 0 ? profile.topGenres : ['Action', 'Drama'];

    // If user watches anime, also pull AniList recommendations from their top Animation seed
    const topAnimeSeed = validSeeds.find((s) =>
      (s.meta.genres ?? []).some((g) => /animation|anime/i.test(g)),
    );

    const [aniListRecs, ...catalogs] = await Promise.all([
      topAnimeSeed
        ? this.fetchAniListSimilar(topAnimeSeed.meta.id, topAnimeSeed.meta.type)
        : Promise.resolve([]),
      ...topGenres.slice(0, 3).map((g) => this.fetchGenreCatalog(primaryType, g)),
      this.fetchGenreCatalog(secondaryType, topGenres[0]),
    ]);

    const cinemetaRecs = rankForTasteProfile(profile, catalogs.flat(), 16);

    const merged: RecommendationItem[] = [];
    const seen = new Set<string>(profile.excludeIds);
    for (const item of [...aniListRecs.slice(0, 6), ...cinemetaRecs]) {
      const norm = item.id.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      merged.push(item);
      if (merged.length >= 16) break;
    }

    const response: RecommendationResponse = {
      items: merged,
      sourceLabel: aniListRecs.length > 0 ? 'Based on your library (AniList + Cinemeta)' : 'Based on your library',
      cached: false,
      fetchedAt: Date.now(),
    };
    if (merged.length > 0) {
      this.setBounded(
        this.cache,
        cacheKey,
        { fetchedAt: Date.now(), response },
        MAX_REC_CACHE_ENTRIES,
      );
      this.saveCache();
    }
    return response;
  }
}
