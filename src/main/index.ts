import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  ipcMain,
  screen,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AnimeUpscalePreset,
  AppSettings,
  BundledFontPayload,
  DebugDiagnosticsSnapshot,
  DebugLogLevel,
  DebugOptionsPatch,
  DownloadStartRequest,
  ExtensionKind,
  SkipLookupRequest,
  StreamPickerRequest,
  StremioStreamRaw,
  SubtitleBatchVerifyRequest,
  SubtitleStylePresetId,
  SubtitleSyncRequest,
} from '../shared/types';
import { formatRoomCode, normalizeRoomCode } from '../shared/watchPartyCrypto';
import { DownloadService } from './downloadService';
import { ExtensionManager } from './extensionManager';
import { LocalStreamProxy } from './localStreamProxy';
import {
  countCustomStremioAddons,
  mergeStremioProfiles,
  type LocalStremioProfileRaw,
} from './localStremioImporter';
import { MpvController } from './mpvController';
import { NextEpisodePreloader } from './nextEpisodePreloader';
import { PlaybackDiagnostics } from './playbackDiagnostics';
import { decodeStremioPlayerHashStream, rewriteLocalHashRequestUrl } from './playerHashDecoder';
import { RecommendationService } from './recommendationService';
import { SettingsStore } from './settingsStore';
import { SkipSegmentService } from './skipSegmentService';
import { StreamPickerService } from './streamPickerService';
import { StreamUrlResolver } from './streamUrlResolver';
import { StremioDataService } from './stremioDataService';
import { StreamingServerManager } from './streamingServerManager';
import { SubtitleSyncService } from './subtitleSyncService';
import { UpdaterService } from './updaterService';
import { WatchPartyService } from './watchPartyService';

const STREMIO_WEB_URL = 'https://web.stremio.com/';
const ALLOWED_NAVIGATION_HOSTS = new Set([
  'web.stremio.com',
  'www.stremio.com',
  'stremio.com',
  'accounts.google.com',
  'www.facebook.com',
  'appleid.apple.com',
]);

interface WindowBoundsState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

function isRectVisibleOnAnyDisplay(x: number, y: number, width: number, height: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x <= -10000 || y <= -10000) {
    return false;
  }
  try {
    const displays = screen.getAllDisplays();
    if (displays.length === 0) return true;
    const minVisibleW = Math.min(100, Math.max(40, width * 0.25));
    const minVisibleH = Math.min(80, Math.max(40, height * 0.25));
    return displays.some((display) => {
      const area = display.workArea;
      const overlapW = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
      const overlapH = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
      return overlapW >= minVisibleW && overlapH >= minVisibleH;
    });
  } catch {
    return x > -10000 && y > -10000;
  }
}

function loadWindowState(userDataDir: string): WindowBoundsState {
  const filePath = join(userDataDir, 'window-state.json');
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WindowBoundsState>;
      const width = typeof parsed.width === 'number' && parsed.width >= 800 ? parsed.width : 1360;
      const height = typeof parsed.height === 'number' && parsed.height >= 600 ? parsed.height : 860;
      const hasValidCoords =
        typeof parsed.x === 'number' &&
        typeof parsed.y === 'number' &&
        isRectVisibleOnAnyDisplay(parsed.x, parsed.y, width, height);
      return {
        width,
        height,
        x: hasValidCoords ? parsed.x : undefined,
        y: hasValidCoords ? parsed.y : undefined,
        isMaximized: Boolean(parsed.isMaximized),
      };
    }
  } catch {
    // Ignore corrupt state
  }
  return { width: 1360, height: 860 };
}

function saveWindowState(userDataDir: string, win: BrowserWindow): void {
  const filePath = join(userDataDir, 'window-state.json');
  try {
    const isMaximized = win.isMaximized();
    const isMinimized = win.isMinimized();
    const bounds = isMaximized || isMinimized ? win.getNormalBounds() : win.getBounds();
    if (
      !Number.isFinite(bounds.width) ||
      !Number.isFinite(bounds.height) ||
      bounds.width < 200 ||
      bounds.height < 200 ||
      bounds.x <= -10000 ||
      bounds.y <= -10000
    ) {
      return;
    }
    const state: WindowBoundsState = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized,
    };
    writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // Ignore write failure on shutdown
  }
}

function isDevLoopbackHost(hostname: string): boolean {
  return !app.isPackaged && (hostname === '127.0.0.1' || hostname === 'localhost');
}

function isAllowedAppUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (ALLOWED_NAVIGATION_HOSTS.has(parsed.hostname)) {
      return parsed.protocol === 'https:';
    }
    if (isDevLoopbackHost(parsed.hostname)) {
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    }
    return false;
  } catch {
    return false;
  }
}

function isStremioPageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === 'web.stremio.com') {
      return parsed.protocol === 'https:';
    }
    if (isDevLoopbackHost(parsed.hostname)) {
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    }
    return false;
  } catch {
    return false;
  }
}

// Enable local minidump generation (no upload) so native crashes (libmpv, GPU, renderer, koffi)
// always leave inspectable .dmp files in app.getPath('crashDumps').
try {
  crashReporter.start({
    productName: 'Stremio Enhanced',
    submitURL: '',
    uploadToServer: false,
    compress: false,
  });
} catch {
  // Non-fatal if crashReporter is unavailable
}

// Allow video autoplay, native HEVC hardware decode, and loopback access to local Stremio streaming server
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');
app.commandLine.appendSwitch(
  'disable-features',
  'BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks',
);

function formatUnknownError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return {
      message: err.message || err.name || 'Error',
      stack: err.stack,
    };
  }
  return { message: String(err) };
}

process.on('uncaughtException', (err, origin) => {
  const { message, stack } = formatUnknownError(err);
  console.error(`[StremioEnhanced] Uncaught exception (${origin}):`, err);
  playbackDiagnostics?.recordCrash(`uncaughtException:${origin}`, message, stack ?? String(err));
});

process.on('unhandledRejection', (reason) => {
  const { message, stack } = formatUnknownError(reason);
  console.error('[StremioEnhanced] Unhandled promise rejection:', reason);
  playbackDiagnostics?.recordCrash('unhandledRejection', message, stack ?? String(reason));
});

app.on('render-process-gone', (_event, _webContents, details) => {
  if (details.reason === 'clean-exit') return;
  const msg = `Renderer process gone (reason=${details.reason}, exitCode=${details.exitCode})`;
  console.error(`[StremioEnhanced] ${msg}`);
  playbackDiagnostics?.recordCrash('render-process-gone', msg, JSON.stringify(details));
});

app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return;
  const msg = `Child process gone (type=${details.type}, reason=${details.reason}, exitCode=${details.exitCode}, name=${details.name ?? 'n/a'})`;
  console.error(`[StremioEnhanced] ${msg}`);
  playbackDiagnostics?.recordCrash('child-process-gone', msg, JSON.stringify(details));
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let shellWindow: BrowserWindow | null = null;
let mainWindow: BrowserWindow | null = null;
const insertedThemeKeys = new Map<string, string>();
let themeSyncChain: Promise<void> = Promise.resolve();
const loadedPluginIds = new Set<string>();
let stopWatchingExtensions: (() => void) | null = null;
let streamingServerManager: StreamingServerManager | null = null;
let updaterService: UpdaterService | null = null;
let mpvController: MpvController | null = null;
let localStreamProxy: LocalStreamProxy | null = null;
let streamUrlResolver: StreamUrlResolver | null = null;
let streamPickerService: StreamPickerService | null = null;
let nextEpisodePreloader: NextEpisodePreloader | null = null;
let recommendationService: RecommendationService | null = null;
let subtitleSyncService: SubtitleSyncService | null = null;
let watchPartyService: WatchPartyService | null = null;
let downloadService: DownloadService | null = null;
let playbackDiagnostics: PlaybackDiagnostics | null = null;
let pendingWatchPartyInviteCode: string | null = null;
let hasAttemptedInitialHydration = false;
let persistedCdnOrigins: string[] = [];

function loadPersistedCdnOrigins(userDataDir: string): string[] {
  const filePath = join(userDataDir, 'proxy-hints.json');
  try {
    if (!existsSync(filePath)) return [];
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { cdnOrigins?: unknown };
    if (!Array.isArray(parsed.cdnOrigins)) return [];
    const valid: string[] = [];
    for (const raw of parsed.cdnOrigins) {
      if (typeof raw !== 'string') continue;
      try {
        const u = new URL(raw);
        if ((u.protocol === 'https:' || u.protocol === 'http:') && u.origin === raw) {
          valid.push(u.origin);
        }
      } catch {
        // Skip invalid origin
      }
      if (valid.length >= 3) break;
    }
    return valid;
  } catch {
    return [];
  }
}

function recordPersistedCdnOrigin(userDataDir: string, origin: string): void {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
    const clean = u.origin;
    const next = [clean, ...persistedCdnOrigins.filter((o) => o !== clean)].slice(0, 3);
    if (
      next.length === persistedCdnOrigins.length &&
      next.every((v, idx) => v === persistedCdnOrigins[idx])
    ) {
      return;
    }
    persistedCdnOrigins = next;
    writeFileSync(
      join(userDataDir, 'proxy-hints.json'),
      JSON.stringify({ cdnOrigins: persistedCdnOrigins }, null, 2),
      'utf8',
    );
  } catch {
    // Non-fatal hint persistence failure
  }
}

function warmProxyKeepAliveSockets(stremioDataService: StremioDataService): void {
  if (!localStreamProxy) return;
  const targets: Array<{ url: string; count?: number }> = [];
  const seenOrigins = new Set<string>();

  // 1. Warm 1 keep-alive socket per top stream addon origin using public `/manifest.json` (zero API keys)
  for (const ep of stremioDataService.getStreamAddonEndpoints()) {
    try {
      const u = new URL(ep.transportUrl);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !seenOrigins.has(u.origin)) {
        seenOrigins.add(u.origin);
        targets.push({ url: `${u.origin}/manifest.json`, count: 1 });
        if (seenOrigins.size >= 2) break;
      }
    } catch {
      // Ignore malformed transportUrl
    }
  }

  // 2. Warm 2 keep-alive sockets per recently used CDN origin so Block 0 + Tail both get warm TLS 1.3 sockets
  const cdnOrigins = Array.from(
    new Set([...localStreamProxy.getKnownCdnOrigins(), ...persistedCdnOrigins]),
  ).slice(0, 2);
  for (const origin of cdnOrigins) {
    if (!seenOrigins.has(origin)) {
      seenOrigins.add(origin);
      targets.push({ url: `${origin}/`, count: 2 });
    }
  }

  if (targets.length > 0) {
    localStreamProxy.preconnectOrigins(targets);
  }
}

