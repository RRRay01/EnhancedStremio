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

export interface MpvMediaTrack {
  id: number;
  type: 'audio' | 'sub';
  lang?: string;
  title?: string;
  codec?: string;
  selected?: boolean;
  external?: boolean;
}

export interface MpvPlaybackState {
  active: boolean;
  playing: boolean;
  firstFrameReady?: boolean;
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
  isLocalFile?: boolean;
  volume?: number;
  muted?: boolean;
  subDelay?: number;
  speed?: number;
  audioTracks?: MpvMediaTrack[];
  subTracks?: MpvMediaTrack[];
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
  firstFrameReady?: boolean;
  paused: boolean;
  buffering?: boolean;
  playbackRate?: number;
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
  secondaryHotkey: string;
  types: Record<SegmentType, boolean>;
  autoSkip: Record<SegmentType, boolean>;
  autoSkipDelaySec: number;
  showUndoToast: boolean;
}

export type AnimeUpscalePreset = 'off' | 'mode_a' | 'mode_aa' | 'mode_b' | 'mode_ca';

export type SubtitleStylePresetId =
  | 'default'
  | 'arabic_cinema'
  | 'arabic_pill'
  | 'netflix_yellow'
  | 'clean_minimal'
  | 'high_contrast';

export interface PlayerSettings {
  useLibmpv: boolean;
  hardwareDecoding: boolean;
  preloadNextEpisode: boolean;
  autoPlayNextEpisode: boolean;
  animeUpscalePreset: AnimeUpscalePreset;
  animeUpscaleAutoForAnime: boolean;
}

export interface StreamPickerSettings {
  enabled: boolean;
  preferredSubLang: string;
  preferCachedDebrid: boolean;
  autoProbeTopStreams: boolean;
  maxProbeLookups: number;
  stopAfterVerifiedCount: number;
  probeCachedTorBox: boolean;
}

export interface DownloadSettings {
  directory: string;
  autoDownloadSubtitles: boolean;
}

export interface HomeSettings {
  showWatchlistRow: boolean;
  showRecommendedRow: boolean;
  showMoreLikeThis: boolean;
}

export interface WatchPartySettings {
  nickname: string;
  hostOnlyControl: boolean;
  customRelayUrl: string;
}

