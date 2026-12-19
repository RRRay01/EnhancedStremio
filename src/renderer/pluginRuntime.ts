import type {
  EnhancedBridgeAPI,
  PlaybackSnapshot,
  StremioLibrarySnapshot,
} from '../shared/types';
import type { PlaybackEventName, PlaybackListener, PlaybackTracker } from './playbackTracker';
import type { SkipOverlay } from './skipOverlay';

export type LibraryListener = (snapshot: StremioLibrarySnapshot) => void;

export interface PublicStremioEnhancedAPI {
  version: string;
  playback: {
    getState(): PlaybackSnapshot;
    on(event: PlaybackEventName, listener: PlaybackListener): () => void;
    seek(seconds: number): boolean;
  };
  library: {
    getSnapshot(): StremioLibrarySnapshot;
    sync(): Promise<StremioLibrarySnapshot>;
    on(event: 'sync', listener: LibraryListener): () => void;
  };
  ui: {
    toast(message: string, durationMs?: number): void;
  };
  storage: {
    get(pluginId: string, key: string): Promise<unknown>;
    set(pluginId: string, key: string, value: unknown): Promise<void>;
  };
}

export interface PluginRuntimeStatus {
  id: string;
  active: boolean;
  error?: string;
}

interface PluginHostInternal {
  register(
    id: string,
    factory: (api: PublicStremioEnhancedAPI, onCleanup: (fn: () => void) => void) => unknown,
  ): void;
  unload(id: string): void;
  getStatus(id: string): PluginRuntimeStatus;
}

declare global {
  interface Window {
    __stremioEnhancedIPC?: EnhancedBridgeAPI;
    stremioEnhanced?: PublicStremioEnhancedAPI;
    __sePluginHost?: PluginHostInternal;
  }
}

export class PluginRuntime {
  private readonly cleanups = new Map<string, () => void>();
  private readonly errors = new Map<string, string>();
  private readonly activeIds = new Set<string>();
  private readonly generations = new Map<string, number>();
  private readonly statusListeners = new Set<() => void>();
  private readonly libraryListeners = new Set<LibraryListener>();
  private librarySnapshot: StremioLibrarySnapshot;

