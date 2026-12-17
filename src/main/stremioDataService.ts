import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  classifyLibraryItems,
  normalizeAddons,
  normalizeUserSummary,
} from '../shared/libraryParser';
import { parseVideoId } from '../shared/mediaParser';
import {
  EMPTY_LIBRARY_SNAPSHOT,
  type StremioAddonSummary,
  type StremioLibraryItem,
  type StremioLibrarySnapshot,
  type StremioUserSummary,
} from '../shared/types';
import {
  importLocalStremioData,
  type LocalStremioImportResult,
} from './localStremioImporter';
import type { SkipSegmentService } from './skipSegmentService';

const STREMIO_API_BASE = 'https://api.strem.io/api';
const API_TIMEOUT_MS = 6000;

/**
 * Private Main-Process-only representation of an installed stream-capable addon.
 * Kept strictly in memory — NEVER serialized to disk cache or exposed via IPC snapshots,
 * because addon transportUrls may embed Debrid API keys.
 */
export interface StreamAddonEndpoint {
  id: string;
  name: string;
  transportUrl: string;
  types: string[];
}

function addonSupportsResource(resources: unknown, target: string): boolean {
  if (!Array.isArray(resources)) return false;
  for (const r of resources) {
    if (r === target) return true;
    if (r && typeof r === 'object' && (r as { name?: unknown }).name === target) return true;
  }
  return false;
}

function extractStreamAddonEndpoints(rawAddons: unknown): StreamAddonEndpoint[] {
  if (!Array.isArray(rawAddons)) return [];
  const results: StreamAddonEndpoint[] = [];
  for (const entry of rawAddons as Array<{
    transportUrl?: unknown;
    manifest?: {
      id?: unknown;
      name?: unknown;
      types?: unknown;
      resources?: unknown;
    };
  }>) {
    const transportUrl = typeof entry?.transportUrl === 'string' ? entry.transportUrl.trim() : '';
    const manifest = entry?.manifest;
    if (!transportUrl || !/^https?:\/\//i.test(transportUrl) || !manifest || typeof manifest !== 'object') {
      continue;
    }
    const id = typeof manifest.id === 'string' ? manifest.id.trim() : '';
    const name = typeof manifest.name === 'string' ? manifest.name.trim() : '';
    if (!id || !name) continue;
    if (
      id.includes('cinemeta') ||
      id.includes('opensubtitles') ||
      id.includes('watchhub')
    ) {
      continue;
    }
    if (!addonSupportsResource(manifest.resources, 'stream')) continue;
    const types = Array.isArray(manifest.types)
      ? manifest.types.filter((t): t is string => typeof t === 'string')
      : [];
    results.push({ id, name, transportUrl, types });
  }
  return results;
}

function extractSubtitleAddonEndpoints(rawAddons: unknown): StreamAddonEndpoint[] {
  if (!Array.isArray(rawAddons)) return [];
  const results: StreamAddonEndpoint[] = [];
  for (const entry of rawAddons as Array<{
    transportUrl?: unknown;
    manifest?: {
      id?: unknown;
      name?: unknown;
      types?: unknown;
      resources?: unknown;
    };
  }>) {
    const transportUrl = typeof entry?.transportUrl === 'string' ? entry.transportUrl.trim() : '';
    const manifest = entry?.manifest;
    if (!transportUrl || !/^https?:\/\//i.test(transportUrl) || !manifest || typeof manifest !== 'object') {
      continue;
    }
    const id = typeof manifest.id === 'string' ? manifest.id.trim() : '';
    const name = typeof manifest.name === 'string' ? manifest.name.trim() : '';
    if (!id || !name) continue;
    if (!addonSupportsResource(manifest.resources, 'subtitles')) continue;
    const types = Array.isArray(manifest.types)
      ? manifest.types.filter((t): t is string => typeof t === 'string')
      : [];
    results.push({ id, name, transportUrl, types });
  }
  return results;
}