export interface AppSettings {
  skip: SkipSettings;
  subtitles: {
    fixOverlapsAndPosition: boolean;
    assFontSizePercent: number;
    autoSyncExternalOnLoad: boolean;
    stylePreset: SubtitleStylePresetId;
    smartAutoPick: boolean;
    autoVerifyExternalBatch: boolean;
  };
  player: PlayerSettings;
  streamPicker: StreamPickerSettings;
  downloads: DownloadSettings;
  home: HomeSettings;
  watchParty: WatchPartySettings;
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
  swatches?: string[];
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
  subtitles?: Array<{
    id?: string;
    url?: string;
    lang?: string;
  }>;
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

export type SubHintTier = 'explicit' | 'likely' | 'none';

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
  isUncachedDebrid?: boolean;
  debridProvider?: string;
  seeders: number | null;
  sizeBytes: number | null;
  sizeLabel?: string;
  codec?: string;
  isHdr: boolean;
  hasPreferredSubHint: boolean;
  hasMultiSubHint: boolean;
  subHintTier: SubHintTier;
  subHintReason?: string;
  probedSubtitles?: ProbedSubtitleTrack[];
  hasVerifiedPreferredSub: boolean;
  hasVerifiedPreferredAss: boolean;
  isHealthy?: boolean;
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
  verifiedCount?: number;
  earlyStopped?: boolean;
  circuitBreakerTripped?: boolean;
  slotSafeSkippedCount?: number;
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

export interface RecommendationItem {
  id: string; // IMDb ID (tt...)
  type: 'movie' | 'series';
  name: string;
  poster?: string;
  year?: string;
  imdbRating?: string;
  genres: string[];
  reason: string;
  score: number;
  source: 'anilist' | 'cinemeta';
}

export interface RecommendationResponse {
  items: RecommendationItem[];
  sourceLabel: string;
  cached: boolean;
  fetchedAt: number;
  error?: string;
}

export interface SubtitleSyncRequest {
  subtitleText: string;
  subtitleUrl?: string;
  currentTimeSec: number;
  durationSec?: number;
  isEmbedded?: boolean;
}

export interface SubtitleCueItem {
  startSec: number;
  endSec: number;
  text: string;
}

export type SubtitleSyncMode = 'in-sync' | 'shifted' | 'fps-fixed' | 'piecewise' | 'unverified';

export type SubtitleTransform =
  | { mode: 'in-sync'; offsetSec: number }
  | { mode: 'shifted'; offsetSec: number }
  | { mode: 'fps-fixed'; scale: number; offsetSec: number; fpsLabel: string }
  | { mode: 'piecewise'; splitSec: number; offsetBefore: number; offsetAfter: number };

export interface SubtitleBatchCandidateInput {
  id: string;
  url: string;
  lang: string;
  origin?: string;
  label?: string;
  releaseTags?: string[];
}

export interface SubtitleBatchVerifyRequest {
  candidates: SubtitleBatchCandidateInput[];
  currentTimeSec: number;
  durationSec?: number;
  preferredLang: string;
  activeReleaseText?: string;
  mediaType?: 'movie' | 'series';
  videoId?: string;
}

export interface VerifiedSubtitleCandidate {
  trackId: string;
  url: string;
  origin: string;
  label?: string;
  confidence: number;
  syncMode: SubtitleSyncMode;
  offsetSec: number;
  scale?: number;
  fpsLabel?: string;
  encodingRepaired: boolean;
  cueCount: number;
  previewLine?: string;
  previewTimestampSec?: number;
  releaseTags?: string[];
  retimedVttUrl?: string;
  needsRetimedVtt: boolean;
  transform: SubtitleTransform;
}

export interface SubtitleBatchVerifyResponse {
  ok: boolean;
  method: 'embedded-reference' | 'audio-voice' | 'none';
  verified: VerifiedSubtitleCandidate[];
  duplicatesCollapsed: number;
  filteredOut: number;
  totalChecked: number;
  message?: string;
}

export interface SubtitleSyncResult {
  ok: boolean;
  offsetSec: number;
  confidence: number;
  method: 'embedded-reference' | 'audio-silence' | 'audio-voice' | 'none';
  matchedCues: number;
  message: string;
  retimedVttUrl?: string;
  syncMode?: SubtitleSyncMode;
  fpsLabel?: string;
  encodingRepaired?: boolean;
}

export interface WatchPartyMember {
  clientId: string;
  nickname: string;
  isHost: boolean;
  lastSeenAt: number;
}

export interface WatchPartyChatMessage {
  id: string;
  clientId: string;
  nickname: string;
  text: string;
  sentAt: number;
  system?: boolean;
}

export interface WatchPartyPlaybackState {
  imdbId: string;
  type: 'movie' | 'series';
  videoId?: string;
  season?: number;
  episode?: number;
  title?: string;
  timeSec: number;
  paused: boolean;
  playbackRate: number;
  sentAt: number;
  senderId: string;
  senderName: string;
  /** Safe public stream matching hints (never Debrid URLs or API keys) */
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  bingeGroup?: string;
  /** True for periodic drift-check heartbeats (should not spam toasts or micro-seek) */
  isHeartbeat?: boolean;
}

export interface WatchPartyState {
  status: 'idle' | 'connecting' | 'connected' | 'error';
  roomCode?: string;
  inviteLink?: string;
  isHost: boolean;
  hostOnlyControl: boolean;
  clientId: string;
  nickname: string;
  members: WatchPartyMember[];
  remotePlayback: WatchPartyPlaybackState | null;
  chat: WatchPartyChatMessage[];
  latencyMs?: number;
  error?: string;
}

export interface WatchPartyRemoteAction {
  kind: 'sync' | 'navigate' | 'toast';
  timeSec?: number;
  paused?: boolean;
  playbackRate?: number;
  sentAt?: number;
  imdbId?: string;
  type?: 'movie' | 'series';
  videoId?: string;
  title?: string;
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  bingeGroup?: string;
  isHeartbeat?: boolean;
  message?: string;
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
    secondaryHotkey: '',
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
    autoSyncExternalOnLoad: false,
    stylePreset: 'arabic_cinema',
    smartAutoPick: true,
    autoVerifyExternalBatch: true,
  },
  player: {
    useLibmpv: true,
    hardwareDecoding: true,
    preloadNextEpisode: true,
    autoPlayNextEpisode: false,
    animeUpscalePreset: 'mode_a',
    animeUpscaleAutoForAnime: true,
  },
  streamPicker: {
    enabled: true,
    preferredSubLang: 'ara',
    preferCachedDebrid: true,
    autoProbeTopStreams: true,
    maxProbeLookups: 10,
    stopAfterVerifiedCount: 1,
    probeCachedTorBox: true,
  },
  downloads: {
    directory: '',
    autoDownloadSubtitles: true,
  },
  home: {
    showWatchlistRow: true,
    showRecommendedRow: true,
    showMoreLikeThis: true,
  },
  watchParty: {
    nickname: 'Viewer',
    hostOnlyControl: true,
    customRelayUrl: '',
  },
  enabledPlugins: [],
  enabledThemes: [],
};