function extractPartyCodeFromArgv(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (typeof arg === 'string' && /^stremio-enhanced:\/\/party\//i.test(arg.trim())) {
      const norm = normalizeRoomCode(arg);
      if (norm) return formatRoomCode(norm);
    }
  }
  return null;
}

if (app.isPackaged) {
  app.setAsDefaultProtocolClient('stremio-enhanced');
}
pendingWatchPartyInviteCode = extractPartyCodeFromArgv(process.argv);
let cachedAssFallbackFont: { name: string; bytes: Uint8Array } | null | undefined;
let cachedBundledFonts: BundledFontPayload[] | null = null;

function loadBundledFonts(): BundledFontPayload[] {
  if (cachedBundledFonts !== null) return cachedBundledFonts;
  const dirs = [
    process.resourcesPath ? join(process.resourcesPath, 'fonts') : '',
    join(__dirname, '..', 'assets', 'fonts'),
    join(process.cwd(), 'assets', 'fonts'),
  ].filter(Boolean);
  const specs = [
    { family: 'SE Cairo', fileName: 'Cairo-Bold.ttf' },
    { family: 'SE Tajawal', fileName: 'Tajawal-Bold.ttf' },
  ];
  const loaded: BundledFontPayload[] = [];
  for (const spec of specs) {
    for (const dir of dirs) {
      const fullPath = join(dir, spec.fileName);
      try {
        if (existsSync(fullPath)) {
          const buf = readFileSync(fullPath);
          loaded.push({
            family: spec.family,
            fileName: spec.fileName,
            bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
          });
          break;
        }
      } catch {
        // Try next dir
      }
    }
  }
  cachedBundledFonts = loaded;
  return loaded;
}

function loadSystemAssFallbackFont(): { name: string; bytes: Uint8Array } | null {
  if (cachedAssFallbackFont !== undefined) return cachedAssFallbackFont;
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const fontsDir = join(winDir, 'Fonts');
  const candidates = ['arial.ttf', 'tahoma.ttf', 'segoeui.ttf', 'arialbd.ttf'];

  for (const name of candidates) {
    const fullPath = join(fontsDir, name);
    try {
      if (existsSync(fullPath)) {
        const buf = readFileSync(fullPath);
        cachedAssFallbackFont = {
          name,
          bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        };
        return cachedAssFallbackFont;
      }
    } catch {
      // Try next font candidate
    }
  }

  cachedAssFallbackFont = null;
  return null;
}

interface ActiveWebSessionState {
  authKey?: string;
  user?: unknown;
  addons?: unknown;
  profile?: LocalStremioProfileRaw | null;
  libraryRecent?: unknown;
}

async function readActiveWebSessionState(win: BrowserWindow): Promise<ActiveWebSessionState> {
  if (win.isDestroyed() || !isStremioPageUrl(win.webContents.getURL())) return {};
  try {
    const result = (await win.webContents.executeJavaScript(
      `(function () {
        try {
          const rawProfile = window.localStorage.getItem('profile');
          const rawLib = window.localStorage.getItem('library_recent');
          const profile = rawProfile ? JSON.parse(rawProfile) : null;
          const lib = rawLib ? JSON.parse(rawLib) : null;
          return {
            authKey: profile && profile.auth && typeof profile.auth.key === 'string' ? profile.auth.key : undefined,
            user: profile && profile.auth ? profile.auth.user : undefined,
            addons: profile ? profile.addons : undefined,
            profile: profile || null,
            libraryRecent: lib || undefined
          };
        } catch {
          return {};
        }
      })();`,
      true,
    )) as ActiveWebSessionState;
    return result ?? {};
  } catch {
    return {};
  }
}

async function writeStorageEntriesToWeb(
  win: BrowserWindow,
  entries: Record<string, string>,
  existingProfile?: LocalStremioProfileRaw | null,
): Promise<{ keysWritten: number; addonsAdded: number }> {
  if (win.isDestroyed() || !isStremioPageUrl(win.webContents.getURL())) {
    return { keysWritten: 0, addonsAdded: 0 };
  }

  const nextEntries: Record<string, string> = { ...entries };
  let addonsAdded = 0;

  // Smart-merge profile addons so guest accounts inherit all local Stremio addons cleanly
  if (nextEntries.profile) {
    try {
      const importedProfile = JSON.parse(nextEntries.profile) as LocalStremioProfileRaw;
      const merged = mergeStremioProfiles(existingProfile, importedProfile);
      nextEntries.profile = JSON.stringify(merged.profile);
      addonsAdded = merged.addedAddons;
    } catch {
      // Keep raw profile entry if parsing fails
    }
  }

  const serialized = JSON.stringify(nextEntries);
  try {
    const written = (await win.webContents.executeJavaScript(
      `(function (data) {
        let count = 0;
        for (const [key, value] of Object.entries(data)) {
          if (typeof value === 'string') {
            window.localStorage.setItem(key, value);
            count++;
          }
        }
        return count;
      })(${serialized});`,
      true,
    )) as number;
    return { keysWritten: typeof written === 'number' ? written : 0, addonsAdded };
  } catch (err) {
    console.error('[StremioEnhanced] Failed to write hydrated localStorage entries:', err);
    return { keysWritten: 0, addonsAdded: 0 };
  }
}

async function hydrateWebSessionIfEmpty(
  win: BrowserWindow,
  stremioDataService: StremioDataService,
): Promise<boolean> {
  if (hasAttemptedInitialHydration) return false;
  if (win.isDestroyed() || !isStremioPageUrl(win.webContents.getURL())) return false;

  hasAttemptedInitialHydration = true;
  const existingSession = await readActiveWebSessionState(win);
  if (existingSession.authKey) {
    return false;
  }

  const localImport = stremioDataService.refreshLocalImport();
  if (!localImport.found) {
    return false;
  }

  const existingCustomAddons = countCustomStremioAddons(existingSession.addons);
  const shouldHydrateSignedIn = Boolean(localImport.authKey);
  const shouldHydrateGuestAddons = localImport.customAddonCount > 0 && existingCustomAddons === 0;
  const shouldHydrateGuestLibrary =
    Boolean(localImport.libraryRecent) &&
    !existingSession.libraryRecent &&
    !stremioDataService.getSnapshot().hydratedFromLocal;

  if (!shouldHydrateSignedIn && !shouldHydrateGuestAddons && !shouldHydrateGuestLibrary) {
    return false;
  }

  const { keysWritten, addonsAdded } = await writeStorageEntriesToWeb(
    win,
    localImport.storageEntries,
    existingSession.profile,
  );
  if (keysWritten > 0 && (shouldHydrateSignedIn || addonsAdded > 0 || !existingSession.profile || shouldHydrateGuestLibrary)) {
    stremioDataService.markHydratedFromLocal();
    win.webContents.reload();
    return true;
  }
  return false;
}

async function syncAndBroadcastLibrary(
  win: BrowserWindow | null,
  stremioDataService: StremioDataService,
) {
  const webSession = win ? await readActiveWebSessionState(win) : {};
  const snapshot = await stremioDataService.sync({
    activeSessionAuthKey: webSession.authKey,
    activeSessionUser: webSession.user,
    activeSessionAddons: webSession.addons,
    activeSessionLibraryRecent: webSession.libraryRecent,
  });
  if (win && !win.isDestroyed()) {
    win.webContents.send('se:library:changed', snapshot);
  }
  void streamPickerService?.prewarmContinueWatching(snapshot).catch(() => {});
  return snapshot;
}

async function syncInjectedPlugins(
  win: BrowserWindow,
  extensionManager: ExtensionManager,
  reloadExisting = false,
): Promise<void> {
  if (win.isDestroyed()) return;
  const wc = win.webContents;
  if (!isStremioPageUrl(wc.getURL())) return;

  const enabledScripts = extensionManager.getEnabledPluginScripts();
  const enabledIdSet = new Set(enabledScripts.map((s) => s.id));

  // Unload plugins that were disabled or removed
  for (const id of Array.from(loadedPluginIds)) {
    if (!enabledIdSet.has(id) || reloadExisting) {
      try {
        await wc.executeJavaScript(
          `window.__sePluginHost && window.__sePluginHost.unload(${JSON.stringify(id)});`,
          true,
        );
      } catch {
        // Ignore if page navigated
      }
      loadedPluginIds.delete(id);
    }
  }

  // Load newly enabled (or reloaded) plugins via Main Process executeJavaScript (CSP-safe)
  for (const script of enabledScripts) {
    if (loadedPluginIds.has(script.id)) continue;
    const wrapped = `
      if (window.__sePluginHost) {
        window.__sePluginHost.register(${JSON.stringify(script.id)}, function (stremioEnhanced, onCleanup) {
          ${script.code}
        });
      }
    `;
    try {
      await wc.executeJavaScript(wrapped, true);
      loadedPluginIds.add(script.id);
    } catch (err) {
      console.error(`[StremioEnhanced] Failed to execute plugin ${script.id}:`, err);
    }
  }
}

async function syncInjectedThemes(
  win: BrowserWindow,
  extensionManager: ExtensionManager,
): Promise<void> {
  const run = async () => {
    if (win.isDestroyed()) return;
    const wc = win.webContents;
    if (!isStremioPageUrl(wc.getURL())) return;

    // Clean up any legacy insertCSS keys if present
    for (const [, key] of insertedThemeKeys) {
      try {
        await wc.removeInsertedCSS(key);
      } catch {
        // Ignore if page navigated
      }
    }
    insertedThemeKeys.clear();

    const themes = extensionManager.getEnabledThemeSources();
    const activeTheme = themes[0] ?? null;

    // Manage the active theme via a single deterministic <style> element so disabling a theme
    // removes every rule cleanly and immediately restores Stremio's original theme (unlike
    // webContents.removeInsertedCSS with cssOrigin: 'user', which can leave :root vars stale).
    const payload = JSON.stringify(
      activeTheme ? { id: activeTheme.id, css: activeTheme.css } : null,
    );
    const script = `(() => {
      const theme = ${payload};
      const existing = document.querySelectorAll('style#se-active-theme-style, style[data-se-theme-id]');
      for (const el of existing) el.remove();
      if (theme && typeof theme.css === 'string') {
        const style = document.createElement('style');
        style.id = 'se-active-theme-style';
        style.setAttribute('data-se-theme-id', String(theme.id || ''));
        style.textContent = theme.css;
        const container = document.head || document.documentElement;
        const offlineViewportStyle = document.getElementById('se-offline-player-viewport');
        if (offlineViewportStyle && offlineViewportStyle.parentNode === container) {
          container.insertBefore(style, offlineViewportStyle);
        } else {
          container.appendChild(style);
        }
      }
      if (document.documentElement) {
        void document.documentElement.offsetHeight;
      }
      window.dispatchEvent(new CustomEvent('se:themechange', {
        detail: { themeId: theme ? theme.id : null },
      }));
    })();`;

    try {
      await wc.executeJavaScript(script, true);
    } catch (err) {
      console.error('[StremioEnhanced] Failed to sync active theme:', err);
    }
  };
  themeSyncChain = themeSyncChain.then(run, run);
  await themeSyncChain;
}

