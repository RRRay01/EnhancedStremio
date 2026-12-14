import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  AppSettings,
  EnhancedBridgeAPI,
  ExtensionKind,
  ExtensionListResponse,
  SkipLookupRequest,
  StremioLibrarySnapshot,
  UpdateStatus,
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
};

contextBridge.exposeInMainWorld('__stremioEnhancedIPC', bridge);
