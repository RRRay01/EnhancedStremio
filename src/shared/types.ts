export type SegmentType = 'intro' | 'recap' | 'outro' | 'post_credits';

export interface MediaContext {
  rawId: string;
  imdbId?: string;
  kitsuId?: number;
  malId?: number;
  anilistId?: number;
  type: 'series' | 'movie' | 'unknown';
  season?: number;
  episode?: number;
  title?: string;
  episodeTitle?: string;
}

export interface SkipSegment {
  type: SegmentType;
  startSec: number;
  endSec: number;
  source: 'introdb' | 'aniskip';
  confidence?: number;
  submissionCount?: number;
}

export interface PlaybackSnapshot {
  isPlayerRoute: boolean;
  playing: boolean;
  paused: boolean;
  currentTime: number;
  duration: number;
  media: MediaContext | null;
  segments: SkipSegment[];
  activeSegment: SkipSegment | null;
}

export interface SkipSettings {
  enabled: boolean;
  hotkey: string;
  types: Record<SegmentType, boolean>;
  autoSkip: Record<SegmentType, boolean>;
  autoSkipDelaySec: number;
  showUndoToast: boolean;
}

export interface AppSettings {
  skip: SkipSettings;
  subtitles: {
    fixOverlapsAndPosition: boolean;
    assFontSizePercent: number;
  };
  enabledPlugins: string[];
  enabledThemes: string[];
}

export type ExtensionKind = 'plugin' | 'theme';

export interface ExtensionMetadata {
  id: string;
  kind: ExtensionKind;
  name: string;
  description: string;
  version: string;
  author: string;
  enabled: boolean;
  filePath: string;
  sizeBytes: number;
}

export interface ExtensionListResponse {
  plugins: ExtensionMetadata[];
  themes: ExtensionMetadata[];
  pluginsDir: string;
  themesDir: string;
}

export interface PluginScriptEntry {
  id: string;
  name: string;
  code: string;
}

export interface StreamingServerStatus {
  online: boolean;
  url: string;
  checkedAt: number;
  managedByApp?: boolean;
  serverDir?: string;
  transcodeProfile?: string | null;
  keyframeSeekFixActive?: boolean;
  error?: string;
}

export interface SkipLookupRequest {
  media: MediaContext;
  duration?: number;
}

export interface SkipLookupResponse {
  segments: SkipSegment[];
  cached: boolean;
  sourcesQueried: string[];
}

export interface StremioLibraryItemState {
  lastWatched?: string;
  timeOffsetMs: number;
  durationMs: number;
  progressPercent: number;
  videoId?: string;
  season?: number;
  episode?: number;
  timesWatched: number;
  flaggedWatched: boolean;
}

export interface StremioLibraryItem {
  id: string;
  name: string;
  type: string;
  poster?: string;
  removed: boolean;
  temp: boolean;
  createdAt?: string;
  modifiedAt?: string;
  state: StremioLibraryItemState;
  skipSegments?: SkipSegment[];
}

export interface StremioAddonSummary {
  id: string;
  name: string;
  version: string;
  description?: string;
  types: string[];
}

export interface StremioUserSummary {
  id?: string;
  email?: string;
  avatar?: string;
  fullname?: string;
}

export interface StremioLibrarySnapshot {
  syncedAt: number;
  source: 'cloud' | 'local-stremio' | 'web-session' | 'none';
  localStremioFound: boolean;
  localStremioPath?: string;
  hydratedFromLocal: boolean;
  user: StremioUserSummary | null;
  watching: StremioLibraryItem[];
  watchlist: StremioLibraryItem[];
  watched: StremioLibraryItem[];
  addons: StremioAddonSummary[];
  totalItems: number;
  error?: string;
}

export const EMPTY_LIBRARY_SNAPSHOT: StremioLibrarySnapshot = {
  syncedAt: 0,
  source: 'none',
  localStremioFound: false,
  hydratedFromLocal: false,
  user: null,
  watching: [],
  watchlist: [],
  watched: [],
  addons: [],
  totalItems: 0,
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  skip: {
    enabled: true,
    hotkey: 'Enter',
    types: {
      intro: true,
      recap: true,
      outro: true,
      post_credits: false,
    },
    autoSkip: {
      intro: false,
      recap: false,
      outro: false,
      post_credits: false,
    },
    autoSkipDelaySec: 3,
    showUndoToast: true,
  },
  subtitles: {
    fixOverlapsAndPosition: true,
    assFontSizePercent: 100,
  },
  enabledPlugins: [],
  enabledThemes: [],
};

export interface AssFallbackFontResponse {
  name: string;
  bytes: Uint8Array;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up-to-date'
  | 'unsupported'
  | 'error';

export interface UpdateStatus {
  phase: UpdatePhase;
  currentVersion: string;
  availableVersion?: string;
  releaseNotes?: string;
  releaseDate?: string;
  downloadPercent?: number;
  bytesPerSecond?: number;
  transferredBytes?: number;
  totalBytes?: number;
  checkedAt?: number;
  error?: string;
}

export interface EnhancedBridgeAPI {
  getSettings(): Promise<AppSettings>;
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  getSkipSegments(request: SkipLookupRequest): Promise<SkipLookupResponse>;
  getAssFallbackFont(): Promise<AssFallbackFontResponse | null>;
  listExtensions(): Promise<ExtensionListResponse>;
  readExtensionSource(kind: ExtensionKind, id: string): Promise<string>;
  getEnabledPluginScripts(): Promise<PluginScriptEntry[]>;
  toggleExtension(kind: ExtensionKind, id: string, enabled: boolean): Promise<ExtensionListResponse>;
  openExtensionsFolder(kind: ExtensionKind): Promise<void>;
  probeStreamingServer(): Promise<StreamingServerStatus>;
  pluginStorageGet(pluginId: string, key: string): Promise<unknown>;
  pluginStorageSet(pluginId: string, key: string, value: unknown): Promise<void>;
  notifyRuntimeReady(): Promise<void>;
  getLibrarySnapshot(): Promise<StremioLibrarySnapshot>;
  syncLibrary(): Promise<StremioLibrarySnapshot>;
  reimportLocalStremio(): Promise<{ imported: boolean; keysImported: number; message: string }>;
  getUpdateStatus(): Promise<UpdateStatus>;
  checkForUpdates(): Promise<UpdateStatus>;
  downloadAndInstallUpdate(): Promise<UpdateStatus>;
  quitAndInstallUpdate(): Promise<void>;
  onExtensionsChanged(listener: (list: ExtensionListResponse) => void): () => void;
  onSettingsChanged(listener: (settings: AppSettings) => void): () => void;
  onLibraryChanged(listener: (snapshot: StremioLibrarySnapshot) => void): () => void;
  onUpdateStatusChanged(listener: (status: UpdateStatus) => void): () => void;
}
