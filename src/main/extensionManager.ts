import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  watch as fsWatch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import type {
  ExtensionKind,
  ExtensionListResponse,
  ExtensionMetadata,
  PluginScriptEntry,
} from '../shared/types';
import type { SettingsStore } from './settingsStore';

const MAX_EXTENSION_BYTES = 1024 * 1024; // 1 MB safety cap

const STARTER_THEMES: Record<string, string> = {
  'amoled-dark.css': `/*
 * @name AMOLED Dark
 * @description Deep pure-black surfaces and crisp purple accents for OLED displays.
 * @version 1.0.0
 * @author Built-in Starter
 */
:root {
  --primary-background-color: #000000 !important;
  --secondary-background-color: #08080c !important;
}

body,
html,
#app {
  background-color: #000000 !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(5, 5, 8, 0.92) !important;
  backdrop-filter: blur(12px) !important;
}
`,
  'clean-player.css': `/*
 * @name Clean Player
 * @description Soft glassmorphic control bar and subtler chrome during playback.
 * @version 1.0.0
 * @author Built-in Starter
 */
[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(0, 0, 0, 0) 0%, rgba(7, 7, 14, 0.86) 100%) !important;
  backdrop-filter: blur(6px) !important;
}
`,
};

const STARTER_PLUGINS: Record<string, string> = {
  'playback-hud.js': `/**
 * @name Playback HUD (Example)
 * @description Displays a live <1s title, episode, and timestamp HUD using window.stremioEnhanced.playback.
 * @version 1.0.0
 * @author Built-in Starter
 */
(function () {
  const api = window.stremioEnhanced;
  if (!api) return;

  const host = document.createElement('div');
  host.id = 'se-example-playback-hud';
  Object.assign(host.style, {
    position: 'fixed',
    top: '14px',
    left: '14px',
    zIndex: '2147483640',
    padding: '7px 12px',
    borderRadius: '10px',
    background: 'rgba(12, 11, 20, 0.78)',
    border: '1px solid rgba(168, 139, 250, 0.35)',
    color: '#f5f3ff',
    fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
    fontSize: '12px',
    lineHeight: '1.35',
    backdropFilter: 'blur(10px)',
    pointerEvents: 'none',
    display: 'none',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
  });
  document.documentElement.appendChild(host);

  function fmt(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const t = Math.floor(sec);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = String(t % 60).padStart(2, '0');
    return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + s : m + ':' + s;
  }

  function render(state) {
    if (!state.isPlayerRoute || !state.media) {
      host.style.display = 'none';
      return;
    }
    const ep =
      state.media.season !== undefined && state.media.episode !== undefined
        ? ' S' + String(state.media.season).padStart(2, '0') + 'E' + String(state.media.episode).padStart(2, '0')
        : '';
    const title = state.media.title || state.media.rawId;
    const status = state.paused ? 'PAUSED' : 'PLAYING';
    host.textContent = title + ep + '  •  ' + fmt(state.currentTime) + ' / ' + fmt(state.duration) + '  [' + status + ']';
    host.style.display = 'block';
  }

  const unsub = api.playback.on('timeupdate', render);
  render(api.playback.getState());

  // Optional cleanup hook called if the plugin is disabled or reloaded
  if (typeof onCleanup === 'function') {
    onCleanup(function () {
      unsub();
      host.remove();
    });
  }
})();
`,
};

export interface ParsedExtensionHeader {
  name: string;
  description: string;
  version: string;
  author: string;
}

export function parseExtensionHeader(content: string, fallbackId: string): ParsedExtensionHeader {
  const headLines = content.split(/\r?\n/).slice(0, 40);
  const fields: Record<string, string> = {};

  for (const line of headLines) {
    const match = line.match(/@(name|description|version|author)\s+(.+?)(?:\s*\*\/)?$/i);
    if (match) {
      const key = match[1].toLowerCase();
      const value = match[2].trim();
      if (!fields[key] && value.length > 0) {
        fields[key] = value;
      }
    }
  }

  return {
    name: fields.name || fallbackId.replace(/\.(js|css)$/i, ''),
    description: fields.description || 'Local extension file.',
    version: fields.version || '1.0.0',
    author: fields.author || 'Local',
  };
}

