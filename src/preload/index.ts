import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from 'electron';
import type {
  AnimeUpscalePreset,
  AppSettings,
  DebugLogLevel,
  DebugOptionsPatch,
  DownloadListResponse,
  DownloadStartRequest,
  EnhancedBridgeAPI,
  ExtensionKind,
  ExtensionListResponse,
  MpvPlaybackState,
  NextEpisodePreloadState,
  SkipLookupRequest,
  StreamPickerRequest,
  StreamPickerResponse,
  StremioLibrarySnapshot,
  StremioStreamRaw,
  SubtitleBatchVerifyRequest,
  SubtitleStylePresetId,
  SubtitleSyncRequest,
  UpdateStatus,
  WatchPartyRemoteAction,
  WatchPartyState,
} from '../shared/types';

const bridge: EnhancedBridgeAPI = {
  getSettings: () => ipcRenderer.invoke('se:settings:get'),
  updateSettings: (patch: Partial<AppSettings>) => ipcRenderer.invoke('se:settings:update', patch),
  getSkipSegments: (request: SkipLookupRequest) =>
    ipcRenderer.invoke('se:skip:getSegments', request),
  getAssFallbackFont: () => ipcRenderer.invoke('se:subtitles:getAssFallbackFont'),
  listExtensions: () => ipcRenderer.invoke('se:extensions:list'),
  readExtensionSource: (kind: ExtensionKind, id: string) =>
    ipcRenderer.invoke('se:extensions:readSource', kind, id),
  getEnabledPluginScripts: () => ipcRenderer.invoke('se:extensions:getEnabledPluginScripts'),
  toggleExtension: (kind: ExtensionKind, id: string, enabled: boolean) =>
    ipcRenderer.invoke('se:extensions:toggle', kind, id, enabled),
  openExtensionsFolder: (kind: ExtensionKind) =>
    ipcRenderer.invoke('se:extensions:openFolder', kind),
  probeStreamingServer: () => ipcRenderer.invoke('se:server:probe'),
  pluginStorageGet: (pluginId: string, key: string) =>
    ipcRenderer.invoke('se:pluginStorage:get', pluginId, key),
  pluginStorageSet: (pluginId: string, key: string, value: unknown) =>
    ipcRenderer.invoke('se:pluginStorage:set', pluginId, key, value),
  notifyRuntimeReady: () => ipcRenderer.invoke('se:runtime:ready'),
  getLibrarySnapshot: () => ipcRenderer.invoke('se:library:getSnapshot'),
  syncLibrary: () => ipcRenderer.invoke('se:library:sync'),
  reimportLocalStremio: () => ipcRenderer.invoke('se:library:reimportLocal'),
  getUpdateStatus: () => ipcRenderer.invoke('se:updater:getStatus'),
  checkForUpdates: () => ipcRenderer.invoke('se:updater:check'),
  downloadAndInstallUpdate: () => ipcRenderer.invoke('se:updater:downloadAndInstall'),
  quitAndInstallUpdate: () => ipcRenderer.invoke('se:updater:quitAndInstall'),

  // Native libmpv player
  getMpvStatus: () => ipcRenderer.invoke('se:mpv:getStatus'),
  mpvSeek: (seconds: number, options?: { exact?: boolean }) =>
    ipcRenderer.invoke('se:mpv:seek', seconds, options),
  mpvSetPaused: (paused: boolean) => ipcRenderer.invoke('se:mpv:setPaused', paused),
  mpvSetSpeed: (rate: number) => ipcRenderer.invoke('se:mpv:setSpeed', rate),
  mpvSetSubDelay: (seconds: number) => ipcRenderer.invoke('se:mpv:setSubDelay', seconds),
  mpvSetVolume: (volume: number) => ipcRenderer.invoke('se:mpv:setVolume', volume),
  mpvSetMuted: (muted: boolean) => ipcRenderer.invoke('se:mpv:setMuted', muted),
  mpvSetAudioTrack: (trackId: string | number) =>
    ipcRenderer.invoke('se:mpv:setAudioTrack', trackId),
  mpvSetSubtitleTrack: (trackId: string | number | 'no') =>
    ipcRenderer.invoke('se:mpv:setSubtitleTrack', trackId),
  mpvSetFullscreen: (fullscreen: boolean) => ipcRenderer.invoke('se:mpv:setFullscreen', fullscreen),
  mpvSetAnimeUpscale: (preset: AnimeUpscalePreset) =>
    ipcRenderer.invoke('se:mpv:setAnimeUpscale', preset),
  mpvSetSubtitleStylePreset: (preset: SubtitleStylePresetId) =>
    ipcRenderer.invoke('se:mpv:setSubtitleStylePreset', preset),
  mpvPlayLocalFile: (filePath: string, subtitlePaths?: string[]) =>
    ipcRenderer.invoke('se:mpv:playLocalFile', filePath, subtitlePaths),
  mpvStopLocalFile: () => ipcRenderer.invoke('se:mpv:stopLocalFile'),
  getBundledFonts: () => ipcRenderer.invoke('se:subtitles:getBundledFonts'),
  relaunchApp: () => ipcRenderer.invoke('se:app:relaunch'),
  getDownloads: () => ipcRenderer.invoke('se:downloads:list'),
  startDownload: (request: DownloadStartRequest) => ipcRenderer.invoke('se:downloads:start', request),
  pauseDownload: (id: string) => ipcRenderer.invoke('se:downloads:pause', id),
  resumeDownload: (id: string) => ipcRenderer.invoke('se:downloads:resume', id),
  cancelDownload: (id: string) => ipcRenderer.invoke('se:downloads:cancel', id),
  removeDownload: (id: string, deleteFile?: boolean) =>
    ipcRenderer.invoke('se:downloads:remove', id, deleteFile),
  openDownloadsFolder: () => ipcRenderer.invoke('se:downloads:openFolder'),
  chooseDownloadDirectory: () => ipcRenderer.invoke('se:downloads:chooseDir'),

  // Stream Recommended Picker (#4)
  getRecommendedStreams: (request: StreamPickerRequest) =>
    ipcRenderer.invoke('se:streams:recommend', request),
  prewarmStream: (stream: StremioStreamRaw, options?: { userInitiated?: boolean }) =>
    ipcRenderer.invoke('se:streams:prewarm', stream, options),
  prewarmPlayerHash: (playerHash: string, options?: { userInitiated?: boolean; source?: string }) =>
    ipcRenderer.invoke('se:streams:prewarmPlayerHash', playerHash, options),

  // Next-Episode Preloader (#3)
  preloadNextEpisode: (request) => ipcRenderer.invoke('se:nextEpisode:preload', request),
  getNextEpisodeState: () => ipcRenderer.invoke('se:nextEpisode:getState'),
  cancelNextEpisodePreload: () => ipcRenderer.invoke('se:nextEpisode:cancel'),

  // Recommendations ("More Like This" & "Recommended For You")
  getMoreLikeThis: (request) => ipcRenderer.invoke('se:recs:moreLikeThis', request),
  getPersonalizedRecommendations: () => ipcRenderer.invoke('se:recs:forYou'),

  // Auto-Sync Subtitles & Batch Verification
  autoSyncSubtitles: (request: SubtitleSyncRequest) =>
    ipcRenderer.invoke('se:subtitles:autoSync', request),
  verifySubtitlesBatch: (request: SubtitleBatchVerifyRequest) =>
    ipcRenderer.invoke('se:subtitles:verifyBatch', request),
  getSubtitleCueList: (request: { subtitleUrl?: string; subtitleText?: string }) =>
    ipcRenderer.invoke('se:subtitles:getCueList', request),
  mpvLoadRetimedSub: (vttUrl: string, title?: string) =>
    ipcRenderer.invoke('se:mpv:loadRetimedSub', vttUrl, title),
  mpvClearRetimedSub: () => ipcRenderer.invoke('se:mpv:clearRetimedSub'),
  mpvSelectEmbeddedSub: (trackId: string | number) =>
    ipcRenderer.invoke('se:mpv:selectEmbeddedSub', trackId),

  // Watch Party (E2EE)
  getWatchPartyState: () => ipcRenderer.invoke('se:watchParty:getState'),
  createWatchParty: (options) => ipcRenderer.invoke('se:watchParty:create', options),
  joinWatchParty: (request) => ipcRenderer.invoke('se:watchParty:join', request),
  leaveWatchParty: () => ipcRenderer.invoke('se:watchParty:leave'),
  setWatchPartyHostOnly: (hostOnly: boolean) =>
    ipcRenderer.invoke('se:watchParty:setHostOnly', hostOnly),
  sendWatchPartyChat: (text: string) => ipcRenderer.invoke('se:watchParty:sendChat', text),
  publishWatchPartyPlayback: (state) => ipcRenderer.invoke('se:watchParty:publishPlayback', state),

  // Playback Diagnostics & Debugging Tools
  getDebugSnapshot: () => ipcRenderer.invoke('se:debug:getSnapshot'),
  setDebugOptions: (patch: DebugOptionsPatch) => ipcRenderer.invoke('se:debug:setOptions', patch),
  clearDebugLogs: () => ipcRenderer.invoke('se:debug:clear'),
  runDebugHealthCheck: () => ipcRenderer.invoke('se:debug:runHealthCheck'),
  openDebugLogFile: () => ipcRenderer.invoke('se:debug:openLogFile'),
  openDebugLogsFolder: () => ipcRenderer.invoke('se:debug:openLogsFolder'),
  openPreviousDebugLog: () => ipcRenderer.invoke('se:debug:openPreviousLog'),
  logRendererDiagnostic: (level: DebugLogLevel, message: string, details?: string) => {
    ipcRenderer.send('se:debug:logRenderer', level, message, details);
  },

  onExtensionsChanged: (listener: (list: ExtensionListResponse) => void) => {
    const handler = (_event: IpcRendererEvent, list: ExtensionListResponse) => listener(list);
    ipcRenderer.on('se:extensions:changed', handler);
    return () => ipcRenderer.removeListener('se:extensions:changed', handler);
  },

  onSettingsChanged: (listener: (settings: AppSettings) => void) => {
    const handler = (_event: IpcRendererEvent, settings: AppSettings) => listener(settings);
    ipcRenderer.on('se:settings:changed', handler);
    return () => ipcRenderer.removeListener('se:settings:changed', handler);
  },

  onLibraryChanged: (listener: (snapshot: StremioLibrarySnapshot) => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: StremioLibrarySnapshot) =>
      listener(snapshot);
    ipcRenderer.on('se:library:changed', handler);
    return () => ipcRenderer.removeListener('se:library:changed', handler);
  },

  onUpdateStatusChanged: (listener: (status: UpdateStatus) => void) => {
    const handler = (_event: IpcRendererEvent, status: UpdateStatus) => listener(status);
    ipcRenderer.on('se:updater:changed', handler);
    return () => ipcRenderer.removeListener('se:updater:changed', handler);
  },

  onMpvPlaybackChanged: (listener: (state: MpvPlaybackState) => void) => {
    const handler = (_event: IpcRendererEvent, state: MpvPlaybackState) => listener(state);
    ipcRenderer.on('se:mpv:playbackChanged', handler);
    return () => ipcRenderer.removeListener('se:mpv:playbackChanged', handler);
  },

  onNextEpisodeChanged: (listener: (state: NextEpisodePreloadState) => void) => {
    const handler = (_event: IpcRendererEvent, state: NextEpisodePreloadState) => listener(state);
    ipcRenderer.on('se:nextEpisode:changed', handler);
    return () => ipcRenderer.removeListener('se:nextEpisode:changed', handler);
  },

  onWatchPartyChanged: (listener: (state: WatchPartyState) => void) => {
    const handler = (_event: IpcRendererEvent, state: WatchPartyState) => listener(state);
    ipcRenderer.on('se:watchParty:changed', handler);
    return () => ipcRenderer.removeListener('se:watchParty:changed', handler);
  },

  onWatchPartyAction: (listener: (action: WatchPartyRemoteAction) => void) => {
    const handler = (_event: IpcRendererEvent, action: WatchPartyRemoteAction) => listener(action);
    ipcRenderer.on('se:watchParty:action', handler);
    return () => ipcRenderer.removeListener('se:watchParty:action', handler);
  },

  onWatchPartyInvite: (listener: (code: string) => void) => {
    const handler = (_event: IpcRendererEvent, code: string) => listener(code);
    ipcRenderer.on('se:watchParty:invite', handler);
    return () => ipcRenderer.removeListener('se:watchParty:invite', handler);
  },

  onDownloadsChanged: (listener: (state: DownloadListResponse) => void) => {
    const handler = (_event: IpcRendererEvent, state: DownloadListResponse) => listener(state);
    ipcRenderer.on('se:downloads:changed', handler);
    return () => ipcRenderer.removeListener('se:downloads:changed', handler);
  },

  onStreamsUpdated: (listener: (response: StreamPickerResponse) => void) => {
    const handler = (_event: IpcRendererEvent, response: StreamPickerResponse) => listener(response);
    ipcRenderer.on('se:streams:updated', handler);
    return () => ipcRenderer.removeListener('se:streams:updated', handler);
  },
};

