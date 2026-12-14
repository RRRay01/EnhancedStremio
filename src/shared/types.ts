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
  source: 'introdb' | 'aniskip' | 'chapters';
  confidence?: number;
  submissionCount?: number;
}

export interface MpvChapter {
  title: string;
  time: number;
}

export interface MpvPlaybackState {
  active: boolean;
  playing: boolean;
  paused: boolean;
  buffering: boolean;
  currentTime: number;
  duration: number;
  videoCodec?: string;
  audioCodec?: string;
  hwdec?: string;
  width?: number;
  height?: number;
  chapters: MpvChapter[];
  path?: string;
}

export interface MpvRuntimeStatus {
  available: boolean;
  enabled: boolean;
  initialized: boolean;
  dllPath?: string;
  mpvVersion?: string;
  ffmpegVersion?: string;
  hwdec?: string;
  lastLoadMs?: number;
  usedDirectCdnUrl?: boolean;
  streamMode?: 'direct-proxy' | 'direct' | 'hlsv2' | 'local-torrent';
  error?: string;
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
  engine?: 'libmpv' | 'html5';
}

export interface SkipSettings {
  enabled: boolean;
  hotkey: string;
  types: Record<SegmentType, boolean>;
  autoSkip: Record<SegmentType, boolean>;
  autoSkipDelaySec: number;
  showUndoToast: boolean;
}

export interface PlayerSettings {
  useLibmpv: boolean;
  hardwareDecoding: boolean;
  preloadNextEpisode: boolean;
  autoPlayNextEpisode: boolean;
}

export interface StreamPickerSettings {
  enabled: boolean;
  preferredSubLang: string;
  preferCachedDebrid: boolean;
  autoProbeTopStreams: boolean;
}

export interface AppSettings {
  skip: SkipSettings;
  subtitles: {
    fixOverlapsAndPosition: boolean;
    assFontSizePercent: number;
  };
  player: PlayerSettings;
  streamPicker: StreamPickerSettings;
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

export interface StremioStreamRaw {
  name?: string;
  title?: string;
  description?: string;
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  sources?: string[];
  behaviorHints?: {
    bingeGroup?: string;
    filename?: string;
    videoSize?: number;
    notWebReady?: boolean;
  };
  addonName?: string;
  addonId?: string;
  addonTransportUrl?: string;
}

export interface ProbedSubtitleTrack {
  language: string;
  title?: string;
  codec: string;
  isAss: boolean;
}

export interface RankedStream {
  id: string;
  stream: StremioStreamRaw;
  score: number;
  displayName: string;
  displayTitle: string;
  addonName: string;
  resolution: '4K' | '1080p' | '720p' | 'SD' | 'Unknown';
  resolutionPx: number;
  isCachedDebrid: boolean;
  debridProvider?: string;
  seeders: number | null;
  sizeBytes: number | null;
  sizeLabel?: string;
  codec?: string;
  isHdr: boolean;
  hasPreferredSubHint: boolean;
  hasMultiSubHint: boolean;
  probedSubtitles?: ProbedSubtitleTrack[];
  hasVerifiedPreferredSub: boolean;
  hasVerifiedPreferredAss: boolean;
  reasons: string[];
  playerHashUrl?: string;
}

export interface StreamPickerRequest {
  type: 'movie' | 'series';
  imdbId: string;
  videoId: string;
  probeTop?: boolean;
}

export interface StreamPickerResponse {
  videoId: string;
  preferredSubLang: string;
  streams: RankedStream[];
  recommended: RankedStream | null;
  probedCount: number;
  queriedAddons: number;
  fetchedAt: number;
  error?: string;
}

export interface NextEpisodeInfo {
  imdbId: string;
  seriesTitle: string;
  season: number;
  episode: number;
  videoId: string;
  episodeTitle?: string;
  thumbnail?: string;
  released?: string;
}

export interface NextEpisodePreloadState {
  status: 'idle' | 'resolving' | 'preloading' | 'ready' | 'none' | 'error';
  forVideoId?: string;
  nextEpisode?: NextEpisodeInfo;
  stream?: RankedStream;
  bytesPreloaded?: number;
  playerHashUrl?: string;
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
  player: {
    useLibmpv: true,
    hardwareDecoding: true,
    preloadNextEpisode: true,
    autoPlayNextEpisode: false,
  },
  streamPicker: {
    enabled: true,
    preferredSubLang: 'ara',
    preferCachedDebrid: true,
    autoProbeTopStreams: true,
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
  // Native libmpv player
  getMpvStatus(): Promise<MpvRuntimeStatus>;
  mpvSeek(seconds: number): Promise<void>;
  relaunchApp(): Promise<void>;
  // Stream Recommended Picker (#4)
  getRecommendedStreams(request: StreamPickerRequest): Promise<StreamPickerResponse>;
  prewarmStream(stream: StremioStreamRaw): Promise<{ ok: boolean }>;
  // Next-Episode Preloader (#3)
  preloadNextEpisode(request: {
    imdbId: string;
    season: number;
    episode: number;
    seriesTitle?: string;
    currentBingeGroup?: string;
    currentAddonId?: string;
  }): Promise<NextEpisodePreloadState>;
  getNextEpisodeState(): Promise<NextEpisodePreloadState>;
  cancelNextEpisodePreload(): Promise<void>;
  // Subscriptions
  onExtensionsChanged(listener: (list: ExtensionListResponse) => void): () => void;
  onSettingsChanged(listener: (settings: AppSettings) => void): () => void;
  onLibraryChanged(listener: (snapshot: StremioLibrarySnapshot) => void): () => void;
  onUpdateStatusChanged(listener: (status: UpdateStatus) => void): () => void;
  onMpvPlaybackChanged(listener: (state: MpvPlaybackState) => void): () => void;
  onNextEpisodeChanged(listener: (state: NextEpisodePreloadState) => void): () => void;
}