export function assertSafeExtensionFilename(kind: ExtensionKind, id: string): string {
  const expectedExt = kind === 'plugin' ? '.js' : '.css';
  if (
    !id ||
    typeof id !== 'string' ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('..') ||
    id.includes(':') ||
    /[\x00-\x1f]/.test(id) ||
    basename(id) !== id ||
    !id.toLowerCase().endsWith(expectedExt)
  ) {
    throw new Error(`Invalid ${kind} filename: "${id}"`);
  }
  return id;
}

export class ExtensionManager {
  readonly pluginsDir: string;
  readonly themesDir: string;
  private readonly pluginDataDir: string;
  private readonly settingsStore: SettingsStore;

  constructor(baseDir: string, settingsStore: SettingsStore) {
    this.pluginsDir = join(baseDir, 'plugins');
    this.themesDir = join(baseDir, 'themes');
    this.pluginDataDir = join(baseDir, 'plugin-data');
    this.settingsStore = settingsStore;
    this.ensureDirectoriesAndStarters(baseDir);
  }

  private ensureDirectoriesAndStarters(baseDir: string): void {
    mkdirSync(this.pluginsDir, { recursive: true });
    mkdirSync(this.themesDir, { recursive: true });
    mkdirSync(this.pluginDataDir, { recursive: true });

    const markerPath = join(baseDir, '.extensions-initialized');
    if (existsSync(markerPath)) return;

    for (const [filename, content] of Object.entries(STARTER_THEMES)) {
      const target = join(this.themesDir, filename);
      if (!existsSync(target)) {
        writeFileSync(target, content, 'utf8');
      }
    }

    for (const [filename, content] of Object.entries(STARTER_PLUGINS)) {
      const target = join(this.pluginsDir, filename);
      if (!existsSync(target)) {
        writeFileSync(target, content, 'utf8');
      }
    }

    writeFileSync(markerPath, new Date().toISOString(), 'utf8');
  }

  private getDirectoryForKind(kind: ExtensionKind): string {
    return kind === 'plugin' ? this.pluginsDir : this.themesDir;
  }

  private resolveSafePath(kind: ExtensionKind, id: string): string {
    const safeId = assertSafeExtensionFilename(kind, id);
    const dir = resolve(this.getDirectoryForKind(kind));
    const target = resolve(dir, safeId);
    if (!target.startsWith(`${dir}${sep}`)) {
      throw new Error(`Path traversal rejected for "${id}"`);
    }
    return target;
  }