  constructor(
    bridge: EnhancedBridgeAPI,
    tracker: PlaybackTracker,
    skipOverlay: SkipOverlay,
    initialLibrary: StremioLibrarySnapshot,
  ) {
    this.librarySnapshot = initialLibrary;

    const publicApi: PublicStremioEnhancedAPI = Object.freeze({
      version: '1.0.0',
      playback: Object.freeze({
        getState: () => tracker.getSnapshot(),
        on: (event: PlaybackEventName, listener: PlaybackListener) => tracker.on(event, listener),
        seek: (seconds: number) => tracker.seek(seconds),
      }),
      library: Object.freeze({
        getSnapshot: () => structuredClone(this.librarySnapshot),
        sync: () => bridge.syncLibrary(),
        on: (_event: 'sync', listener: LibraryListener) => {
          this.libraryListeners.add(listener);
          return () => this.libraryListeners.delete(listener);
        },
      }),
      ui: Object.freeze({
        toast: (message: string, durationMs?: number) => skipOverlay.showToast(message, durationMs),
      }),
      storage: Object.freeze({
        get: (pluginId: string, key: string) => bridge.pluginStorageGet(pluginId, key),
        set: (pluginId: string, key: string, value: unknown) =>
          bridge.pluginStorageSet(pluginId, key, value),
      }),
    });

    window.stremioEnhanced = publicApi;

    // Internal host used by Electron Main Process (webContents.executeJavaScript)
    // to mount and unmount user-approved plugins without needing unsafe-eval.
    window.__sePluginHost = {
      register: (
        id: string,
        factory: (api: PublicStremioEnhancedAPI, onCleanup: (fn: () => void) => void) => unknown,
      ) => {
        this.unload(id);
        this.errors.delete(id);
        const gen = (this.generations.get(id) ?? 0) + 1;
        this.generations.set(id, gen);
        const isCurrent = () => this.generations.get(id) === gen && this.activeIds.has(id);

        const pluginCleanups: Array<() => void> = [];
        let cleanedUp = false;
        const invokeSafe = (fn: () => void) => {
          try {
            fn();
          } catch (err) {
            console.error(`[StremioEnhanced] Plugin "${id}" cleanup error:`, err);
          }
        };
        const registerCleanup = (fn: () => void) => {
          if (typeof fn !== 'function') return;
          if (cleanedUp || this.generations.get(id) !== gen) {
            invokeSafe(fn);
            return;
          }
          pluginCleanups.push(fn);
        };
        const runCleanups = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          const fns = pluginCleanups.splice(0);
          for (const fn of fns) {
            invokeSafe(fn);
          }
        };

        // Per-plugin API wrapper that auto-tracks playback & library subscriptions and isolates storage
        const scopedApi: PublicStremioEnhancedAPI = Object.freeze({
          ...publicApi,
          playback: Object.freeze({
            ...publicApi.playback,
            on: (event: PlaybackEventName, listener: PlaybackListener) => {
              if (cleanedUp || this.generations.get(id) !== gen) return () => {};
              const unsub = tracker.on(event, listener);
              registerCleanup(unsub);
              return unsub;
            },
          }),
          library: Object.freeze({
            ...publicApi.library,
            on: (event: 'sync', listener: LibraryListener) => {
              if (cleanedUp || this.generations.get(id) !== gen) return () => {};
              const unsub = publicApi.library.on(event, listener);
              registerCleanup(unsub);
              return unsub;
            },
          }),
          storage: Object.freeze({
            get: (_pluginId: string, key: string) => bridge.pluginStorageGet(id, key),
            set: (_pluginId: string, key: string, value: unknown) =>
              bridge.pluginStorageSet(id, key, value),
          }),
        });

        this.cleanups.set(id, runCleanups);
        this.activeIds.add(id);

        try {
          const maybeCleanup = factory(scopedApi, registerCleanup);
          if (typeof maybeCleanup === 'function') {
            registerCleanup(maybeCleanup as () => void);
          } else if (
            maybeCleanup &&
            typeof (maybeCleanup as PromiseLike<unknown>).then === 'function'
          ) {
            void Promise.resolve(maybeCleanup).then(
              (resolved) => {
                if (!isCurrent()) {
                  if (typeof resolved === 'function') {
                    invokeSafe(resolved as () => void);
                  }
                  runCleanups();
                  return;
                }
                if (typeof resolved === 'function') {
                  registerCleanup(resolved as () => void);
                }
              },
              (err) => {
                runCleanups();
                if (this.generations.get(id) !== gen) return;
                this.cleanups.delete(id);
                this.activeIds.delete(id);
                const message = err instanceof Error ? err.message : String(err);
                this.errors.set(id, message);
                console.error(`[StremioEnhanced] Async plugin "${id}" rejected:`, err);
                this.notifyStatusChange();
              },
            );
          }
        } catch (err) {
          runCleanups();
          this.cleanups.delete(id);
          this.activeIds.delete(id);
          const message = err instanceof Error ? err.message : String(err);
          this.errors.set(id, message);
          console.error(`[StremioEnhanced] Plugin "${id}" threw an error:`, err);
        }
        this.notifyStatusChange();
      },
      unload: (id: string) => {
        this.unload(id);
        this.notifyStatusChange();
      },
      getStatus: (id: string) => this.getStatus(id),
    };
  }

  unload(id: string): void {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    const cleanup = this.cleanups.get(id);
    if (cleanup) {
      try {
        cleanup();
      } catch (err) {
        console.error(`[StremioEnhanced] Plugin "${id}" cleanup error:`, err);
      }
      this.cleanups.delete(id);
    }
    this.activeIds.delete(id);
    this.errors.delete(id);
  }

  getStatus(id: string): PluginRuntimeStatus {
    return {
      id,
      active: this.activeIds.has(id),
      error: this.errors.get(id),
    };
  }

  updateLibrarySnapshot(next: StremioLibrarySnapshot): void {
    this.librarySnapshot = next;
    for (const listener of this.libraryListeners) {
      try {
        listener(structuredClone(next));
      } catch (err) {
        console.error('[StremioEnhanced] Library listener error:', err);
      }
    }
  }

  onStatusChange(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private notifyStatusChange(): void {
    for (const listener of this.statusListeners) {
      try {
        listener();
      } catch {
        // Ignore UI callback error
      }
    }
  }
}
