import type { RecommendationItem } from './types';

export interface MetaCandidate {
  id: string;
  type: 'movie' | 'series';
  name: string;
  poster?: string;
  releaseInfo?: string;
  imdbRating?: string;
  genres?: string[];
  cast?: string[];
  director?: string[];
}

export interface TasteProfile {
  genreWeights: Map<string, number>;
  topGenres: string[];
  preferSeries: boolean;
  excludeIds: Set<string>;
}

function normalizeSet(list?: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!list) return out;
  for (const item of list) {
    const clean = item.trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return out;
}

function parseStartYear(releaseInfo?: string): number | null {
  if (!releaseInfo) return null;
  const m = /(19\d{2}|20\d{2})/.exec(releaseInfo);
  if (!m) return null;
  const yr = Number(m[1]);
  return Number.isFinite(yr) ? yr : null;
}

function parseRating(raw?: string): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 10 ? n : 0;
}

/**
 * Scores how similar a candidate movie/series is to a seed title using genres,
 * cast/director overlap, release-era proximity, and IMDb rating quality.
 */
export function scoreSimilarCandidate(
  seed: MetaCandidate,
  candidate: MetaCandidate,
): { score: number; sharedGenres: string[]; reason: string } {
  const seedGenres = normalizeSet(seed.genres);
  const candGenres = normalizeSet(candidate.genres);

  const sharedGenres: string[] = [];
  const seenShared = new Set<string>();
  for (const g of candidate.genres ?? []) {
    const clean = g.trim();
    const key = clean.toLowerCase();
    if (key && seedGenres.has(key) && !seenShared.has(key)) {
      seenShared.add(key);
      sharedGenres.push(clean);
    }
  }

  const unionSize = new Set([...seedGenres, ...candGenres]).size;
  const jaccard = unionSize > 0 ? sharedGenres.length / unionSize : 0;

  let score = jaccard * 60;

  // Primary genre match bonus (e.g. both Animation or both Crime)
  const seedPrimary = seed.genres?.[0]?.trim().toLowerCase();
  if (seedPrimary && candGenres.has(seedPrimary)) {
    score += 12;
  }

  // Penalize mixing Animation with non-Animation unless both share Animation
  const seedIsAnim = seedGenres.has('animation');
  const candIsAnim = candGenres.has('animation');
  if (seedIsAnim !== candIsAnim) {
    score -= 18;
  }

  // Shared cast or director bonus
  const seedCast = normalizeSet(seed.cast);
  const candCast = normalizeSet(candidate.cast);
  let sharedPeople = 0;
  for (const p of candCast) {
    if (seedCast.has(p)) sharedPeople++;
  }
  const seedDir = normalizeSet(seed.director);
  for (const d of normalizeSet(candidate.director)) {
    if (seedDir.has(d)) sharedPeople += 2;
  }
  score += Math.min(18, sharedPeople * 6);

  // Era proximity bonus (up to +8 for within 10 years)
  const seedYear = parseStartYear(seed.releaseInfo);
  const candYear = parseStartYear(candidate.releaseInfo);
  if (seedYear !== null && candYear !== null) {
    const diff = Math.abs(seedYear - candYear);
    if (diff <= 5) score += 8;
    else if (diff <= 12) score += 5;
    else if (diff <= 20) score += 2;
  }

  // IMDb rating quality signal (up to +14)
  const rating = parseRating(candidate.imdbRating);
  if (rating > 0) {
    score += Math.max(0, (rating - 5.5) * 3.2);
  }

  const reasons: string[] = [];
  if (sharedGenres.length > 0) {
    reasons.push(sharedGenres.slice(0, 2).join(', '));
  }
  if (sharedPeople > 0) {
    reasons.push('Shared cast/crew');
  }
  if (rating >= 7.8) {
    reasons.push(`★ ${rating.toFixed(1)}`);
  }

  return {
    score: Math.round(score * 10) / 10,
    sharedGenres,
    reason: reasons.join(' · ') || 'Similar vibe',
  };
}