async function injectRendererRuntime(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed()) return;
  const wc = win.webContents;
  if (!isStremioPageUrl(wc.getURL())) return;

  const bundlePath = join(__dirname, 'renderer.iife.js');
  if (!existsSync(bundlePath)) {
    console.error('[StremioEnhanced] Missing dist/renderer.iife.js bundle!');
    return;
  }

  try {
    const bundleCode = readFileSync(bundlePath, 'utf8');
    await wc.executeJavaScript(bundleCode, true);
  } catch (err) {
    console.error('[StremioEnhanced] Failed to inject renderer runtime:', err);
  }
}

function assertMainWindowSender(event: IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('Window unavailable');
  }
  if (event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized IPC sender');
  }
}

function registerIpcHandlers(
  settingsStore: SettingsStore,
  extensionManager: ExtensionManager,
  skipService: SkipSegmentService,
  stremioDataService: StremioDataService,
  serverManager: StreamingServerManager,
  updater: UpdaterService,
): void {
  ipcMain.handle('se:settings:get', (event) => {
    assertMainWindowSender(event);
    return settingsStore.get();
  });

  ipcMain.handle('se:settings:update', (event, patch: Partial<AppSettings>) => {
    assertMainWindowSender(event);
    const prev = settingsStore.get();
    const updated = settingsStore.update(patch);
    if (updated.subtitles.assFontSizePercent !== prev.subtitles.assFontSizePercent) {
      mpvController?.setAssFontSizePercent(updated.subtitles.assFontSizePercent);
    }
    if (updated.subtitles.stylePreset !== prev.subtitles.stylePreset) {
      mpvController?.setSubtitleStylePreset(updated.subtitles.stylePreset);
    }
    if (updated.streamPicker.preferredSubLang !== prev.streamPicker.preferredSubLang) {
      mpvController?.setPreferredSubLang(updated.streamPicker.preferredSubLang);
    }
    if (
      !updated.player.animeUpscaleAutoForAnime &&
      (updated.player.animeUpscalePreset !== prev.player.animeUpscalePreset ||
        updated.player.animeUpscaleAutoForAnime !== prev.player.animeUpscaleAutoForAnime)
    ) {
      mpvController?.setAnimeUpscalePreset(updated.player.animeUpscalePreset);
    }
    mainWindow?.webContents.send('se:settings:changed', updated);
    return updated;
  });

  ipcMain.handle('se:skip:getSegments', async (event, request: SkipLookupRequest) => {
    assertMainWindowSender(event);
    const t0 = Date.now();
    const res = await skipService.lookup(request);
    const ms = Date.now() - t0;
    const epTag =
      request.season !== undefined && request.episode !== undefined
        ? ` S${String(request.season).padStart(2, '0')}E${String(request.episode).padStart(2, '0')}`
        : '';
    playbackDiagnostics?.log(
      'perf',
      'info',
      `Skip segments (${request.imdbId ?? 'unknown'}${epTag}) loaded in ${ms}ms (${res.segments.length} segments)`,
    );
    return res;
  });

  ipcMain.handle('se:subtitles:getAssFallbackFont', (event) => {
    assertMainWindowSender(event);
    return loadSystemAssFallbackFont();
  });

  ipcMain.handle('se:extensions:list', (event) => {
    assertMainWindowSender(event);
    return extensionManager.listExtensions();
  });

  ipcMain.handle('se:extensions:readSource', (event, kind: ExtensionKind, id: string) => {
    assertMainWindowSender(event);
    return extensionManager.readSource(kind, id);
  });

  ipcMain.handle('se:extensions:getEnabledPluginScripts', (event) => {
    assertMainWindowSender(event);
    return extensionManager.getEnabledPluginScripts();
  });

  ipcMain.handle(
    'se:extensions:toggle',
    async (event, kind: ExtensionKind, id: string, enabled: boolean) => {
      assertMainWindowSender(event);
      const updatedList = extensionManager.toggleExtension(kind, id, Boolean(enabled));
      if (mainWindow) {
        if (kind === 'theme') {
          await syncInjectedThemes(mainWindow, extensionManager);
        } else {
          await syncInjectedPlugins(mainWindow, extensionManager, false);
        }
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('se:extensions:changed', updatedList);
        mainWindow.webContents.send('se:settings:changed', settingsStore.get());
      }
      return updatedList;
    },
  );

  ipcMain.handle('se:runtime:ready', async (event) => {
    assertMainWindowSender(event);
    if (mainWindow) {
      loadedPluginIds.clear();
      await syncInjectedPlugins(mainWindow, extensionManager, true);
      void syncAndBroadcastLibrary(mainWindow, stremioDataService).catch(() => {});
    }
  });

  ipcMain.handle('se:library:getSnapshot', (event) => {
    assertMainWindowSender(event);
    return stremioDataService.getSnapshot();
  });

  ipcMain.handle('se:library:sync', async (event) => {
    assertMainWindowSender(event);
    const t0 = Date.now();
    const snap = await syncAndBroadcastLibrary(mainWindow, stremioDataService);
    const ms = Date.now() - t0;
    playbackDiagnostics?.log(
      'perf',
      'info',
      `Library synced in ${ms}ms (watching=${snap.watching.length}, watchlist=${snap.watchlist.length})`,
    );
    return snap;
  });

  ipcMain.handle('se:library:reimportLocal', async (event) => {
    assertMainWindowSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { imported: false, keysImported: 0, message: 'Window unavailable.' };
    }
    const localImport = stremioDataService.refreshLocalImport();
    if (!localImport.found) {
      return {
        imported: false,
        keysImported: 0,
        message: 'No local Stremio Desktop installation data was found.',
      };
    }
    const existingSession = await readActiveWebSessionState(mainWindow);
    const { keysWritten, addonsAdded } = await writeStorageEntriesToWeb(
      mainWindow,
      localImport.storageEntries,
      existingSession.profile,
    );
    if (keysWritten > 0) {
      stremioDataService.markHydratedFromLocal();
      mainWindow.webContents.reload();
      return {
        imported: true,
        keysImported: keysWritten,
        message:
          addonsAdded > 0
            ? `Imported ${addonsAdded} addons and ${keysWritten} Stremio keys and reloaded.`
            : `Imported ${keysWritten} Stremio data keys and reloaded.`,
      };
    }
    return {
      imported: false,
      keysImported: 0,
      message: 'Could not write Stremio data into current page.',
    };
  });

  ipcMain.handle('se:extensions:openFolder', async (event, kind: ExtensionKind) => {
    assertMainWindowSender(event);
    const folder = kind === 'plugin' ? extensionManager.pluginsDir : extensionManager.themesDir;
    await shell.openPath(folder);
  });

  ipcMain.handle('se:server:probe', async (event) => {
    assertMainWindowSender(event);
    const status = await serverManager.getStatus();
    if (!status.online) {
      return serverManager.ensureRunning(4000);
    }
    return status;
  });

  ipcMain.handle('se:pluginStorage:get', (event, pluginId: string, key: string) => {
    assertMainWindowSender(event);
    return extensionManager.pluginStorageGet(pluginId, key);
  });

  ipcMain.handle(
    'se:pluginStorage:set',
    (event, pluginId: string, key: string, value: unknown) => {
      assertMainWindowSender(event);
      extensionManager.pluginStorageSet(pluginId, key, value);
    },
  );

  ipcMain.handle('se:updater:getStatus', (event) => {
    assertMainWindowSender(event);
    return updater.getStatus();
  });

  ipcMain.handle('se:updater:check', async (event) => {
    assertMainWindowSender(event);
    return updater.checkForUpdates();
  });

  ipcMain.handle('se:updater:downloadAndInstall', async (event) => {
    assertMainWindowSender(event);
    return updater.downloadAndInstall();
  });

  ipcMain.handle('se:updater:quitAndInstall', (event) => {
    assertMainWindowSender(event);
    updater.quitAndInstall();
  });

  // Native libmpv ShellTransport & controls
  ipcMain.on('se:mpv:isShellActive', (event) => {
    event.returnValue =
      Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) &&
      Boolean(mpvController?.isInitialized());
  });

  ipcMain.on('se:mpv:shellMessage', (event, rawMessage: string) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    if (typeof rawMessage === 'string') {
      mpvController?.handleShellMessage(rawMessage);
    }
  });

  ipcMain.handle('se:mpv:getStatus', (event) => {
    assertMainWindowSender(event);
    return (
      mpvController?.getStatus() ?? {
        available: false,
        enabled: false,
        initialized: false,
      }
    );
  });

  ipcMain.handle('se:mpv:seek', (event, seconds: number, options?: { exact?: boolean }) => {
    assertMainWindowSender(event);
    mpvController?.seekTo(seconds, options?.exact ? { exact: true } : undefined);
  });

  ipcMain.handle('se:mpv:setPaused', (event, paused: boolean) => {
    assertMainWindowSender(event);
    mpvController?.setPaused(Boolean(paused));
  });

  ipcMain.handle('se:mpv:setSpeed', (event, rate: number) => {
    assertMainWindowSender(event);
    mpvController?.setSpeed(Number(rate));
  });

  ipcMain.handle('se:mpv:setSubDelay', (event, seconds: number) => {
    assertMainWindowSender(event);
    mpvController?.setSubDelay(seconds);
  });

  ipcMain.handle('se:mpv:setVolume', (event, volume: number) => {
    assertMainWindowSender(event);
    mpvController?.setVolume(Number(volume));
  });

  ipcMain.handle('se:mpv:setMuted', (event, muted: boolean) => {
    assertMainWindowSender(event);
    mpvController?.setMuted(Boolean(muted));
  });

  ipcMain.handle('se:mpv:setAudioTrack', (event, trackId: string | number) => {
    assertMainWindowSender(event);
    mpvController?.setAudioTrack(trackId);
  });

  ipcMain.handle('se:mpv:setSubtitleTrack', (event, trackId: string | number | 'no') => {
    assertMainWindowSender(event);
    mpvController?.setSubtitleTrack(trackId);
  });

  ipcMain.handle('se:mpv:setFullscreen', (event, fullscreen: boolean) => {
    assertMainWindowSender(event);
    const targetWin =
      shellWindow && !shellWindow.isDestroyed()
        ? shellWindow
        : mainWindow && !mainWindow.isDestroyed()
          ? mainWindow
          : null;
    if (!targetWin) return false;
    const next = Boolean(fullscreen);
    targetWin.setFullScreen(next);
    return targetWin.isFullScreen();
  });

  ipcMain.handle('se:mpv:setAnimeUpscale', (event, preset: AnimeUpscalePreset) => {
    assertMainWindowSender(event);
    return mpvController?.setAnimeUpscalePreset(preset) ?? { ok: false, preset };
  });

  ipcMain.handle('se:mpv:setSubtitleStylePreset', (event, preset: SubtitleStylePresetId) => {
    assertMainWindowSender(event);
    mpvController?.setSubtitleStylePreset(preset);
  });

  ipcMain.handle(
    'se:mpv:playLocalFile',
    (event, filePath: string, subtitlePaths?: string[]) => {
      assertMainWindowSender(event);
      const allowedDir = downloadService?.getDownloadDirectory();
      const resolveAllowed = downloadService
        ? (p: string, exts: Set<string>) => downloadService!.resolveAllowedLocalPath(p, exts)
        : undefined;
      return mpvController?.playLocalFile(filePath, subtitlePaths, allowedDir, resolveAllowed) ?? {
        ok: false,
        error: 'Native libmpv is unavailable.',
      };
    },
  );

  ipcMain.handle('se:mpv:stopLocalFile', (event) => {
    assertMainWindowSender(event);
    mpvController?.stopLocalFile();
  });

  ipcMain.handle('se:subtitles:getBundledFonts', (event) => {
    assertMainWindowSender(event);
    return loadBundledFonts();
  });

  // Offline Downloads
  ipcMain.handle('se:downloads:list', (event) => {
    assertMainWindowSender(event);
    return downloadService?.getState() ?? { directory: '', items: [] };
  });

  ipcMain.handle('se:downloads:start', async (event, request: DownloadStartRequest) => {
    assertMainWindowSender(event);
    if (!downloadService) throw new Error('Download service unavailable');
    return downloadService.startDownload(request);
  });

  ipcMain.handle('se:downloads:pause', (event, id: string) => {
    assertMainWindowSender(event);
    return downloadService?.pauseDownload(id) ?? null;
  });

  ipcMain.handle('se:downloads:resume', (event, id: string) => {
    assertMainWindowSender(event);
    return downloadService?.resumeDownload(id) ?? null;
  });

  ipcMain.handle('se:downloads:cancel', (event, id: string) => {
    assertMainWindowSender(event);
    return downloadService?.cancelDownload(id) ?? false;
  });

  ipcMain.handle('se:downloads:remove', (event, id: string, deleteFile?: boolean) => {
    assertMainWindowSender(event);
    if (deleteFile && downloadService && mpvController) {
      const targetItem = downloadService.getState().items.find((i) => i.id === id);
      const pb = mpvController.getPlaybackState();
      if (targetItem && pb.active && pb.isLocalFile && pb.path) {
        const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
        if (norm(pb.path) === norm(targetItem.filePath)) {
          mpvController.stopLocalFile();
        }
      }
    }
    return downloadService?.removeDownload(id, Boolean(deleteFile)) ?? false;
  });

  ipcMain.handle('se:downloads:openFolder', async (event) => {
    assertMainWindowSender(event);
    const dir = downloadService?.getDownloadDirectory();
    if (dir) {
      mkdirSync(dir, { recursive: true });
      await shell.openPath(dir);
    }
  });

  ipcMain.handle('se:downloads:chooseDir', async (event) => {
    assertMainWindowSender(event);
    const targetWin = shellWindow && !shellWindow.isDestroyed() ? shellWindow : mainWindow;
    const dialogOpts: Electron.OpenDialogOptions = {
      title: 'Choose Offline Downloads Folder',
      defaultPath: downloadService?.getDownloadDirectory(),
      properties: ['openDirectory', 'createDirectory'],
    };
    const res = targetWin
      ? await dialog.showOpenDialog(targetWin, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || res.filePaths.length === 0) return null;
    const chosen = res.filePaths[0];
    const current = settingsStore.get();
    const updated = settingsStore.update({
      downloads: { ...current.downloads, directory: chosen },
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('se:settings:changed', updated);
      if (downloadService) {
        mainWindow.webContents.send('se:downloads:changed', downloadService.getState());
      }
    }
    return chosen;
  });

  ipcMain.handle('se:app:relaunch', (event) => {
    assertMainWindowSender(event);
    nextEpisodePreloader?.cancel();
    subtitleSyncService?.dispose();
    watchPartyService?.dispose();
    downloadService?.dispose();
    streamPickerService?.dispose();
    updaterService?.dispose();
    stopWatchingExtensions?.();
    mpvController?.dispose();
    localStreamProxy?.dispose();
    streamingServerManager?.stop();
    app.relaunch();
    app.exit(0);
  });

  // Stream Recommended Picker (#4)
  ipcMain.handle('se:streams:recommend', async (event, request: StreamPickerRequest) => {
    assertMainWindowSender(event);
    if (!streamPickerService) {
      return {
        videoId: request.videoId,
        preferredSubLang: settingsStore.get().streamPicker.preferredSubLang,
        streams: [],
        recommended: null,
        probedCount: 0,
        queriedAddons: 0,
        fetchedAt: Date.now(),
      };
    }
    const t0 = Date.now();
    const res = await streamPickerService.getRecommendedStreams(request);
    const ms = Date.now() - t0;
    playbackDiagnostics?.log(
      'perf',
      'info',
      `Stream Picker (${request.videoId}) loaded in ${ms}ms (streams=${res.streams.length}, addons=${res.queriedAddons}, probed=${res.probedCount})`,
    );
    return res;
  });

  ipcMain.handle(
    'se:streams:prewarm',
    async (event, stream: StremioStreamRaw, options?: { userInitiated?: boolean }) => {
      assertMainWindowSender(event);
      if (!streamPickerService) return { ok: false };
      const t0 = Date.now();
      const res = await streamPickerService.prewarmStream(stream, undefined, 2 * 1024 * 1024, {
        userInitiated: Boolean(options?.userInitiated),
      });
      const ms = Date.now() - t0;
      playbackDiagnostics?.log(
        'perf',
        'info',
        `Stream prewarm ${res.ok ? 'OK' : 'skipped'} in ${ms}ms (${options?.userInitiated ? 'click' : 'background'})`,
        stream.url ?? stream.infoHash ?? '',
      );
      return { ok: res.ok };
    },
  );

  ipcMain.handle(
    'se:streams:prewarmPlayerHash',
    async (
      event,
      playerHash: string,
      options?: { userInitiated?: boolean; source?: string },
    ) => {
      assertMainWindowSender(event);
      if (!streamPickerService) return { ok: false };
      const stream = decodeStremioPlayerHashStream(playerHash);
      if (!stream) return { ok: false };
      const t0 = Date.now();
      const res = await streamPickerService.prewarmStream(stream, undefined, 2 * 1024 * 1024, {
        userInitiated: Boolean(options?.userInitiated),
        prefetchBlocks: 1,
      });
      const ms = Date.now() - t0;
      const src = typeof options?.source === 'string' && options.source ? options.source : 'hover';
      playbackDiagnostics?.log(
        'perf',
        'info',
        `Player-hash prewarm ${res.ok ? 'OK' : 'skipped'} in ${ms}ms (${src}, ${Math.round(res.bytesPreloaded / 1024)} KiB)`,
        stream.url ?? stream.infoHash ?? '',
      );
      return { ok: res.ok };
    },
  );

  // Next-Episode Preloader (#3)
  ipcMain.handle(
    'se:nextEpisode:preload',
    async (
      event,
      request: {
        imdbId: string;
        season: number;
        episode: number;
        seriesTitle?: string;
        currentBingeGroup?: string;
        currentAddonId?: string;
      },
    ) => {
      assertMainWindowSender(event);
      if (!nextEpisodePreloader) return { status: 'idle' as const };
      const t0 = Date.now();
      const res = await nextEpisodePreloader.preload(request);
      const ms = Date.now() - t0;
      playbackDiagnostics?.log(
        'perf',
        'info',
        `Next episode preload (${request.imdbId} S${String(request.season).padStart(2, '0')}E${String(request.episode).padStart(2, '0')}) -> ${res.status} in ${ms}ms`,
      );
      return res;
    },
  );

  ipcMain.handle('se:nextEpisode:getState', (event) => {
    assertMainWindowSender(event);
    return nextEpisodePreloader?.getState() ?? { status: 'idle' as const };
  });

  ipcMain.handle('se:nextEpisode:cancel', (event) => {
    assertMainWindowSender(event);
    nextEpisodePreloader?.cancel();
  });

  // Recommendations ("More Like This" & "Recommended For You")
  ipcMain.handle(
    'se:recs:moreLikeThis',
    async (event, request: { type: 'movie' | 'series'; imdbId: string }) => {
      assertMainWindowSender(event);
      if (!recommendationService) {
        return { items: [], sourceLabel: 'Unavailable', cached: false, fetchedAt: Date.now() };
      }
      const t0 = Date.now();
      const res = await recommendationService.getMoreLikeThis(request);
      playbackDiagnostics?.log(
        'perf',
        'info',
        `More Like This (${request.imdbId}) loaded in ${Date.now() - t0}ms (${res.items.length} items, cached=${res.cached})`,
      );
      return res;
    },
  );

  ipcMain.handle('se:recs:forYou', async (event) => {
    assertMainWindowSender(event);
    if (!recommendationService) {
      return { items: [], sourceLabel: 'Unavailable', cached: false, fetchedAt: Date.now() };
    }
    const t0 = Date.now();
    const res = await recommendationService.getPersonalizedRecommendations(
      stremioDataService.getSnapshot(),
    );
    playbackDiagnostics?.log(
      'perf',
      'info',
      `Recommended For You loaded in ${Date.now() - t0}ms (${res.items.length} items, cached=${res.cached})`,
    );
    return res;
  });

  // Auto-Sync Subtitles & Batch Verification
  ipcMain.handle('se:subtitles:autoSync', async (event, request: SubtitleSyncRequest) => {
    assertMainWindowSender(event);
    if (!subtitleSyncService) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none' as const,
        matchedCues: 0,
        message: 'Subtitle sync service unavailable.',
      };
    }
    const t0 = Date.now();
    const res = await subtitleSyncService.autoSync(request);
    playbackDiagnostics?.log(
      'perf',
      res.ok ? 'info' : 'warn',
      `Subtitle auto-sync finished in ${Date.now() - t0}ms (ok=${res.ok}, method=${res.method}, offset=${res.offsetSec.toFixed(2)}s)`,
      res.message,
    );
    return res;
  });

  ipcMain.handle('se:subtitles:verifyBatch', async (event, request: SubtitleBatchVerifyRequest) => {
    assertMainWindowSender(event);
    if (!subtitleSyncService) {
      return {
        ok: false,
        method: 'none' as const,
        verified: [],
        duplicatesCollapsed: 0,
        filteredOut: 0,
        totalChecked: 0,
        message: 'Subtitle sync service unavailable.',
      };
    }
    const t0 = Date.now();
    const res = await subtitleSyncService.verifyBatch(request);
    playbackDiagnostics?.log(
      'perf',
      'info',
      `Subtitle batch verify finished in ${Date.now() - t0}ms (verified=${res.verified.length}/${res.totalChecked}, method=${res.method})`,
    );
    return res;
  });

  ipcMain.handle(
    'se:subtitles:getCueList',
    async (event, request: { subtitleUrl?: string; subtitleText?: string }) => {
      assertMainWindowSender(event);
      if (!subtitleSyncService) return [];
      return subtitleSyncService.getCueList(request);
    },
  );

  ipcMain.handle('se:mpv:loadRetimedSub', (event, vttUrl: string, title?: string) => {
    assertMainWindowSender(event);
    const expectedPort = subtitleSyncService?.getVttPort() ?? 0;
    return mpvController?.loadRetimedSubtitle(vttUrl, title, expectedPort) ?? { ok: false };
  });

  ipcMain.handle('se:mpv:clearRetimedSub', (event) => {
    assertMainWindowSender(event);
    mpvController?.clearRetimedSubtitle();
  });

  ipcMain.handle('se:mpv:selectEmbeddedSub', (event, trackId: string | number) => {
    assertMainWindowSender(event);
    return mpvController?.selectEmbeddedSubtitleTrack(trackId) ?? { ok: false };
  });

  // Watch Party (E2EE)
  ipcMain.handle('se:watchParty:getState', (event) => {
    assertMainWindowSender(event);
    return (
      watchPartyService?.getState() ?? {
        status: 'idle' as const,
        isHost: false,
        hostOnlyControl: true,
        clientId: '',
        nickname: settingsStore.get().watchParty.nickname,
        members: [],
        remotePlayback: null,
        chat: [],
      }
    );
  });

  ipcMain.handle(
    'se:watchParty:create',
    async (event, options?: { nickname?: string; hostOnlyControl?: boolean }) => {
      assertMainWindowSender(event);
      const wpSettings = settingsStore.get().watchParty;
      if (!watchPartyService) return null;
      return watchPartyService.createRoom({
        nickname: options?.nickname || wpSettings.nickname,
        hostOnlyControl: options?.hostOnlyControl ?? wpSettings.hostOnlyControl,
        customRelayUrl: wpSettings.customRelayUrl,
      });
    },
  );

  ipcMain.handle(
    'se:watchParty:join',
    async (event, request: { code: string; nickname?: string }) => {
      assertMainWindowSender(event);
      const wpSettings = settingsStore.get().watchParty;
      if (!watchPartyService) return null;
      return watchPartyService.joinRoom({
        code: request.code,
        nickname: request.nickname || wpSettings.nickname,
        customRelayUrl: wpSettings.customRelayUrl,
      });
    },
  );

  ipcMain.handle('se:watchParty:leave', async (event) => {
    assertMainWindowSender(event);
    return watchPartyService?.leaveRoom();
  });

  ipcMain.handle('se:watchParty:setHostOnly', async (event, hostOnly: boolean) => {
    assertMainWindowSender(event);
    return watchPartyService?.setHostOnlyControl(hostOnly);
  });

  ipcMain.handle('se:watchParty:sendChat', async (event, text: string) => {
    assertMainWindowSender(event);
    await watchPartyService?.sendChat(text);
  });

  ipcMain.handle(
    'se:watchParty:publishPlayback',
    async (
      event,
      state: {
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
      },
    ) => {
      assertMainWindowSender(event);
      await watchPartyService?.publishPlaybackState(state);
    },
  );

  // Playback Diagnostics & Debugging Tools
  const buildDebugSnapshot = async (includeServerProbe = false): Promise<DebugDiagnosticsSnapshot> => {
    const settings = settingsStore.get();
    const serverStatus = includeServerProbe
      ? await serverManager.getStatus().catch(() => null)
      : null;
    return {
      generatedAt: Date.now(),
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron ?? 'unknown',
      platform: process.platform,
      arch: process.arch,
      useLibmpv: settings.player.useLibmpv,
      hardwareDecoding: settings.player.hardwareDecoding,
      bypassLocalProxy: playbackDiagnostics?.isBypassLocalProxy() ?? false,
      verboseMpvLogs: playbackDiagnostics?.isVerboseMpvLogs() ?? false,
      proxyPort: localStreamProxy?.getPort() ?? 0,
      logFilePath: playbackDiagnostics?.getLogFilePath() ?? null,
      logsDir: playbackDiagnostics?.getLogsDir() ?? null,
      crashDumpsDir: playbackDiagnostics?.getCrashDumpsDir() ?? null,
      previousSession: playbackDiagnostics?.getPreviousSessionInfo() ?? null,
      mpvStatus: mpvController?.getStatus() ?? {
        available: false,
        enabled: settings.player.useLibmpv,
        initialized: false,
      },
      mpvProps: mpvController?.getDiagnosticProps() ?? {},
      serverStatus,
      loadTimings: playbackDiagnostics?.getLoadTimings() ?? [],
      entries: playbackDiagnostics?.getEntries() ?? [],
    };
  };

  ipcMain.handle('se:debug:getSnapshot', async (event) => {
    assertMainWindowSender(event);
    return buildDebugSnapshot(true);
  });

  ipcMain.handle('se:debug:setOptions', async (event, patch: DebugOptionsPatch) => {
    assertMainWindowSender(event);
    if (patch && typeof patch.bypassLocalProxy === 'boolean') {
      playbackDiagnostics?.setBypassLocalProxy(patch.bypassLocalProxy);
    }
    if (patch && typeof patch.verboseMpvLogs === 'boolean') {
      playbackDiagnostics?.setVerboseMpvLogs(patch.verboseMpvLogs);
      mpvController?.setVerboseLogging(patch.verboseMpvLogs);
    }
    return buildDebugSnapshot(false);
  });

  ipcMain.handle('se:debug:clear', (event) => {
    assertMainWindowSender(event);
    playbackDiagnostics?.clear();
  });

  ipcMain.handle('se:debug:runHealthCheck', async (event) => {
    assertMainWindowSender(event);
    playbackDiagnostics?.log('system', 'info', '--- Running Playback Health Check ---');

    // 1. Check libmpv status & live properties
    const mpvStatus = mpvController?.getStatus();
    const mpvProps = mpvController?.getDiagnosticProps() ?? {};
    playbackDiagnostics?.log(
      'mpv',
      mpvStatus?.initialized ? 'info' : 'error',
      `HealthCheck libmpv: available=${Boolean(mpvStatus?.available)} initialized=${Boolean(mpvStatus?.initialized)} version=${mpvStatus?.mpvVersion ?? 'n/a'}`,
      `vo=${mpvProps['vo-configured'] ?? 'n/a'} hwdec=${mpvProps['hwdec-current'] ?? 'n/a'} idle=${mpvProps['idle-active'] ?? 'n/a'} error=${mpvStatus?.error ?? 'none'}`,
    );

    // 2. Check LocalStreamProxy loopback reachability
    const proxyPort = localStreamProxy?.getPort() ?? 0;
    if (proxyPort > 0) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2000);
        try {
          const res = await fetch(`http://127.0.0.1:${proxyPort}/health`, { signal: ctrl.signal });
          const body = await res.text();
          playbackDiagnostics?.log(
            'proxy',
            res.ok ? 'info' : 'error',
            `HealthCheck LocalStreamProxy HTTP ${res.status} on 127.0.0.1:${proxyPort}`,
            body.slice(0, 180),
          );
        } finally {
          clearTimeout(t);
        }
      } catch (err) {
        playbackDiagnostics?.log(
          'proxy',
          'error',
          `HealthCheck LocalStreamProxy failed on 127.0.0.1:${proxyPort}`,
          err instanceof Error ? err.message : String(err),
        );
      }
    } else {
      playbackDiagnostics?.log('proxy', 'warn', 'HealthCheck LocalStreamProxy is offline (port=0)');
    }

    // 3. Check Stremio Streaming Server (127.0.0.1:11470)
    const serverStatus = await serverManager.getStatus().catch(() => null);
    playbackDiagnostics?.log(
      'server',
      serverStatus?.online ? 'info' : 'error',
      `HealthCheck StreamingServer: online=${Boolean(serverStatus?.online)} managed=${Boolean(serverStatus?.managedByApp)}`,
      `profile=${serverStatus?.transcodeProfile ?? 'default'} seekFix=${Boolean(serverStatus?.keyframeSeekFixActive)} error=${serverStatus?.error ?? 'none'}`,
    );

    return buildDebugSnapshot(true);
  });

  ipcMain.handle('se:debug:openLogFile', async (event) => {
    assertMainWindowSender(event);
    const logPath = playbackDiagnostics?.getLogFilePath();
    if (!logPath) return false;
    playbackDiagnostics?.flushSync();
    const err = await shell.openPath(logPath);
    return err === '';
  });

  ipcMain.handle('se:debug:openLogsFolder', async (event) => {
    assertMainWindowSender(event);
    const logsDir = playbackDiagnostics?.getLogsDir();
    if (!logsDir) return false;
    const err = await shell.openPath(logsDir);
    return err === '';
  });

  ipcMain.handle('se:debug:openPreviousLog', async (event) => {
    assertMainWindowSender(event);
    const prevPath = playbackDiagnostics?.getPreviousSessionInfo()?.logFilePath;
    if (!prevPath) return false;
    const err = await shell.openPath(prevPath);
    return err === '';
  });

  ipcMain.on(
    'se:debug:logRenderer',
    (event, level: DebugLogLevel, message: string, details?: string) => {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
      if (typeof message !== 'string' || !message.trim()) return;
      const safeLevel: DebugLogLevel =
        level === 'error' || level === 'warn' || level === 'info' || level === 'debug'
          ? level
          : 'info';
      if (message.startsWith('Navigated to player route')) {
        playbackDiagnostics?.markPlayerRouteEntered();
      } else if (message.includes('Navigated to detail route')) {
        warmProxyKeepAliveSockets(stremioDataService);
      }
      const isPerf = message.startsWith('[PERF] ');
      playbackDiagnostics?.log(
        isPerf ? 'perf' : 'renderer',
        safeLevel,
        isPerf ? message.slice(7) : message,
        typeof details === 'string' ? details : undefined,
      );
    },
  );
}