export interface AssFallbackFontResponse {
  name: string;
  bytes: Uint8Array;
}

export interface BundledFontPayload {
  family: string;
  fileName: string;
  bytes: Uint8Array;
}

export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'completed' | 'error' | 'cancelled';

export interface DownloadItem {
  id: string;
  title: string;
  imdbId?: string;
  type?: 'movie' | 'series';
  season?: number;
  episode?: number;
  poster?: string;
  sourceUrl: string;
  filePath: string;
  fileName: string;
  subtitlePaths: string[];
  status: DownloadStatus;
  bytesDownloaded: number;
  totalBytes: number;
  speedBytesPerSec: number;
  etaSeconds?: number;
  createdAt: number;
  completedAt?: number;
  error?: string;
}

export interface DownloadStartRequest {
  title: string;
  imdbId?: string;
  type?: 'movie' | 'series';
  season?: number;
  episode?: number;
  poster?: string;
  streamUrl?: string;
  infoHash?: string;
  fileIdx?: number;
  filenameHint?: string;
  subtitleUrl?: string;
  subtitleLang?: string;
}

export interface DownloadListResponse {
  directory: string;
  items: DownloadItem[];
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

export type DebugLogSource = 'perf' | 'mpv' | 'shell' | 'proxy' | 'server' | 'renderer' | 'system';
export type DebugLogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface DebugLogEntry {
  id: number;
  ts: number;
  source: DebugLogSource;
  level: DebugLogLevel;
  message: string;
  details?: string;
}

export interface LoadTimingPhase {
  name: string;
  durationMs: number;
  offsetMs?: number;
  detail?: string;
}

export interface LoadTimingTrace {
  loadId: number;
  label: string;
  mode: string;
  startedAt: number;
  status: 'loading' | 'ready' | 'failed' | 'aborted';
  prewarmHit?: boolean;
  cdnHost?: string;
  fileSizeBytes?: number;
  startOffsetSec?: number;
  routeToLoadfileMs?: number;
  fileLoadedMs?: number;
  firstFrameMs?: number;
  totalMs?: number;
  error?: string;
  phases: LoadTimingPhase[];
}

export interface PreviousSessionInfo {
  crashed: boolean;
  logFilePath: string | null;
  startedAt?: number;
  tail?: string;
}

export interface DebugDiagnosticsSnapshot {
  generatedAt: number;
  appVersion: string;
  electronVersion: string;
  platform: string;
  arch: string;
  useLibmpv: boolean;
  hardwareDecoding: boolean;
  bypassLocalProxy: boolean;
  verboseMpvLogs: boolean;
  proxyPort: number;
  logFilePath: string | null;
  logsDir?: string | null;
  crashDumpsDir?: string | null;
  previousSession?: PreviousSessionInfo | null;
  mpvStatus: MpvRuntimeStatus;
  mpvProps: Record<string, string | null>;
  serverStatus: StreamingServerStatus | null;
  loadTimings?: LoadTimingTrace[];
  entries: DebugLogEntry[];
  formattedReport?: string;
}

export interface DebugOptionsPatch {
  bypassLocalProxy?: boolean;
  verboseMpvLogs?: boolean;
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
  mpvSeek(seconds: number, options?: { exact?: boolean }): Promise<void>;
  mpvSetPaused(paused: boolean): Promise<void>;
  mpvSetSpeed(rate: number): Promise<void>;
  mpvSetSubDelay(seconds: number): Promise<void>;
  mpvSetVolume(volume: number): Promise<void>;
  mpvSetMuted(muted: boolean): Promise<void>;
  mpvSetAudioTrack(trackId: string | number): Promise<void>;
  mpvSetSubtitleTrack(trackId: string | number | 'no'): Promise<void>;
  mpvSetFullscreen(fullscreen: boolean): Promise<boolean>;
  mpvSetAnimeUpscale(preset: AnimeUpscalePreset): Promise<{ ok: boolean; preset: AnimeUpscalePreset }>;
  mpvSetSubtitleStylePreset(preset: SubtitleStylePresetId): Promise<void>;
  mpvPlayLocalFile(filePath: string, subtitlePaths?: string[]): Promise<{ ok: boolean; error?: string }>;
  mpvStopLocalFile(): Promise<void>;
  getBundledFonts(): Promise<BundledFontPayload[]>;
  relaunchApp(): Promise<void>;
  // Offline Downloads
  getDownloads(): Promise<DownloadListResponse>;
  startDownload(request: DownloadStartRequest): Promise<DownloadItem>;
  pauseDownload(id: string): Promise<DownloadItem | null>;
  resumeDownload(id: string): Promise<DownloadItem | null>;
  cancelDownload(id: string): Promise<boolean>;
  removeDownload(id: string, deleteFile?: boolean): Promise<boolean>;
  openDownloadsFolder(): Promise<void>;
  chooseDownloadDirectory(): Promise<string | null>;
  // Stream Recommended Picker (#4)
  getRecommendedStreams(request: StreamPickerRequest): Promise<StreamPickerResponse>;
  prewarmStream(
    stream: StremioStreamRaw,
    options?: { userInitiated?: boolean },
  ): Promise<{ ok: boolean }>;
  prewarmPlayerHash(
    playerHash: string,
    options?: { userInitiated?: boolean; source?: string },
  ): Promise<{ ok: boolean }>;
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
  // Recommendations ("More Like This" & "For You")
  getMoreLikeThis(request: { type: 'movie' | 'series'; imdbId: string }): Promise<RecommendationResponse>;
  getPersonalizedRecommendations(): Promise<RecommendationResponse>;
  // Auto-Sync Subtitles & Batch Verification
  autoSyncSubtitles(request: SubtitleSyncRequest): Promise<SubtitleSyncResult>;
  verifySubtitlesBatch(request: SubtitleBatchVerifyRequest): Promise<SubtitleBatchVerifyResponse>;
  getSubtitleCueList(request: { subtitleUrl?: string; subtitleText?: string }): Promise<SubtitleCueItem[]>;
  mpvLoadRetimedSub(vttUrl: string, title?: string): Promise<{ ok: boolean }>;
  mpvClearRetimedSub(): Promise<void>;
  mpvSelectEmbeddedSub(trackId: string | number): Promise<{ ok: boolean; sid?: number }>;
  // Watch Party (E2EE)
  getWatchPartyState(): Promise<WatchPartyState>;
  createWatchParty(options?: { nickname?: string; hostOnlyControl?: boolean }): Promise<WatchPartyState>;
  joinWatchParty(request: { code: string; nickname?: string }): Promise<WatchPartyState>;
  leaveWatchParty(): Promise<WatchPartyState>;
  setWatchPartyHostOnly(hostOnly: boolean): Promise<WatchPartyState>;
  sendWatchPartyChat(text: string): Promise<void>;
  publishWatchPartyPlayback(state: {
    inPlayer?: boolean;
    imdbId?: string;
    type?: 'movie' | 'series';
    videoId?: string;
    season?: number;
    episode?: number;
    title?: string;
    timeSec?: number;
    paused?: boolean;
    playbackRate?: number;
    infoHash?: string;
    fileIdx?: number;
    filename?: string;
    bingeGroup?: string;
    isHeartbeat?: boolean;
    force?: boolean;
  }): Promise<void>;
  // Playback Diagnostics & Debug Tools
  getDebugSnapshot(): Promise<DebugDiagnosticsSnapshot>;
  setDebugOptions(patch: DebugOptionsPatch): Promise<DebugDiagnosticsSnapshot>;
  clearDebugLogs(): Promise<DebugDiagnosticsSnapshot>;
  runDebugHealthCheck(): Promise<DebugDiagnosticsSnapshot>;
  openDebugLogFile(): Promise<boolean>;
  openDebugLogsFolder(): Promise<boolean>;
  openPreviousDebugLog(): Promise<boolean>;
  logRendererDiagnostic(level: DebugLogLevel, message: string, details?: string): void;
  // Subscriptions
  onExtensionsChanged(listener: (list: ExtensionListResponse) => void): () => void;
  onSettingsChanged(listener: (settings: AppSettings) => void): () => void;
  onLibraryChanged(listener: (snapshot: StremioLibrarySnapshot) => void): () => void;
  onUpdateStatusChanged(listener: (status: UpdateStatus) => void): () => void;
  onMpvPlaybackChanged(listener: (state: MpvPlaybackState) => void): () => void;
  onNextEpisodeChanged(listener: (state: NextEpisodePreloadState) => void): () => void;
  onWatchPartyChanged(listener: (state: WatchPartyState) => void): () => void;
  onWatchPartyAction(listener: (action: WatchPartyRemoteAction) => void): () => void;
  onWatchPartyInvite(listener: (code: string) => void): () => void;
  onDownloadsChanged(listener: (state: DownloadListResponse) => void): () => void;
  onStreamsUpdated(listener: (response: StreamPickerResponse) => void): () => void;
}