const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';
const currentProtocol = typeof window !== 'undefined' ? window.location.protocol : '';
const isAllowedOrigin =
  (currentHost === 'web.stremio.com' && currentProtocol === 'https:') ||
  ((currentHost === '127.0.0.1' || currentHost === 'localhost') &&
    (currentProtocol === 'http:' || currentProtocol === 'https:'));
const isAllowedTopFrame =
  typeof window !== 'undefined' &&
  window.self === window.top &&
  isAllowedOrigin;

if (isAllowedTopFrame) {
  contextBridge.exposeInMainWorld('__stremioEnhancedIPC', bridge);
}

// Expose official Stremio 5 `chrome.webview` ShellTransport ONLY on Stremio Web pages
// when native libmpv mode is active in the main process.
let shellActive = false;
try {
  if (isAllowedTopFrame) {
    shellActive = Boolean(ipcRenderer.sendSync('se:mpv:isShellActive'));
  }
} catch {
  shellActive = false;
}

if (shellActive) {
  contextBridge.exposeInMainWorld('__stremioShellTransport', {
    postMessage: (rawMessage: string) => {
      if (typeof rawMessage === 'string') {
        ipcRenderer.send('se:mpv:shellMessage', rawMessage);
      }
    },
    onMessage: (listener: (rawMessage: string) => void) => {
      const handler = (_event: IpcRendererEvent, rawMessage: string) => listener(rawMessage);
      ipcRenderer.on('se:mpv:shellMessage', handler);
      return () => ipcRenderer.removeListener('se:mpv:shellMessage', handler);
    },
  });

  // Install `globalThis.chrome.webview` synchronously in the main world before Stremio Web's
  // main.js boots so Stremio Web detects Desktop Shell mode and routes playback to libmpv.
  void webFrame.executeJavaScript(
    `(function () {
      if (!window.__stremioShellTransport) return;
      const listeners = new Set();
      window.__stremioShellTransport.onMessage(function (raw) {
        const evt = { data: raw };
        for (const fn of Array.from(listeners)) {
          try { fn(evt); } catch {}
        }
      });
      const webview = {
        postMessage: function (msg) {
          window.__stremioShellTransport.postMessage(typeof msg === 'string' ? msg : JSON.stringify(msg));
        },
        addEventListener: function (type, fn) {
          if (type === 'message' && typeof fn === 'function') listeners.add(fn);
        },
        removeEventListener: function (type, fn) {
          if (type === 'message' && typeof fn === 'function') listeners.delete(fn);
        },
      };
      if (!window.chrome || typeof window.chrome !== 'object') {
        window.chrome = {};
      }
      try {
        Object.defineProperty(window.chrome, 'webview', {
          value: webview,
          configurable: true,
          enumerable: true,
          writable: false,
        });
      } catch {
        window.chrome.webview = webview;
      }
      // Match official Stremio 5 (stremio-shell-ng): expose window.qt.webChannelTransport
      // so web.stremio.com's withStreamingServer (module 11802) skips /hlsv2/probe and
      // ffmpeg HLSv2 transcoding and passes direct MKV/MP4 URLs straight to libmpv.
      if (window.self === window.top) {
        const qtShim = {
          webChannelTransport: {
            send: function (msg) {
              webview.postMessage(msg);
            },
            onmessage: function () {},
          },
        };
        try {
          Object.defineProperty(window, 'qt', {
            value: qtShim,
            configurable: true,
            enumerable: true,
            writable: true,
          });
        } catch {
          window.qt = qtShim;
        }
        webview.addEventListener('message', function (ev) {
          if (window.qt && window.qt.webChannelTransport && typeof window.qt.webChannelTransport.onmessage === 'function') {
            try { window.qt.webChannelTransport.onmessage(ev); } catch {}
          }
        });
      }
    })();`,
    true,
  );
}