let cachedOverlayWin32Bindings: {
  getWindowLongW: (hWnd: bigint, nIndex: number) => number;
  setWindowLongW: (hWnd: bigint, nIndex: number, dwNewLong: number) => number;
  setWindowPos: (
    hWnd: bigint,
    hWndInsertAfter: bigint,
    x: number,
    y: number,
    cx: number,
    cy: number,
    uFlags: number,
  ) => boolean;
  dwmSetWindowAttribute: (
    hWnd: bigint,
    dwAttribute: number,
    pvAttribute: Uint32Array,
    cbAttribute: number,
  ) => number;
} | null | undefined;

function enforceBorderlessOverlayWin32(win: BrowserWindow, forceDwm = false): void {
  if (process.platform !== 'win32' || win.isDestroyed()) return;
  if (cachedOverlayWin32Bindings === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const koffi = require('koffi') as typeof import('koffi');
      const user32 = koffi.load('user32.dll');
      const dwmapi = koffi.load('dwmapi.dll');
      cachedOverlayWin32Bindings = {
        getWindowLongW: user32.func('int32 __stdcall GetWindowLongW(uintptr_t hWnd, int nIndex)'),
        setWindowLongW: user32.func(
          'int32 __stdcall SetWindowLongW(uintptr_t hWnd, int nIndex, int32 dwNewLong)',
        ),
        setWindowPos: user32.func(
          'bool __stdcall SetWindowPos(uintptr_t hWnd, uintptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32 uFlags)',
        ),
        dwmSetWindowAttribute: dwmapi.func(
          'int32 __stdcall DwmSetWindowAttribute(uintptr_t hWnd, uint32 dwAttribute, const uint32* pvAttribute, uint32 cbAttribute)',
        ),
      };
    } catch {
      cachedOverlayWin32Bindings = null;
      return;
    }
  }
  if (!cachedOverlayWin32Bindings) return;

  try {
    const nativeHandle = win.getNativeWindowHandle();
    const hwnd =
      nativeHandle.length >= 8
        ? nativeHandle.readBigUInt64LE(0)
        : BigInt(nativeHandle.readUInt32LE(0));

    // GWL_STYLE (-16): strip WS_CAPTION (0x00C00000), WS_SYSMENU (0x00080000),
    // WS_THICKFRAME (0x00040000), WS_MINIMIZEBOX (0x00020000), WS_MAXIMIZEBOX (0x00010000)
    // and ensure WS_POPUP (0x80000000) is set so the transparent overlay has no native frame.
    const currentStyle = cachedOverlayWin32Bindings.getWindowLongW(hwnd, -16) >>> 0;
    const needsStyleFix = (currentStyle & 0x80000000) === 0 || (currentStyle & 0x00cf0000) !== 0;

    // GWL_EXSTYLE (-20): set WS_EX_TOOLWINDOW (0x00000080) and strip WS_EX_APPWINDOW (0x00040000)
    // so screen-share pickers (Discord, OBS, WebRTC) and Alt+Tab show only the single main
    // `Stremio Enhanced` window instead of listing a duplicate UI-only overlay window.
    const currentExStyle = cachedOverlayWin32Bindings.getWindowLongW(hwnd, -20) >>> 0;
    const needsExStyleFix =
      (currentExStyle & 0x00000080) === 0 || (currentExStyle & 0x00040000) !== 0;

    if (needsStyleFix) {
      const nextStyle = ((currentStyle & ~0x00cf0000) | 0x80000000) | 0;
      cachedOverlayWin32Bindings.setWindowLongW(hwnd, -16, nextStyle);
    }
    if (needsExStyleFix) {
      const nextExStyle = ((currentExStyle & ~0x00040000) | 0x00000080) | 0;
      cachedOverlayWin32Bindings.setWindowLongW(hwnd, -20, nextExStyle);
    }
    if (needsStyleFix || needsExStyleFix) {
      // SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
      cachedOverlayWin32Bindings.setWindowPos(hwnd, 0n, 0, 0, 0, 0, 0x0037);
    }
    void forceDwm;
  } catch {
    // Transient Win32 handle/call error — keep bindings intact for subsequent calls
  }
}