export function rankSimilarCandidates(
  seed: MetaCandidate,
  candidates: readonly MetaCandidate[],
  limit = 12,
): RecommendationItem[] {
  const seen = new Set<string>([seed.id.toLowerCase()]);
  const scored: RecommendationItem[] = [];

  for (const cand of candidates) {
    if (!cand.id || !cand.name) continue;
    const normId = cand.id.toLowerCase();
    if (seen.has(normId)) continue;
    seen.add(normId);

    const { score, reason } = scoreSimilarCandidate(seed, cand);
    if (score <= 5) continue;

    scored.push({
      id: cand.id,
      type: cand.type,
      name: cand.name,
      poster: cand.poster,
      year: cand.releaseInfo,
      imdbRating: cand.imdbRating,
      genres: cand.genres ?? [],
      reason,
      score,
      source: 'cinemeta',
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/**
 * Builds a weighted genre & type taste profile from the user's enriched seed titles.
 */
export function buildTasteProfile(
  seeds: ReadonlyArray<{ meta: MetaCandidate; weight: number }>,
  excludeIds: ReadonlySet<string>,
): TasteProfile {
  const genreWeights = new Map<string, number>();
  const genreLabels = new Map<string, string>();
  let seriesScore = 0;
  let movieScore = 0;

  for (const { meta, weight } of seeds) {
    if (meta.type === 'series') seriesScore += weight;
    else movieScore += weight;

    for (const rawGenre of meta.genres ?? []) {
      const clean = rawGenre.trim();
      const key = clean.toLowerCase();
      if (!key) continue;
      if (!genreLabels.has(key)) genreLabels.set(key, clean);
      genreWeights.set(key, (genreWeights.get(key) ?? 0) + weight);
    }
  }

  const topGenres = Array.from(genreWeights.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([key]) => genreLabels.get(key) ?? key);

  return {
    genreWeights,
    topGenres,
    preferSeries: seriesScore >= movieScore,
    excludeIds: new Set(Array.from(excludeIds).map((id) => id.toLowerCase())),
  };
}

export function rankForTasteProfile(
  profile: TasteProfile,
  candidates: readonly MetaCandidate[],
  limit = 16,
): RecommendationItem[] {
  const seen = new Set<string>(profile.excludeIds);
  const maxGenreWeight = Math.max(1, ...Array.from(profile.genreWeights.values()));
  const scored: RecommendationItem[] = [];

  for (const cand of candidates) {
    if (!cand.id || !cand.name) continue;
    const normId = cand.id.toLowerCase();
    if (seen.has(normId)) continue;
    seen.add(normId);

    const matchedGenres: string[] = [];
    const seenGenres = new Set<string>();
    let genreAffinity = 0;
    for (const g of cand.genres ?? []) {
      const clean = g.trim();
      const key = clean.toLowerCase();
      if (!key || seenGenres.has(key)) continue;
      seenGenres.add(key);
      const w = profile.genreWeights.get(key) ?? 0;
      if (w > 0) {
        matchedGenres.push(clean);
        genreAffinity += w / maxGenreWeight;
      }
    }
    if (matchedGenres.length === 0) continue;

    const rating = parseRating(cand.imdbRating);
    const typeBonus = (cand.type === 'series') === profile.preferSeries ? 6 : 0;
    const score = genreAffinity * 40 + Math.max(0, (rating - 6) * 6) + typeBonus;

    const reasonParts = [matchedGenres.slice(0, 2).join(', ')];
    if (rating >= 7.5) reasonParts.push(`★ ${rating.toFixed(1)}`);

    scored.push({
      id: cand.id,
      type: cand.type,
      name: cand.name,
      poster: cand.poster,
      year: cand.releaseInfo,
      imdbRating: cand.imdbRating,
      genres: cand.genres ?? [],
      reason: reasonParts.join(' · '),
      score: Math.round(score * 10) / 10,
      source: 'cinemeta',
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
