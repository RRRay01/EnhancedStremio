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

const LEGACY_STARTER_THEMES = ['amoled-dark.css', 'clean-player.css'];
const LEGACY_STARTER_PLUGINS = ['playback-hud.js'];

const STARTER_THEMES: Record<string, string> = {
  'amoled-dark.css': `/*
 * @name AMOLED Dark
 * @description Pure obsidian-black OLED canvas with crisp amethyst accents and hairline chrome.
 * @version 1.1.0
 * @author Built-in Starter
 * @swatches #000000, #0d0d12, #8b6cff
 */
:root {
  --primary-background-color: #000000 !important;
  --secondary-background-color: #0b0b10 !important;
  --primary-accent-color: #8b6cff !important;
  --secondary-accent-color: #a78bfa !important;
}

html:not(.se-offline-playing):not(:has([class*="player-container"])),
body:not(:has([class*="player-container"])),
#app:not(:has([class*="player-container"])),
[class*="main-nav-bars-container"]:not(:has([class*="player-container"])) {
  background-color: #000000 !important;
  background-image: none !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(4, 4, 7, 0.92) !important;
  backdrop-filter: blur(12px) !important;
}

[class*="search-input-container"] {
  background-color: rgba(255, 255, 255, 0.06) !important;
  border: 1px solid rgba(255, 255, 255, 0.08) !important;
}

::selection {
  background-color: rgba(139, 108, 255, 0.38) !important;
  color: #ffffff !important;
}

::-webkit-scrollbar-thumb {
  background-color: rgba(139, 108, 255, 0.28) !important;
}
`,
  'clean-player.css': `/*
 * @name Clean Player
 * @description Keeps Stremio's default palette while refining the playback control bar with a softer scrim.
 * @version 1.0.0
 * @author Built-in Starter
 * @swatches #0c0b11, #191824, #7b5bf5
 */
[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(0, 0, 0, 0) 0%, rgba(7, 7, 14, 0.86) 100%) !important;
  backdrop-filter: blur(6px) !important;
}
`,
  'cinema-noir.css': `/*
 * @name Cinema Noir
 * @description Warm 35mm screening-room charcoal with burnished champagne-gold accents and zero blue glare.
 * @version 1.0.0
 * @author Stremio Enhanced
 * @swatches #0c0b0a, #171513, #e5b85c
 */
:root {
  --primary-background-color: #0c0b0a !important;
  --secondary-background-color: #171513 !important;
  --primary-accent-color: #e5b85c !important;
  --secondary-accent-color: #d9823b !important;
  --primary-foreground-color: #f5f0e6 !important;
}

html:not(.se-offline-playing):not(:has([class*="player-container"])),
body:not(:has([class*="player-container"])),
#app:not(:has([class*="player-container"])),
[class*="main-nav-bars-container"]:not(:has([class*="player-container"])) {
  background-color: #0c0b0a !important;
  background-image: radial-gradient(ellipse 80% 50% at 50% 0%, rgba(229, 184, 92, 0.06) 0%, transparent 65%) !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(15, 13, 11, 0.9) !important;
  backdrop-filter: blur(14px) !important;
}

[class*="search-input-container"] {
  background-color: rgba(245, 240, 230, 0.06) !important;
  border: 1px solid rgba(229, 184, 92, 0.14) !important;
}

[class*="watch-button"],
[class*="primary-button"] {
  background-color: #e5b85c !important;
  color: #14110b !important;
}

[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(12, 11, 10, 0) 0%, rgba(12, 11, 10, 0.9) 100%) !important;
}

::selection {
  background-color: rgba(229, 184, 92, 0.34) !important;
  color: #fffaf0 !important;
}

::-webkit-scrollbar-thumb {
  background-color: rgba(229, 184, 92, 0.28) !important;
}
`,
  'midnight-ocean.css': `/*
 * @name Midnight Ocean
 * @description Abyssal navy-slate surfaces with bioluminescent cyan accents for calm late-night viewing.
 * @version 1.0.0
 * @author Stremio Enhanced
 * @swatches #07111b, #0f1f30, #38bdf8
 */
:root {
  --primary-background-color: #07111b !important;
  --secondary-background-color: #0f1f30 !important;
  --primary-accent-color: #38bdf8 !important;
  --secondary-accent-color: #2dd4bf !important;
  --primary-foreground-color: #eef6fc !important;
}

html:not(.se-offline-playing):not(:has([class*="player-container"])),
body:not(:has([class*="player-container"])),
#app:not(:has([class*="player-container"])),
[class*="main-nav-bars-container"]:not(:has([class*="player-container"])) {
  background-color: #07111b !important;
  background-image: radial-gradient(ellipse 85% 55% at 50% -5%, rgba(56, 189, 248, 0.08) 0%, transparent 65%) !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(7, 17, 27, 0.9) !important;
  backdrop-filter: blur(14px) !important;
}

[class*="search-input-container"] {
  background-color: rgba(186, 224, 255, 0.07) !important;
  border: 1px solid rgba(56, 189, 248, 0.16) !important;
}

[class*="watch-button"],
[class*="primary-button"] {
  background-color: #38bdf8 !important;
  color: #04131f !important;
}

[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(7, 17, 27, 0) 0%, rgba(7, 17, 27, 0.9) 100%) !important;
}

::selection {
  background-color: rgba(56, 189, 248, 0.34) !important;
  color: #f0f9ff !important;
}

::-webkit-scrollbar-thumb {
  background-color: rgba(56, 189, 248, 0.28) !important;
}
`,
  'crimson-theater.css': `/*
 * @name Crimson Theater
 * @description Plush obsidian-mahogany backdrop with bold cinema-crimson highlights and warm velvet depth.
 * @version 1.0.0
 * @author Stremio Enhanced
 * @swatches #0e0809, #1b1012, #f43f5e
 */
:root {
  --primary-background-color: #0e0809 !important;
  --secondary-background-color: #1b1012 !important;
  --primary-accent-color: #f43f5e !important;
  --secondary-accent-color: #fb7185 !important;
  --primary-foreground-color: #faf2f3 !important;
}

html:not(.se-offline-playing):not(:has([class*="player-container"])),
body:not(:has([class*="player-container"])),
#app:not(:has([class*="player-container"])),
[class*="main-nav-bars-container"]:not(:has([class*="player-container"])) {
  background-color: #0e0809 !important;
  background-image: radial-gradient(ellipse 80% 50% at 50% 0%, rgba(244, 63, 94, 0.08) 0%, transparent 65%) !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(16, 9, 10, 0.92) !important;
  backdrop-filter: blur(14px) !important;
}

[class*="search-input-container"] {
  background-color: rgba(255, 232, 236, 0.06) !important;
  border: 1px solid rgba(244, 63, 94, 0.16) !important;
}

[class*="watch-button"],
[class*="primary-button"] {
  background-color: #e11d48 !important;
  color: #ffffff !important;
}

[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(14, 8, 9, 0) 0%, rgba(14, 8, 9, 0.92) 100%) !important;
}

::selection {
  background-color: rgba(244, 63, 94, 0.35) !important;
  color: #fff1f2 !important;
}

::-webkit-scrollbar-thumb {
  background-color: rgba(244, 63, 94, 0.3) !important;
}
`,
  'nordic-frost.css': `/*
 * @name Nordic Frost
 * @description Matte polar-slate surfaces with glacier-blue and aurora-mint accents for effortless binge comfort.
 * @version 1.0.0
 * @author Stremio Enhanced
 * @swatches #181c24, #222834, #7aa2f7
 */
:root {
  --primary-background-color: #181c24 !important;
  --secondary-background-color: #222834 !important;
  --primary-accent-color: #7aa2f7 !important;
  --secondary-accent-color: #88c0d0 !important;
  --primary-foreground-color: #eceff4 !important;
}

html:not(.se-offline-playing):not(:has([class*="player-container"])),
body:not(:has([class*="player-container"])),
#app:not(:has([class*="player-container"])),
[class*="main-nav-bars-container"]:not(:has([class*="player-container"])) {
  background-color: #181c24 !important;
  background-image: radial-gradient(ellipse 85% 50% at 50% 0%, rgba(122, 162, 247, 0.07) 0%, transparent 65%) !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(24, 28, 36, 0.9) !important;
  backdrop-filter: blur(14px) !important;
}

[class*="search-input-container"] {
  background-color: rgba(236, 239, 244, 0.07) !important;
  border: 1px solid rgba(136, 192, 208, 0.16) !important;
}

[class*="watch-button"],
[class*="primary-button"] {
  background-color: #7aa2f7 !important;
  color: #0d1320 !important;
}

[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(24, 28, 36, 0) 0%, rgba(18, 22, 29, 0.9) 100%) !important;
}

::selection {
  background-color: rgba(122, 162, 247, 0.36) !important;
  color: #f8fafc !important;
}

::-webkit-scrollbar-thumb {
  background-color: rgba(136, 192, 208, 0.3) !important;
}
`,
  'matcha-grove.css': `/*
 * @name Matcha Grove
 * @description Deep botanical pine-ink canvas with luminous sage-emerald and warm honey accents.
 * @version 1.0.0
 * @author Stremio Enhanced
 * @swatches #09110e, #121f19, #34d399
 */
:root {
  --primary-background-color: #09110e !important;
  --secondary-background-color: #121f19 !important;
  --primary-accent-color: #34d399 !important;
  --secondary-accent-color: #eab308 !important;
  --primary-foreground-color: #edf7f2 !important;
}

html:not(.se-offline-playing):not(:has([class*="player-container"])),
body:not(:has([class*="player-container"])),
#app:not(:has([class*="player-container"])),
[class*="main-nav-bars-container"]:not(:has([class*="player-container"])) {
  background-color: #09110e !important;
  background-image: radial-gradient(ellipse 80% 50% at 50% 0%, rgba(52, 211, 153, 0.07) 0%, transparent 65%) !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(9, 17, 14, 0.9) !important;
  backdrop-filter: blur(14px) !important;
}

[class*="search-input-container"] {
  background-color: rgba(237, 247, 242, 0.06) !important;
  border: 1px solid rgba(52, 211, 153, 0.16) !important;
}

[class*="watch-button"],
[class*="primary-button"] {
  background-color: #34d399 !important;
  color: #041c13 !important;
}

[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(9, 17, 14, 0) 0%, rgba(9, 17, 14, 0.9) 100%) !important;
}

::selection {
  background-color: rgba(52, 211, 153, 0.34) !important;
  color: #ecfdf5 !important;
}

::-webkit-scrollbar-thumb {
  background-color: rgba(52, 211, 153, 0.28) !important;
}
`,
  'tokyo-dusk.css': `/*
 * @name Tokyo Dusk
 * @description Twilight indigo-plum backdrop with warm sakura-rose and periwinkle highlights built for anime nights.
 * @version 1.0.0
 * @author Stremio Enhanced
 * @swatches #0e0b16, #191328, #f472b6
 */
:root {
  --primary-background-color: #0e0b16 !important;
  --secondary-background-color: #191328 !important;
  --primary-accent-color: #f472b6 !important;
  --secondary-accent-color: #818cf8 !important;
  --primary-foreground-color: #f6f1fa !important;
}

html:not(.se-offline-playing):not(:has([class*="player-container"])),
body:not(:has([class*="player-container"])),
#app:not(:has([class*="player-container"])),
[class*="main-nav-bars-container"]:not(:has([class*="player-container"])) {
  background-color: #0e0b16 !important;
  background-image: radial-gradient(ellipse 85% 55% at 50% 0%, rgba(244, 114, 182, 0.08) 0%, transparent 65%) !important;
}

[class*="horizontal-nav-bar"],
[class*="vertical-nav-bar"] {
  background-color: rgba(14, 11, 22, 0.9) !important;
  backdrop-filter: blur(14px) !important;
}

[class*="search-input-container"] {
  background-color: rgba(246, 241, 250, 0.06) !important;
  border: 1px solid rgba(244, 114, 182, 0.18) !important;
}

[class*="watch-button"],
[class*="primary-button"] {
  background-color: #f472b6 !important;
  color: #1b0914 !important;
}

[class*="control-bar-container"] {
  background: linear-gradient(180deg, rgba(14, 11, 22, 0) 0%, rgba(14, 11, 22, 0.92) 100%) !important;
}

::selection {
  background-color: rgba(244, 114, 182, 0.35) !important;
  color: #fdf2f8 !important;
}

::-webkit-scrollbar-thumb {
  background-color: rgba(244, 114, 182, 0.3) !important;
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
  swatches?: string[];
}

function parseSwatchList(raw: string): string[] {
  const hexMatches = raw.match(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/g) ?? [];
  return Array.from(new Set(hexMatches.map((c) => c.toLowerCase()))).slice(0, 4);
}

function extractCssFallbackSwatches(content: string): string[] {
  const vars = [
    /--primary-background-color\s*:\s*(#[0-9a-fA-F]{3,6})/i,
    /--secondary-background-color\s*:\s*(#[0-9a-fA-F]{3,6})/i,
    /--primary-accent-color\s*:\s*(#[0-9a-fA-F]{3,6})/i,
  ];
  const found: string[] = [];
  for (const re of vars) {
    const m = content.match(re);
    if (m?.[1]) found.push(m[1].toLowerCase());
  }
  return Array.from(new Set(found));
}

export function parseExtensionHeader(content: string, fallbackId: string): ParsedExtensionHeader {
  const headLines = content.split(/\r?\n/).slice(0, 40);
  const fields: Record<string, string> = {};

  for (const line of headLines) {
    const match = line.match(/@(name|description|version|author|swatches)\s+(.+?)(?:\s*\*\/)?$/i);
    if (match) {
      const key = match[1].toLowerCase();
      const value = match[2].trim();
      if (!fields[key] && value.length > 0) {
        fields[key] = value;
      }
    }
  }

  const swatches = fields.swatches
    ? parseSwatchList(fields.swatches)
    : fallbackId.toLowerCase().endsWith('.css')
      ? extractCssFallbackSwatches(content)
      : [];

  return {
    name: fields.name || fallbackId.replace(/\.(js|css)$/i, ''),
    description: fields.description || 'Local extension file.',
    version: fields.version || '1.0.0',
    author: fields.author || 'Local',
    ...(swatches.length > 0 ? { swatches } : {}),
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

    const legacyMarkerPath = join(baseDir, '.extensions-initialized');
    const seededPath = join(baseDir, '.extensions-seeded.json');

    let seededThemes = new Set<string>();
    let seededPlugins = new Set<string>();
    let dirty = false;

    if (existsSync(seededPath)) {
      try {
        const parsed = JSON.parse(readFileSync(seededPath, 'utf8')) as {
          themes?: unknown;
          plugins?: unknown;
        };
        if (Array.isArray(parsed?.themes)) {
          seededThemes = new Set(parsed.themes.filter((v): v is string => typeof v === 'string'));
        }
        if (Array.isArray(parsed?.plugins)) {
          seededPlugins = new Set(parsed.plugins.filter((v): v is string => typeof v === 'string'));
        }
      } catch {
        dirty = true;
      }
    } else if (existsSync(legacyMarkerPath)) {
      // Existing user upgrading from an earlier release: preserve any deletions of legacy starters,
      // while still seeding all newly added built-in themes.
      seededThemes = new Set(LEGACY_STARTER_THEMES);
      seededPlugins = new Set(LEGACY_STARTER_PLUGINS);
      dirty = true;
    }

    for (const [filename, content] of Object.entries(STARTER_THEMES)) {
      if (seededThemes.has(filename)) continue;
      const target = join(this.themesDir, filename);
      if (!existsSync(target)) {
        writeFileSync(target, content, 'utf8');
      }
      seededThemes.add(filename);
      dirty = true;
    }

    for (const [filename, content] of Object.entries(STARTER_PLUGINS)) {
      if (seededPlugins.has(filename)) continue;
      const target = join(this.pluginsDir, filename);
      if (!existsSync(target)) {
        writeFileSync(target, content, 'utf8');
      }
      seededPlugins.add(filename);
      dirty = true;
    }

    if (dirty || !existsSync(seededPath)) {
      writeFileSync(
        seededPath,
        JSON.stringify(
          {
            themes: Array.from(seededThemes),
            plugins: Array.from(seededPlugins),
          },
          null,
          2,
        ),
        'utf8',
      );
    }

    if (!existsSync(legacyMarkerPath)) {
      writeFileSync(legacyMarkerPath, new Date().toISOString(), 'utf8');
    }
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
          ...(header.swatches ? { swatches: header.swatches } : {}),
        });
      } catch {
        // Ignore unreadable entries
      }
    }

    return items.sort((a, b) => a.name.localeCompare(b.name));
  }

  listExtensions(): ExtensionListResponse {
    const settings = this.settingsStore.get();
    const activeTheme = settings.enabledThemes.slice(0, 1);
    return {
      plugins: this.scanKind('plugin', new Set(settings.enabledPlugins)),
      themes: this.scanKind('theme', new Set(activeTheme)),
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
    // Enforce single active theme
    for (const id of settings.enabledThemes.slice(0, 1)) {
      try {
        const css = this.readSource('theme', id);
        return [{ id, css }];
      } catch {
        // Theme file may have been removed; skip safely
      }
    }
    return [];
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

    if (kind === 'theme') {
      // Strictly one active theme at a time; disabling clears back to Stremio's original theme
      const nextThemes = enabled ? [id] : settings.enabledThemes.filter((existing) => existing !== id);
      this.settingsStore.update({ enabledThemes: nextThemes.slice(0, 1) });
      return this.listExtensions();
    }

    const current = new Set(settings.enabledPlugins);
    if (enabled) {
      current.add(id);
    } else {
      current.delete(id);
    }

    this.settingsStore.update({ enabledPlugins: Array.from(current) });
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