async function postStremioApi(endpoint: string, body: Record<string, unknown>): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const response = await fetch(`${STREMIO_API_BASE}/${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { result?: unknown; error?: unknown };
    if (json && json.error) return null;
    return json?.result !== undefined ? json.result : json;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class StremioDataService {
  private readonly cacheFilePath: string;
  private readonly skipService?: SkipSegmentService;
  private snapshot: StremioLibrarySnapshot;
  private localImport: LocalStremioImportResult = { found: false, storageEntries: {}, customAddonCount: 0 };
  private streamAddonEndpoints: StreamAddonEndpoint[] = [];
  private subtitleAddonEndpoints: StreamAddonEndpoint[] = [];
  private hydratedFromLocal = false;
  private syncSeq = 0;

  constructor(userDataDir: string, skipService?: SkipSegmentService) {
    this.cacheFilePath = join(userDataDir, 'stremio-library-cache.json');
    this.skipService = skipService;
    this.snapshot = this.loadCachedSnapshot();
    this.hydratedFromLocal = Boolean(this.snapshot.hydratedFromLocal);
  }

  private mergeFresherLocalRawItems(cloudRawItems: unknown[], localSource: unknown): unknown[] {
    if (!localSource) return cloudRawItems;
    const localEntries: Array<Record<string, unknown>> = Array.isArray(localSource)
      ? (localSource as Array<Record<string, unknown>>)
      : localSource &&
          typeof localSource === 'object' &&
          'items' in localSource &&
          (localSource as { items?: unknown }).items &&
          typeof (localSource as { items?: unknown }).items === 'object'
        ? Object.values((localSource as { items: Record<string, Record<string, unknown>> }).items)
        : [];
    if (localEntries.length === 0) return cloudRawItems;

    const localById = new Map<string, Record<string, unknown>>();
    for (const entry of localEntries) {
      const id = typeof entry?._id === 'string' ? entry._id : typeof entry?.id === 'string' ? entry.id : '';
      if (id) localById.set(id, entry);
    }

    const readTs = (entry: Record<string, unknown>): number => {
      const st = entry.state as Record<string, unknown> | undefined;
      return (
        Date.parse(String(st?.lastWatched ?? entry._mtime ?? entry.mtime ?? '')) || 0
      );
    };
    const readOffset = (entry: Record<string, unknown>): number => {
      const st = entry.state as Record<string, unknown> | undefined;
      return typeof st?.timeOffset === 'number' ? st.timeOffset : 0;
    };

    const merged = cloudRawItems.map((raw) => {
      if (!raw || typeof raw !== 'object') return raw;
      const obj = raw as Record<string, unknown>;
      const id = typeof obj._id === 'string' ? obj._id : typeof obj.id === 'string' ? obj.id : '';
      const local = id ? localById.get(id) : undefined;
      if (!local) return raw;
      const cloudTs = readTs(obj);
      const localTs = readTs(local);
      if (localTs > cloudTs || (localTs === cloudTs && readOffset(local) > readOffset(obj))) {
        return {
          ...obj,
          _mtime: local._mtime ?? obj._mtime,
          state:
            local.state && typeof local.state === 'object'
              ? { ...(obj.state as Record<string, unknown> | undefined), ...(local.state as Record<string, unknown>) }
              : obj.state,
        };
      }
      return raw;
    });

    return merged;
  }

  private async enrichWatchingSkipSegments(items: StremioLibraryItem[]): Promise<void> {
    if (!this.skipService || items.length === 0) return;
    const targets = items.slice(0, 10);

    await Promise.all(
      targets.map(async (item) => {
        const rawTarget = item.state.videoId || item.id;
        const media = parseVideoId(rawTarget, item.type);
        if (!media) return;
        try {
          const durationSec =
            item.state.durationMs > 0 ? Math.round(item.state.durationMs / 1000) : undefined;
          const res = await this.skipService!.lookup({ media, duration: durationSec });
          if (res.segments.length > 0) {
            item.skipSegments = res.segments;
          }
        } catch {
          // Non-fatal: skip enrichment fails silently
        }
      }),
    );
  }

  private loadCachedSnapshot(): StremioLibrarySnapshot {
    try {
      if (existsSync(this.cacheFilePath)) {
        const parsed = JSON.parse(readFileSync(this.cacheFilePath, 'utf8')) as StremioLibrarySnapshot;
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.watching)) {
          return parsed;
        }
      }
    } catch {
      // Ignore corrupt cache
    }
    return structuredClone(EMPTY_LIBRARY_SNAPSHOT);
  }

  private saveCachedSnapshot(next: StremioLibrarySnapshot): void {
    try {
      mkdirSync(dirname(this.cacheFilePath), { recursive: true });
      writeFileSync(this.cacheFilePath, JSON.stringify(next, null, 2), 'utf8');
    } catch {
      // Ignore disk write failure
    }
  }

  getSnapshot(): StremioLibrarySnapshot {
    return structuredClone(this.snapshot);
  }

  getLocalImport(): LocalStremioImportResult {
    return this.localImport;
  }

  markHydratedFromLocal(): void {
    this.hydratedFromLocal = true;
    this.snapshot = { ...this.snapshot, hydratedFromLocal: true };
    this.saveCachedSnapshot(this.snapshot);
  }

  refreshLocalImport(): LocalStremioImportResult {
    this.localImport = importLocalStremioData();
    const localEndpoints = extractStreamAddonEndpoints(this.localImport.profile?.addons);
    if (localEndpoints.length > 0 && this.streamAddonEndpoints.length === 0) {
      this.streamAddonEndpoints = localEndpoints;
    }
    const localSubEndpoints = extractSubtitleAddonEndpoints(this.localImport.profile?.addons);
    if (localSubEndpoints.length > 0 && this.subtitleAddonEndpoints.length === 0) {
      this.subtitleAddonEndpoints = localSubEndpoints;
    }
    return this.localImport;
  }

  /**
   * Main-Process-only accessor for stream-capable addon endpoints (never leaked over IPC or disk cache).
   */
  getStreamAddonEndpoints(type: 'movie' | 'series'): StreamAddonEndpoint[] {
    if (this.streamAddonEndpoints.length === 0) {
      const localEndpoints = extractStreamAddonEndpoints(this.localImport.profile?.addons);
      if (localEndpoints.length > 0) {
        this.streamAddonEndpoints = localEndpoints;
      }
    }
    return this.streamAddonEndpoints.filter(
      (addon) => addon.types.length === 0 || addon.types.includes(type),
    );
  }

  /**
   * Main-Process-only accessor for subtitle-capable addon endpoints (used as fallback for Top 5 Subtitles).
   */
  getSubtitleAddonEndpoints(type: 'movie' | 'series'): StreamAddonEndpoint[] {
    if (this.subtitleAddonEndpoints.length === 0) {
      const localSubEndpoints = extractSubtitleAddonEndpoints(this.localImport.profile?.addons);
      if (localSubEndpoints.length > 0) {
        this.subtitleAddonEndpoints = localSubEndpoints;
      }
    }
    return this.subtitleAddonEndpoints.filter(
      (addon) => addon.types.length === 0 || addon.types.includes(type),
    );
  }

  /**
   * Synchronizes Watchlist, Continue Watching, Watched, Addons, and User summary.
   * Prefers Stremio's cloud datastore using `activeSessionAuthKey` (or local Stremio's authKey),
   * and falls back cleanly to local Stremio Desktop `library_recent` + `profile` when offline.
   */
  async sync(options?: {
    activeSessionAuthKey?: string;
    activeSessionUser?: unknown;
    activeSessionAddons?: unknown;
    activeSessionLibraryRecent?: unknown;
  }): Promise<StremioLibrarySnapshot> {
    const seq = ++this.syncSeq;

    // Avoid redundant synchronous LevelDB disk scans when active web session data is already supplied
    const hasActiveSessionData = Boolean(
      options?.activeSessionAuthKey?.trim() && options?.activeSessionLibraryRecent,
    );
    if (!hasActiveSessionData || !this.localImport.found) {
      this.localImport = importLocalStremioData();
    }

    const authKey = options?.activeSessionAuthKey?.trim() || this.localImport.authKey;
    const baseUser: StremioUserSummary | null =
      normalizeUserSummary(options?.activeSessionUser) ??
      normalizeUserSummary(this.localImport.profile?.auth?.user);
    const webAddons = normalizeAddons(options?.activeSessionAddons);
    const localAddons = normalizeAddons(this.localImport.profile?.addons);
    const webEndpoints = extractStreamAddonEndpoints(options?.activeSessionAddons);
    const localEndpoints = extractStreamAddonEndpoints(this.localImport.profile?.addons);
    const webSubEndpoints = extractSubtitleAddonEndpoints(options?.activeSessionAddons);
    const localSubEndpoints = extractSubtitleAddonEndpoints(this.localImport.profile?.addons);

    const useLocalFallback = localEndpoints.length > webEndpoints.length || (webAddons.length === 0 && localAddons.length > 0);
    const fallbackAddons: StremioAddonSummary[] = useLocalFallback ? localAddons : webAddons;
    const fallbackStreamEndpoints = useLocalFallback ? localEndpoints : webEndpoints;
    const fallbackSubEndpoints =
      localSubEndpoints.length > webSubEndpoints.length ? localSubEndpoints : webSubEndpoints;
    if (fallbackStreamEndpoints.length > 0) {
      this.streamAddonEndpoints = fallbackStreamEndpoints;
    }
    if (fallbackSubEndpoints.length > 0) {
      this.subtitleAddonEndpoints = fallbackSubEndpoints;
    }

    if (authKey) {
      const [cloudItems, cloudAddonsResp, cloudUserResp] = await Promise.all([
        postStremioApi('datastoreGet', {
          type: 'DatastoreGet',
          authKey,
          collection: 'libraryItem',
          ids: [],
          all: true,
        }),
        postStremioApi('addonCollectionGet', {
          type: 'AddonCollectionGet',
          authKey,
          update: true,
        }),
        postStremioApi('getUser', {
          type: 'GetUser',
          authKey,
        }),
      ]);

      if (Array.isArray(cloudItems)) {
        const fresherLocal =
          options?.activeSessionLibraryRecent ?? this.localImport.libraryRecent;
        const mergedRaw = this.mergeFresherLocalRawItems(cloudItems, fresherLocal);
        const classified = classifyLibraryItems(mergedRaw);
        await this.enrichWatchingSkipSegments(classified.watching);

        if (seq !== this.syncSeq) {
          return this.getSnapshot();
        }

        const cloudAddonsRaw =
          cloudAddonsResp && typeof cloudAddonsResp === 'object' && 'addons' in cloudAddonsResp
            ? (cloudAddonsResp as { addons?: unknown }).addons
            : cloudAddonsResp;
        const addons = normalizeAddons(cloudAddonsRaw);
        const cloudStreamEndpoints = extractStreamAddonEndpoints(cloudAddonsRaw);
        if (cloudStreamEndpoints.length > 0) {
          this.streamAddonEndpoints = cloudStreamEndpoints;
        }
        const cloudSubEndpoints = extractSubtitleAddonEndpoints(cloudAddonsRaw);
        if (cloudSubEndpoints.length > 0) {
          this.subtitleAddonEndpoints = cloudSubEndpoints;
        }
        const user = normalizeUserSummary(cloudUserResp) ?? baseUser;

        if (seq !== this.syncSeq) {
      return this.getSnapshot();
    }
    this.snapshot = {
          syncedAt: Date.now(),
          source: 'cloud',
          localStremioFound: this.localImport.found,
          localStremioPath: this.localImport.sourcePath,
          hydratedFromLocal: this.hydratedFromLocal,
          user,
          watching: classified.watching,
          watchlist: classified.watchlist,
          watched: classified.watched,
          addons: addons.length > 0 ? addons : fallbackAddons,
          totalItems: classified.totalItems,
        };
        this.saveCachedSnapshot(this.snapshot);
        return this.getSnapshot();
      }
    }

    // Fallback: use active Web session library_recent or local Stremio Desktop library_recent
    const fallbackLibrarySource =
      options?.activeSessionLibraryRecent ?? this.localImport.libraryRecent;

    if (fallbackLibrarySource) {
      const classified = classifyLibraryItems(fallbackLibrarySource);
      await this.enrichWatchingSkipSegments(classified.watching);
      if (seq !== this.syncSeq) {
        return this.getSnapshot();
      }
      if (seq !== this.syncSeq) {
      return this.getSnapshot();
    }
    this.snapshot = {
        syncedAt: Date.now(),
        source: options?.activeSessionLibraryRecent ? 'web-session' : 'local-stremio',
        localStremioFound: this.localImport.found,
        localStremioPath: this.localImport.sourcePath,
        hydratedFromLocal: this.hydratedFromLocal,
        user: baseUser,
        watching: classified.watching,
        watchlist: classified.watchlist,
        watched: classified.watched,
        addons: fallbackAddons,
        totalItems: classified.totalItems,
      };
      this.saveCachedSnapshot(this.snapshot);
      return this.getSnapshot();
    }

    if (seq !== this.syncSeq) {
      return this.getSnapshot();
    }
    const hasGuestAddons = fallbackAddons.length > 0;
    this.snapshot = {
      ...EMPTY_LIBRARY_SNAPSHOT,
      syncedAt: Date.now(),
      source: hasGuestAddons
        ? options?.activeSessionAddons
          ? 'web-session'
          : 'local-stremio'
        : 'none',
      localStremioFound: this.localImport.found,
      localStremioPath: this.localImport.sourcePath,
      hydratedFromLocal: this.hydratedFromLocal,
      user: baseUser,
      addons: fallbackAddons,
      error: hasGuestAddons
        ? undefined
        : authKey
          ? 'Could not reach Stremio cloud API and no local library cache was found.'
          : 'Not signed in yet and no local Stremio Desktop profile was found.',
    };
    this.saveCachedSnapshot(this.snapshot);
    return this.getSnapshot();
  }
}