async function createMainWindow(
  userDataDir: string,
  settingsStore: SettingsStore,
  extensionManager: ExtensionManager,
  stremioDataService: StremioDataService,
  waitBeforeLoad?: Promise<unknown>,
): Promise<BrowserWindow> {
  const bounds = loadWindowState(userDataDir);
  const settings = settingsStore.get();
  const iconPath = join(__dirname, 'icon.png');

  mpvController?.dispose();
  mpvController = new MpvController(
    {
      sendShellMessage: (payloadJson) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('se:mpv:shellMessage', payloadJson);
        }
      },
      onPlaybackStateChanged: (state) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('se:mpv:playbackChanged', state);
        }
      },
      onWindowVisibilityRequest: (payload) => {
        const targetWin = shellWindow && !shellWindow.isDestroyed() ? shellWindow : mainWindow;
        if (!targetWin || targetWin.isDestroyed()) return;
        if (typeof payload.fullscreen === 'boolean') {
          targetWin.setFullScreen(payload.fullscreen);
        }
      },
      onInterfaceScaleRequest: (scale) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.setZoomFactor(scale);
        }
      },
      onQuitRequest: () => {
        app.quit();
      },
      onPlaybackStarting: (rawUrl) => {
        streamPickerService?.abortBackgroundProbes(rawUrl);
      },
      onPlaybackStopped: () => {
        localStreamProxy?.abortActiveStream();
      },
      onEmbeddedTracksDiscovered: (rawUrl, tracks) => {
        streamPickerService?.recordPlayedStreamSubtitles(rawUrl, tracks);
      },
      resolveCachedUrl: (rawUrl) => streamUrlResolver?.getCachedFinalUrl(rawUrl) ?? null,
      wrapStreamUrl: (rawUrl, options) => {
        if (playbackDiagnostics?.isBypassLocalProxy()) {
          playbackDiagnostics.log(
            'proxy',
            'warn',
            'Bypassing LocalStreamProxy (Direct Mode enabled)',
            rawUrl,
          );
          return { url: rawUrl, proxied: false };
        }
        if (localStreamProxy?.canProxyUrl(rawUrl)) {
          const prewarmHit = localStreamProxy.isStreamPrewarmed(rawUrl);
          return {
            url: localStreamProxy.registerStream(rawUrl, true, {
              hasStartOffset: options?.hasStartOffset,
            }),
            proxied: true,
            prewarmHit,
          };
        }
        return { url: rawUrl, proxied: false };
      },
      onDiagnosticLog: (source, level, message, details) => {
        playbackDiagnostics?.log(source, level, message, details);
      },
      onLoadTiming: (ev) => {
        if (!playbackDiagnostics) return;
        if (ev.type === 'start') {
          playbackDiagnostics.startLoadTrace({
            loadId: ev.loadId,
            label: ev.label ?? 'Stream',
            mode: ev.mode ?? 'unknown',
            prewarmHit: ev.prewarmHit,
            startOffsetSec: ev.startOffsetSec,
          });
        } else if (ev.type === 'phase' && ev.phaseName && ev.durationMs !== undefined) {
          playbackDiagnostics.recordLoadPhase(ev.phaseName, ev.durationMs, ev.detail, ev.loadId);
        } else if (ev.type === 'file-loaded' && ev.durationMs !== undefined) {
          playbackDiagnostics.updateLoadTrace({ fileLoadedMs: ev.durationMs }, ev.loadId);
          playbackDiagnostics.recordLoadPhase('mpv-file-loaded', ev.durationMs, ev.detail, ev.loadId);
        } else if (ev.type === 'first-frame' && ev.durationMs !== undefined) {
          playbackDiagnostics.updateLoadTrace(
            { status: 'ready', firstFrameMs: ev.durationMs, totalMs: ev.durationMs },
            ev.loadId,
          );
          playbackDiagnostics.recordLoadPhase('mpv-first-frame', ev.durationMs, ev.detail, ev.loadId);
        } else if (ev.type === 'ended') {
          playbackDiagnostics.updateLoadTrace(
            {
              status: ev.status ?? 'aborted',
              totalMs: ev.durationMs,
              error: ev.error,
            },
            ev.loadId,
          );
        }
      },
    },
    settings.player.useLibmpv,
    settings.player.hardwareDecoding,
    settings.subtitles.assFontSizePercent,
  );

  let hostWin: BrowserWindow | null = null;
  let mpvReady = false;

  if (settings.player.useLibmpv && mpvController.getStatus().available) {
    hostWin = new BrowserWindow({
      title: 'Stremio Enhanced',
      icon: existsSync(iconPath) ? iconPath : undefined,
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      minWidth: 900,
      minHeight: 600,
      backgroundColor: '#000000',
      autoHideMenuBar: true,
      show: false,
    });
    const mpvAttachT0 = Date.now();
    await hostWin.loadURL('data:text/html,<body style="margin:0;background:#000"></body>');
    mpvReady = mpvController.attachToWindowHandle(hostWin.getNativeWindowHandle());
    playbackDiagnostics?.log(
      'perf',
      'info',
      `libmpv init & attach ${mpvReady ? 'OK' : 'FAILED'} in ${Date.now() - mpvAttachT0}ms`,
    );
    if (!mpvReady) {
      hostWin.destroy();
      hostWin = null;
    } else {
      if (playbackDiagnostics?.isVerboseMpvLogs()) {
        mpvController.setVerboseLogging(true);
      }
      mpvController.setSubtitleStylePreset(settings.subtitles.stylePreset);
      mpvController.setPreferredSubLang(settings.streamPicker.preferredSubLang);
      if (!settings.player.animeUpscaleAutoForAnime && settings.player.animeUpscalePreset !== 'off') {
        mpvController.setAnimeUpscalePreset(settings.player.animeUpscalePreset);
      }
    }
  }

  playbackDiagnostics?.log(
    'system',
    mpvReady ? 'info' : 'warn',
    `MainWindow mode: ${mpvReady && hostWin ? 'two-layer native libmpv' : 'single-window HTML5 fallback'}`,
    `useLibmpv=${settings.player.useLibmpv} available=${mpvController.getStatus().available} error=${mpvController.getStatus().error ?? 'none'}`,
  );

  shellWindow = hostWin;

  const win = mpvReady && hostWin
    ? new BrowserWindow({
        title: '',
        parent: hostWin,
        frame: false,
        thickFrame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        autoHideMenuBar: true,
        show: false,
        ...hostWin.getContentBounds(),
        webPreferences: {
          preload: join(__dirname, 'preload.cjs'),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          spellcheck: false,
          backgroundThrottling: false,
        },
      })
    : new BrowserWindow({
        title: 'Stremio Enhanced',
        icon: existsSync(iconPath) ? iconPath : undefined,
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
        minWidth: 900,
        minHeight: 600,
        backgroundColor: '#0c0b11',
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
          preload: join(__dirname, 'preload.cjs'),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          spellcheck: false,
          backgroundThrottling: false,
        },
      });

  // Assign mainWindow BEFORE win.loadURL() so preload's synchronous `se:mpv:isShellActive`
  // check and ShellTransport IPC messages match mainWindow.webContents immediately!
  mainWindow = win;

  if (mpvReady && hostWin) {
    // Prevent Windows DefWindowProc(WM_SETTEXT) and DWM from painting a classic grey
    // non-client caption bar on top of the frameless transparent overlay BrowserWindow.
    win.setMenu(null);
    win.on('page-title-updated', (event) => {
      event.preventDefault();
    });
    enforceBorderlessOverlayWin32(win, true);

    const syncOverlayBounds = () => {
      if (!hostWin || hostWin.isDestroyed() || win.isDestroyed()) return;
      if (hostWin.isMinimized()) return;
      mpvController?.hideHostOccluders();
      enforceBorderlessOverlayWin32(win, false);
      const content = hostWin.getContentBounds();
      if (content.width > 0 && content.height > 0) {
        win.setBounds(content, false);
      }
    };

    hostWin.on('move', syncOverlayBounds);
    hostWin.on('moved', syncOverlayBounds);
    hostWin.on('resize', syncOverlayBounds);
    hostWin.on('resized', syncOverlayBounds);
    hostWin.on('maximize', () => setTimeout(syncOverlayBounds, 16));
    hostWin.on('unmaximize', () => setTimeout(syncOverlayBounds, 16));
    hostWin.on('enter-full-screen', () => {
      setTimeout(syncOverlayBounds, 16);
      mpvController?.emitWindowVisibility(true, true);
    });
    hostWin.on('leave-full-screen', () => {
      setTimeout(syncOverlayBounds, 16);
      mpvController?.emitWindowVisibility(false, true);
    });
    win.on('enter-html-full-screen', () => {
      if (hostWin && !hostWin.isDestroyed() && !hostWin.isFullScreen()) {
        hostWin.setFullScreen(true);
      }
    });
    win.on('leave-html-full-screen', () => {
      if (hostWin && !hostWin.isDestroyed() && hostWin.isFullScreen()) {
        hostWin.setFullScreen(false);
      }
    });
    let hostClosing = false;
    win.on('closed', () => {
      if (!hostClosing && hostWin && !hostWin.isDestroyed()) {
        hostWin.close();
      }
    });
    hostWin.on('minimize', () => {
      if (!win.isDestroyed()) win.hide();
    });
    hostWin.on('restore', () => {
      if (!win.isDestroyed()) {
        syncOverlayBounds();
        win.show();
      }
    });
    hostWin.on('close', () => {
      if (hostClosing) return;
      hostClosing = true;
      saveWindowState(userDataDir, hostWin);
      mpvController?.dispose();
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });
    hostWin.on('closed', () => {
      shellWindow = null;
      mainWindow = null;
    });

    if (bounds.isMaximized) {
      hostWin.maximize();
    }

    win.once('ready-to-show', () => {
      if (!hostWin.isDestroyed()) {
        hostWin.show();
        syncOverlayBounds();
      }
      if (!win.isDestroyed()) {
        win.show();
        enforceBorderlessOverlayWin32(win, true);
        win.focus();
      }
    });
  } else {
    if (bounds.isMaximized) {
      win.maximize();
    }

    win.once('ready-to-show', () => {
      win.show();
    });

    win.on('close', () => {
      saveWindowState(userDataDir, win);
    });
    win.on('closed', () => {
      if (mainWindow === win) {
        mainWindow = null;
      }
    });
  }

  // Deduplicate Stremio local server `/opensubHash` & `/subtitleSignature` fetches by routing
  // their remote `videoUrl` through LocalStreamProxy's read-only `/h/` endpoint so they share
  // the single Debrid 302 resolve and RAM-cached Head+Tail instead of competing with libmpv.
  win.webContents.session.webRequest.onBeforeRequest(
    {
      urls: [
        'http://127.0.0.1:11470/opensubHash*',
        'http://127.0.0.1:11470/subtitleSignature*',
        'http://localhost:11470/opensubHash*',
        'http://localhost:11470/subtitleSignature*',
      ],
    },
    (details, callback) => {
      if (
        details.method === 'GET' &&
        localStreamProxy &&
        !playbackDiagnostics?.isBypassLocalProxy()
      ) {
        const redirectURL = rewriteLocalHashRequestUrl(details.url, (rawVideoUrl) =>
          localStreamProxy?.registerHashProxyUrl(rawVideoUrl) ?? null,
        );
        if (redirectURL) {
          callback({ redirectURL });
          return;
        }
      }
      callback({});
    },
  );

  // Ensure https://web.stremio.com can always reach local Stremio streaming server (127.0.0.1:11470)
  // even under Chromium 136's Private Network Access checks in fresh user profiles.
  win.webContents.session.webRequest.onHeadersReceived(
    { urls: ['http://127.0.0.1:11470/*', 'http://localhost:11470/*'] },
    (details, callback) => {
      const responseHeaders = { ...(details.responseHeaders ?? {}) };
      const hasPna = Object.keys(responseHeaders).some(
        (k) => k.toLowerCase() === 'access-control-allow-private-network',
      );
      if (!hasPna) {
        responseHeaders['Access-Control-Allow-Private-Network'] = ['true'];
      }
      callback({ responseHeaders });
    },
  );

  // Safe external link handling
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppUrl(targetUrl)) {
      event.preventDefault();
      if (targetUrl.startsWith('https://')) {
        void shell.openExternal(targetUrl).catch(() => {});
      }
    }
  });

  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedAppUrl(targetUrl)) {
      event.preventDefault();
      if (targetUrl.startsWith('https://')) {
        void shell.openExternal(targetUrl).catch(() => {});
      }
    }
  });

  win.webContents.on('unresponsive', () => {
    playbackDiagnostics?.log('system', 'warn', 'Main window renderer became unresponsive');
  });

  win.webContents.on('responsive', () => {
    playbackDiagnostics?.log('system', 'info', 'Main window renderer became responsive again');
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (errorCode === -3) return; // ERR_ABORTED (normal navigation cancellation)
    playbackDiagnostics?.log(
      'system',
      isMainFrame ? 'error' : 'warn',
      `WebContents did-fail-load (code=${errorCode}, mainFrame=${isMainFrame}): ${errorDescription}`,
      validatedURL,
    );
  });

  // DevTools shortcut (F12 or Ctrl+Shift+I) and F11 fullscreen for two-layer host
  win.webContents.on('before-input-event', (event, input) => {
    if (
      input.type === 'keyDown' &&
      (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))
    ) {
      event.preventDefault();
      win.webContents.toggleDevTools();
      return;
    }
    if (input.type === 'keyDown' && input.key === 'F11' && shellWindow && !shellWindow.isDestroyed()) {
      event.preventDefault();
      shellWindow.setFullScreen(!shellWindow.isFullScreen());
    }
  });

  let pageLoadT0 = Date.now();
  win.webContents.on('did-finish-load', async () => {
    try {
      const pageLoadMs = Date.now() - pageLoadT0;
      insertedThemeKeys.clear();
      loadedPluginIds.clear();
      const reloaded = await hydrateWebSessionIfEmpty(win, stremioDataService);
      if (reloaded || win.isDestroyed()) return;
      const injectT0 = Date.now();
      await syncInjectedThemes(win, extensionManager);
      if (win.isDestroyed()) return;
      await injectRendererRuntime(win);
      playbackDiagnostics?.log(
        'perf',
        'info',
        `Stremio Web loaded in ${pageLoadMs}ms (runtime+theme inject=${Date.now() - injectT0}ms)`,
      );
      if (pendingWatchPartyInviteCode) {
        const code = pendingWatchPartyInviteCode;
        pendingWatchPartyInviteCode = null;
        setTimeout(() => {
          if (!win.isDestroyed()) {
            win.webContents.send('se:watchParty:invite', code);
          }
        }, 1200);
      }
    } catch (err) {
      const { message, stack } = formatUnknownError(err);
      playbackDiagnostics?.log('system', 'error', `did-finish-load failed: ${message}`, stack);
    }
  });

  if (waitBeforeLoad) {
    await waitBeforeLoad;
  }

  pageLoadT0 = Date.now();
  const urlArg = process.argv.find((arg) => arg.startsWith('--url='));
  const startUrl = urlArg ? urlArg.slice('--url='.length) : STREMIO_WEB_URL;
  const targetUrl = isAllowedAppUrl(startUrl) ? startUrl : STREMIO_WEB_URL;
  try {
    await win.loadURL(targetUrl);
  } catch (err) {
    const { message } = formatUnknownError(err);
    playbackDiagnostics?.log('system', 'error', `Initial loadURL failed: ${message}`, targetUrl);
  }

  return win;
}

