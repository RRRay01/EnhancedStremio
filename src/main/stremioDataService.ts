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
  private localImport: LocalStremioImportResult = { found: false, storageEntries: {} };
  private hydratedFromLocal = false;

  constructor(userDataDir: string, skipService?: SkipSegmentService) {
    this.cacheFilePath = join(userDataDir, 'stremio-library-cache.json');
    this.skipService = skipService;
    this.snapshot = this.loadCachedSnapshot();
  }

  private mergeFresherLocalStates(
    cloudItems: StremioLibraryItem[],
    localSource: unknown,
  ): void {
    if (!localSource) return;
    const localClassified = classifyLibraryItems(localSource);
    const localById = new Map<string, StremioLibraryItem>();
    for (const item of [
      ...localClassified.watching,
      ...localClassified.watchlist,
      ...localClassified.watched,
    ]) {
      localById.set(item.id, item);
    }

    for (const item of cloudItems) {
      const local = localById.get(item.id);
      if (!local) continue;
      const cloudTs = Date.parse(item.state.lastWatched ?? item.modifiedAt ?? '') || 0;
      const localTs = Date.parse(local.state.lastWatched ?? local.modifiedAt ?? '') || 0;
      if (localTs > cloudTs || (localTs === cloudTs && local.state.timeOffsetMs > item.state.timeOffsetMs)) {
        item.state = { ...local.state };
      }
    }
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
    return this.localImport;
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
    this.localImport = importLocalStremioData();

    const authKey = options?.activeSessionAuthKey?.trim() || this.localImport.authKey;
    const baseUser: StremioUserSummary | null =
      normalizeUserSummary(options?.activeSessionUser) ??
      normalizeUserSummary(this.localImport.profile?.auth?.user);
    const fallbackAddons: StremioAddonSummary[] =
      normalizeAddons(options?.activeSessionAddons).length > 0
        ? normalizeAddons(options?.activeSessionAddons)
        : normalizeAddons(this.localImport.profile?.addons);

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
        const classified = classifyLibraryItems(cloudItems);
        const fresherLocal =
          options?.activeSessionLibraryRecent ?? this.localImport.libraryRecent;
        this.mergeFresherLocalStates(
          [...classified.watching, ...classified.watchlist, ...classified.watched],
          fresherLocal,
        );
        await this.enrichWatchingSkipSegments(classified.watching);

        const cloudAddonsRaw =
          cloudAddonsResp && typeof cloudAddonsResp === 'object' && 'addons' in cloudAddonsResp
            ? (cloudAddonsResp as { addons?: unknown }).addons
            : cloudAddonsResp;
        const addons = normalizeAddons(cloudAddonsRaw);
        const user = normalizeUserSummary(cloudUserResp) ?? baseUser;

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

    this.snapshot = {
      ...EMPTY_LIBRARY_SNAPSHOT,
      syncedAt: Date.now(),
      localStremioFound: this.localImport.found,
      localStremioPath: this.localImport.sourcePath,
      hydratedFromLocal: this.hydratedFromLocal,
      user: baseUser,
      addons: fallbackAddons,
      error: authKey
        ? 'Could not reach Stremio cloud API and no local library cache was found.'
        : 'Not signed in yet and no local Stremio Desktop profile was found.',
    };
    this.saveCachedSnapshot(this.snapshot);
    return this.getSnapshot();
  }
}