  private assertCanonicalExistingFile(kind: ExtensionKind, id: string): string {
    const target = this.resolveSafePath(kind, id);
    if (!existsSync(target)) {
      throw new Error(`Extension file does not exist: "${id}"`);
    }
    const canonicalDir = realpathSync(resolve(this.getDirectoryForKind(kind)));
    const canonicalTarget = realpathSync(target);
    const isWin = process.platform === 'win32';
    const normDir = isWin ? canonicalDir.toLowerCase() : canonicalDir;
    const normTarget = isWin ? canonicalTarget.toLowerCase() : canonicalTarget;
    const prefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`;
    if (!normTarget.startsWith(prefix)) {
      throw new Error(`Symlink traversal rejected for "${id}"`);
    }
    const stats = statSync(canonicalTarget);
    if (!stats.isFile()) {
      throw new Error(`Not a file: ${id}`);
    }
    return canonicalTarget;
  }

  private scanKind(kind: ExtensionKind, enabledIds: Set<string>): ExtensionMetadata[] {
    const dir = this.getDirectoryForKind(kind);
    const ext = kind === 'plugin' ? '.js' : '.css';
    if (!existsSync(dir)) return [];

    const items: ExtensionMetadata[] = [];
    for (const entry of readdirSync(dir)) {
      if (!entry.toLowerCase().endsWith(ext)) continue;
      const fullPath = join(dir, entry);
      try {
        const stats = statSync(fullPath);
        if (!stats.isFile() || stats.size > MAX_EXTENSION_BYTES) continue;
        const content = readFileSync(fullPath, 'utf8');
        const header = parseExtensionHeader(content, entry);
        items.push({
          id: entry,
          kind,
          name: header.name,
          description: header.description,
          version: header.version,
          author: header.author,
          enabled: enabledIds.has(entry),
          filePath: fullPath,
          sizeBytes: stats.size,
        });
      } catch {
        // Ignore unreadable entries
      }
    }

    return items.sort((a, b) => a.name.localeCompare(b.name));
  }

  listExtensions(): ExtensionListResponse {
    const settings = this.settingsStore.get();
    return {
      plugins: this.scanKind('plugin', new Set(settings.enabledPlugins)),
      themes: this.scanKind('theme', new Set(settings.enabledThemes)),
      pluginsDir: this.pluginsDir,
      themesDir: this.themesDir,
    };
  }

  readSource(kind: ExtensionKind, id: string): string {
    const target = this.assertCanonicalExistingFile(kind, id);
    const stats = statSync(target);
    if (stats.size > MAX_EXTENSION_BYTES) {
      throw new Error(`Extension exceeds 1 MB limit: ${id}`);
    }
    return readFileSync(target, 'utf8');
  }

  getEnabledThemeSources(): Array<{ id: string; css: string }> {
    const settings = this.settingsStore.get();
    const results: Array<{ id: string; css: string }> = [];
    for (const id of settings.enabledThemes) {
      try {
        const css = this.readSource('theme', id);
        results.push({ id, css });
      } catch {
        // Theme file may have been removed; skip safely
      }
    }
    return results;
  }

  getEnabledPluginScripts(): PluginScriptEntry[] {
    const enabled = this.settingsStore.get().enabledPlugins;
    const scripts: PluginScriptEntry[] = [];
    for (const id of enabled) {
      try {
        const code = this.readSource('plugin', id);
        const nameMatch = /@name\s+([^\r\n]+)/i.exec(code.slice(0, 1024));
        const name = nameMatch ? nameMatch[1].trim() : id.replace(/\.js$/i, '');
        scripts.push({ id, name, code });
      } catch {
        // Skip unreadable or removed plugin
      }
    }
    return scripts;
  }

  toggleExtension(kind: ExtensionKind, id: string, enabled: boolean): ExtensionListResponse {
    // Always validate filename safety; when enabling, also verify file exists & realpath stays confined
    if (enabled) {
      this.assertCanonicalExistingFile(kind, id);
    } else {
      this.resolveSafePath(kind, id);
    }
    const settings = this.settingsStore.get();
    const listKey = kind === 'plugin' ? 'enabledPlugins' : 'enabledThemes';
    const current = new Set(settings[listKey]);

    if (enabled) {
      current.add(id);
    } else {
      current.delete(id);
    }

    this.settingsStore.update({ [listKey]: Array.from(current) });
    return this.listExtensions();
  }

  private resolvePluginDataPath(pluginId: string): string {
    const safeId = assertSafeExtensionFilename('plugin', pluginId).replace(/\.js$/i, '');
    const dir = resolve(this.pluginDataDir);
    const target = resolve(dir, `${safeId}.json`);
    if (!target.startsWith(`${dir}${sep}`)) {
      throw new Error(`Invalid plugin storage path for "${pluginId}"`);
    }
    return target;
  }

  pluginStorageGet(pluginId: string, key: string): unknown {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      return undefined;
    }
    const filePath = this.resolvePluginDataPath(pluginId);
    if (!existsSync(filePath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const data = parsed as Record<string, unknown>;
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
    } catch {
      return undefined;
    }
  }

  pluginStorageSet(pluginId: string, key: string, value: unknown): void {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.length > 128 ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      throw new Error('Invalid storage key');
    }
    const filePath = this.resolvePluginDataPath(pluginId);
    let data: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          data = Object.assign(Object.create(null) as Record<string, unknown>, parsed);
        }
      } catch {
        data = Object.create(null) as Record<string, unknown>;
      }
    }
    data[key] = value;
    const serialized = JSON.stringify(data, null, 2);
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > 256 * 1024) {
      throw new Error('Plugin storage payload exceeds 256 KiB limit');
    }
    const tmpPath = `${filePath}.tmp`;
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, filePath);
  }

  watch(onChange: () => void): () => void {
    const watchers: FSWatcher[] = [];
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const trigger = () => {
      if (disposed) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (!disposed) onChange();
      }, 250);
    };

    for (const dir of [this.pluginsDir, this.themesDir]) {
      try {
        const watcher = fsWatch(dir, trigger);
        watcher.on('error', () => {
          // Ignore runtime folder deletion/unmount errors instead of crashing Electron
        });
        watchers.push(watcher);
      } catch {
        // Ignore watch errors on unsupported filesystems
      }
    }

    return () => {
      disposed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
      }
    };
  }
}
