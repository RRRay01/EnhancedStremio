import { parseVideoId } from './mediaParser';
import type {
  StremioAddonSummary,
  StremioLibraryItem,
  StremioUserSummary,
} from './types';

interface RawLibraryState {
  lastWatched?: unknown;
  timeOffset?: unknown;
  duration?: unknown;
  video_id?: unknown;
  timesWatched?: unknown;
  flaggedWatched?: unknown;
}

export interface RawLibraryItem {
  _id?: unknown;
  name?: unknown;
  type?: unknown;
  poster?: unknown;
  removed?: unknown;
  temp?: unknown;
  _ctime?: unknown;
  _mtime?: unknown;
  state?: RawLibraryState;
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function asNonNegativeNum(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
}

function toTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeLibraryItem(raw: RawLibraryItem): StremioLibraryItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = asNonEmptyString(raw._id);
  if (!id) return null;

  const name = asNonEmptyString(raw.name) ?? id;
  const type = asNonEmptyString(raw.type) ?? 'other';
  const poster = asNonEmptyString(raw.poster);
  const removed = Boolean(raw.removed);
  const temp = Boolean(raw.temp);
  const createdAt = asNonEmptyString(raw._ctime);
  const modifiedAt = asNonEmptyString(raw._mtime);

  const rawState = raw.state && typeof raw.state === 'object' ? raw.state : {};
  const lastWatched = asNonEmptyString(rawState.lastWatched);
  const timeOffsetMs = asNonNegativeNum(rawState.timeOffset);
  const durationMs = asNonNegativeNum(rawState.duration);
  const progressPercent =
    durationMs > 0 ? Math.min(100, Math.round((timeOffsetMs / durationMs) * 100)) : 0;

  const videoId = asNonEmptyString(rawState.video_id);
  const parsedVid = videoId ? parseVideoId(videoId, type) : null;
  const timesWatched = asNonNegativeNum(rawState.timesWatched);
  const flaggedWatched =
    rawState.flaggedWatched === true ||
    (typeof rawState.flaggedWatched === 'number' && rawState.flaggedWatched > 0);

  return {
    id,
    name,
    type,
    poster,
    removed,
    temp,
    createdAt,
    modifiedAt,
    state: {
      lastWatched,
      timeOffsetMs,
      durationMs,
      progressPercent,
      videoId,
      season: parsedVid?.season,
      episode: parsedVid?.episode,
      timesWatched,
      flaggedWatched,
    },
  };
}

export interface ClassifiedLibrary {
  watching: StremioLibraryItem[];
  watchlist: StremioLibraryItem[];
  watched: StremioLibraryItem[];
  totalItems: number;
}

/**
 * Accepts either an array of raw library items (from api.strem.io datastoreGet)
 * or Stremio Web's `{ items: Record<string, RawLibraryItem> }` container.
 */
export function classifyLibraryItems(input: unknown): ClassifiedLibrary {
  let rawList: RawLibraryItem[] = [];

  if (Array.isArray(input)) {
    rawList = input as RawLibraryItem[];
  } else if (input && typeof input === 'object') {
    const container = (input as { items?: unknown }).items ?? input;
    if (Array.isArray(container)) {
      rawList = container as RawLibraryItem[];
    } else if (container && typeof container === 'object') {
      rawList = Object.values(container as Record<string, RawLibraryItem>);
    }
  }

  const normalized: StremioLibraryItem[] = [];
  for (const raw of rawList) {
    const item = normalizeLibraryItem(raw);
    if (item) normalized.push(item);
  }

  const watching: StremioLibraryItem[] = [];
  const watchlist: StremioLibraryItem[] = [];
  const watched: StremioLibraryItem[] = [];

  for (const item of normalized) {
    if (item.removed) continue;

    const { timeOffsetMs, progressPercent, timesWatched, flaggedWatched, lastWatched, videoId } =
      item.state;
    const isCompletedMovie =
      item.type === 'movie' && (flaggedWatched || timesWatched > 0 || progressPercent >= 90);
    const hasInProgressOffset = timeOffsetMs > 10_000 && progressPercent < 90;
    const isActiveSeries =
      item.type === 'series' && Boolean(videoId) && Boolean(lastWatched) && !flaggedWatched;

    // Continue Watching: actively mid-playback or an in-progress series
    if (!isCompletedMovie && (hasInProgressOffset || isActiveSeries)) {
      watching.push(item);
    }

    // Watchlist / Library: explicitly saved items (not temp watch-only entries)
    if (!item.temp) {
      watchlist.push(item);
    }

    // Watched / Completed
    if (flaggedWatched || timesWatched > 0 || progressPercent >= 90) {
      watched.push(item);
    }
  }

  watching.sort(
    (a, b) =>
      toTimestampMs(b.state.lastWatched ?? b.modifiedAt) -
      toTimestampMs(a.state.lastWatched ?? a.modifiedAt),
  );

  watchlist.sort(
    (a, b) =>
      toTimestampMs(b.modifiedAt ?? b.createdAt) - toTimestampMs(a.modifiedAt ?? a.createdAt),
  );

  watched.sort(
    (a, b) =>
      toTimestampMs(b.state.lastWatched ?? b.modifiedAt) -
      toTimestampMs(a.state.lastWatched ?? a.modifiedAt),
  );

  return {
    watching,
    watchlist,
    watched,
    totalItems: normalized.filter((i) => !i.removed).length,
  };
}

interface RawAddonEntry {
  manifest?: {
    id?: unknown;
    name?: unknown;
    version?: unknown;
    description?: unknown;
    types?: unknown;
  };
}

export function normalizeAddons(rawAddons: unknown): StremioAddonSummary[] {
  if (!Array.isArray(rawAddons)) return [];
  const results: StremioAddonSummary[] = [];
  for (const entry of rawAddons as RawAddonEntry[]) {
    const manifest = entry?.manifest;
    if (!manifest || typeof manifest !== 'object') continue;
    const id = asNonEmptyString(manifest.id);
    const name = asNonEmptyString(manifest.name);
    if (!id || !name) continue;
    const version = asNonEmptyString(manifest.version) ?? '0.0.0';
    const description = asNonEmptyString(manifest.description);
    const types = Array.isArray(manifest.types)
      ? manifest.types.filter((t): t is string => typeof t === 'string')
      : [];
    results.push({ id, name, version, description, types });
  }
  return results;
}

export function normalizeUserSummary(rawUser: unknown): StremioUserSummary | null {
  if (!rawUser || typeof rawUser !== 'object') return null;
  const u = rawUser as Record<string, unknown>;
  const id = asNonEmptyString(u._id);
  const email = asNonEmptyString(u.email);
  const avatar = asNonEmptyString(u.avatar);
  const fullname = asNonEmptyString(u.fullname);
  if (!id && !email && !fullname) return null;
  return { id, email, avatar, fullname };
}