app.on('second-instance', (_event, commandLine) => {
  const inviteCode = extractPartyCodeFromArgv(commandLine);
  if (inviteCode) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('se:watchParty:invite', inviteCode);
    } else {
      pendingWatchPartyInviteCode = inviteCode;
    }
  }
  const focusTarget = shellWindow && !shellWindow.isDestroyed() ? shellWindow : mainWindow;
  if (focusTarget && !focusTarget.isDestroyed()) {
    if (focusTarget.isMinimized()) focusTarget.restore();
    focusTarget.focus();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.focus();
  }
});

if (gotLock) {
app.whenReady().then(async () => {
  const userDataDir = app.getPath('userData');
  playbackDiagnostics = new PlaybackDiagnostics(userDataDir);
  try {
    playbackDiagnostics.setCrashDumpsDir(app.getPath('crashDumps'));
  } catch {
    // Non-fatal
  }
  const prevSession = playbackDiagnostics.getPreviousSessionInfo();
  if (prevSession?.crashed) {
    playbackDiagnostics.log(
      'system',
      'warn',
      'Previous session ended unexpectedly (possible crash) — archived log preserved',
      prevSession.logFilePath ?? undefined,
    );
  }
  const settingsStore = new SettingsStore(userDataDir);
  const bootSettings = settingsStore.get();
  playbackDiagnostics.log(
    'system',
    'info',
    `App starting v${app.getVersion()} (Electron ${process.versions.electron ?? 'n/a'}, ${process.platform}/${process.arch})`,
    `useLibmpv=${bootSettings.player.useLibmpv} hwdec=${bootSettings.player.hardwareDecoding} crashDumps=${playbackDiagnostics.getCrashDumpsDir() ?? 'n/a'}`,
  );
  const extensionManager = new ExtensionManager(userDataDir, settingsStore);
  const skipService = new SkipSegmentService();
  const stremioDataService = new StremioDataService(userDataDir, skipService);
  streamingServerManager = new StreamingServerManager(userDataDir, (level, message, details) => {
    playbackDiagnostics?.log('server', level, message, details);
  });
  persistedCdnOrigins = loadPersistedCdnOrigins(userDataDir);
  localStreamProxy = new LocalStreamProxy({
    onDiagnosticLog: (level, message, details) => {
      playbackDiagnostics?.log('proxy', level, message, details);
    },
    onCdnOriginDiscovered: (origin) => {
      recordPersistedCdnOrigin(userDataDir, origin);
    },
    onLoadTiming: (ev) => {
      if (!playbackDiagnostics || !ev.isActive) return;
      if (ev.type === 'meta') {
        playbackDiagnostics.updateLoadTrace({
          ...(ev.prewarmHit !== undefined ? { prewarmHit: ev.prewarmHit } : {}),
          ...(ev.cdnHost ? { cdnHost: ev.cdnHost } : {}),
          ...(ev.fileSizeBytes !== undefined ? { fileSizeBytes: ev.fileSizeBytes } : {}),
        });
      } else if (ev.type === 'phase' && ev.phaseName && ev.durationMs !== undefined) {
        playbackDiagnostics.recordLoadPhase(ev.phaseName, ev.durationMs, ev.detail);
      }
    },
  });
  const proxyStartT0 = Date.now();
  try {
    await localStreamProxy.start();
    playbackDiagnostics.log(
      'perf',
      'info',
      `LocalStreamProxy started in ${Date.now() - proxyStartT0}ms (port=${localStreamProxy.getPort()})`,
    );
  } catch (err) {
    console.warn('[StremioEnhanced] LocalStreamProxy failed to start, using direct URLs:', err);
    playbackDiagnostics.log(
      'proxy',
      'error',
      'LocalStreamProxy failed to start',
      err instanceof Error ? err.message : String(err),
    );
  }
  streamUrlResolver = new StreamUrlResolver();
  streamPickerService = new StreamPickerService(
    userDataDir,
    settingsStore,
    stremioDataService,
    () => Boolean(mpvController?.isInitialized()),
    streamUrlResolver,
    localStreamProxy,
    (updatedResponse) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('se:streams:updated', updatedResponse);
      }
    },
  );
  downloadService = new DownloadService(
    userDataDir,
    app.getPath('videos'),
    settingsStore,
    (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('se:downloads:changed', state);
      }
    },
    streamUrlResolver,
    localStreamProxy,
  );
  nextEpisodePreloader = new NextEpisodePreloader(
    streamPickerService,
    skipService,
    (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('se:nextEpisode:changed', state);
      }
    },
  );
  recommendationService = new RecommendationService(userDataDir);
  const ALLOWED_LOCAL_MEDIA_EXTS = new Set(['.mkv', '.mp4', '.webm', '.avi', '.mov', '.m4v']);
  subtitleSyncService = new SubtitleSyncService(
    () => {
      return mpvController?.getActiveMediaInfo() ?? { mediaUrl: null, hasEmbeddedSubs: false };
    },
    (type) => stremioDataService.getSubtitleAddonEndpoints(type),
    () => downloadService?.getDownloadDirectory() ?? '',
    (filePath) => downloadService?.resolveAllowedLocalPath(filePath, ALLOWED_LOCAL_MEDIA_EXTS) ?? null,
  );
  watchPartyService = new WatchPartyService({
    onStateChanged: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('se:watchParty:changed', state);
      }
    },
    onRemoteAction: (action) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('se:watchParty:action', action);
      }
    },
  });
  updaterService = new UpdaterService(
    (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('se:updater:changed', status);
      }
    },
    () => {
      nextEpisodePreloader?.cancel();
      subtitleSyncService?.dispose();
      watchPartyService?.dispose();
      downloadService?.dispose();
      streamPickerService?.dispose();
      stopWatchingExtensions?.();
      mpvController?.dispose();
      localStreamProxy?.dispose();
      streamingServerManager?.stop();
      playbackDiagnostics?.markCleanShutdown();
      playbackDiagnostics?.dispose();
    },
  );

  // Start local streaming server in parallel while local import, cloud sync, TLS preconnect,
  // and libmpv window initialization run — only awaiting readiness right before web.stremio.com loads.
  const srvStartT0 = Date.now();
  const streamingServerReady = streamingServerManager.ensureRunning(7000).then((status) => {
    playbackDiagnostics?.log(
      'perf',
      'info',
      `StreamingServer ensureRunning finished in ${Date.now() - srvStartT0}ms`,
    );
    return status;
  }).catch((err) => {
    const { message } = formatUnknownError(err);
    playbackDiagnostics?.log('server', 'warn', `StreamingServer ensureRunning failed: ${message}`);
    return null;
  });

  // Start local import, TLS keep-alive preconnect, & cloud sync immediately in parallel
  const localImportT0 = Date.now();
  const imported = stremioDataService.refreshLocalImport();
  playbackDiagnostics.log(
    'perf',
    'info',
    `Local Stremio import finished in ${Date.now() - localImportT0}ms (found=${imported.found})`,
  );
  warmProxyKeepAliveSockets(stremioDataService);
  const cloudSyncT0 = Date.now();
  void stremioDataService
    .sync()
    .then((snapshot) => {
      playbackDiagnostics?.log(
        'perf',
        'info',
        `Initial cloud library sync finished in ${Date.now() - cloudSyncT0}ms (watching=${snapshot.watching.length}, watchlist=${snapshot.watchlist.length})`,
      );
      warmProxyKeepAliveSockets(stremioDataService);
      void streamPickerService?.prewarmContinueWatching(snapshot).catch(() => {});
    })
    .catch((err) => {
      const { message } = formatUnknownError(err);
      playbackDiagnostics?.log('system', 'warn', `Initial cloud library sync failed: ${message}`);
    });

  registerIpcHandlers(
    settingsStore,
    extensionManager,
    skipService,
    stremioDataService,
    streamingServerManager,
    updaterService,
  );
  mainWindow = await createMainWindow(
    userDataDir,
    settingsStore,
    extensionManager,
    stremioDataService,
    streamingServerReady,
  );
  updaterService.startBackgroundChecks();

  // Hot-reload themes & plugins and refresh extension list when local files change
  stopWatchingExtensions = extensionManager.watch(async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      await syncInjectedThemes(mainWindow, extensionManager);
      if (!mainWindow || mainWindow.isDestroyed()) return;
      await syncInjectedPlugins(mainWindow, extensionManager, true);
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.webContents.send('se:extensions:changed', extensionManager.listExtensions());
    } catch (err) {
      const { message } = formatUnknownError(err);
      playbackDiagnostics?.log('system', 'warn', `Extension hot-reload failed: ${message}`);
    }
  });

  app.on('activate', async () => {
    try {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = await createMainWindow(
          userDataDir,
          settingsStore,
          extensionManager,
          stremioDataService,
        );
      }
    } catch (err) {
      const { message, stack } = formatUnknownError(err);
      playbackDiagnostics?.recordCrash('activate', message, stack);
    }
  });
}).catch((err) => {
  const { message, stack } = formatUnknownError(err);
  console.error('[StremioEnhanced] Fatal startup error:', err);
  playbackDiagnostics?.recordCrash('startup', message, stack);
});
}

app.on('before-quit', () => {
  nextEpisodePreloader?.cancel();
  subtitleSyncService?.dispose();
  watchPartyService?.dispose();
  downloadService?.dispose();
  streamPickerService?.dispose();
  updaterService?.dispose();
  mpvController?.dispose();
  localStreamProxy?.dispose();
  streamingServerManager?.stop();
  playbackDiagnostics?.markCleanShutdown();
  playbackDiagnostics?.dispose();
});

app.on('window-all-closed', () => {
  nextEpisodePreloader?.cancel();
  subtitleSyncService?.dispose();
  watchPartyService?.dispose();
  downloadService?.dispose();
  streamPickerService?.dispose();
  updaterService?.dispose();
  stopWatchingExtensions?.();
  mpvController?.dispose();
  localStreamProxy?.dispose();
  streamingServerManager?.stop();
  playbackDiagnostics?.markCleanShutdown();
  playbackDiagnostics?.dispose();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
