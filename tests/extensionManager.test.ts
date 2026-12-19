import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertSafeExtensionFilename,
  ExtensionManager,
  parseExtensionHeader,
} from '../src/main/extensionManager';
import { SettingsStore } from '../src/main/settingsStore';

describe('parseExtensionHeader', () => {
  it('extracts metadata tags from comment headers', () => {
    const content = `/*
 * @name Neon Pulse
 * @description Vibrant neon accent theme.
 * @version 2.1.0
 * @author Alice
 */
body { color: #fff; }`;

    expect(parseExtensionHeader(content, 'neon.css')).toEqual({
      name: 'Neon Pulse',
      description: 'Vibrant neon accent theme.',
      version: '2.1.0',
      author: 'Alice',
    });
  });

  it('falls back cleanly when no header comments exist', () => {
    expect(parseExtensionHeader('console.log("hi");', 'my-script.js')).toEqual({
      name: 'my-script',
      description: 'Local extension file.',
      version: '1.0.0',
      author: 'Local',
    });
  });
});

describe('assertSafeExtensionFilename', () => {
  it('accepts valid filenames and rejects path traversal or wrong extensions', () => {
    expect(assertSafeExtensionFilename('plugin', 'hello.js')).toBe('hello.js');
    expect(assertSafeExtensionFilename('theme', 'dark.css')).toBe('dark.css');

    expect(() => assertSafeExtensionFilename('plugin', '../evil.js')).toThrow();
    expect(() => assertSafeExtensionFilename('plugin', 'sub/evil.js')).toThrow();
    expect(() => assertSafeExtensionFilename('plugin', 'sub\\evil.js')).toThrow();
    expect(() => assertSafeExtensionFilename('plugin', 'wrong.css')).toThrow();
    expect(() => assertSafeExtensionFilename('theme', 'wrong.js')).toThrow();
  });
});

describe('ExtensionManager & SettingsStore', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'stremio-enhanced-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('seeds starter themes & plugin disabled by default and persists toggles', () => {
    const store = new SettingsStore(tempDir);
    const manager = new ExtensionManager(tempDir, store);

    const initial = manager.listExtensions();
    expect(initial.plugins.length).toBeGreaterThanOrEqual(1);
    expect(initial.themes.length).toBeGreaterThanOrEqual(2);
    expect(initial.plugins.every((p) => !p.enabled)).toBe(true);
    expect(initial.themes.every((t) => !t.enabled)).toBe(true);

    // Toggle starter plugin on
    const afterToggle = manager.toggleExtension('plugin', 'playback-hud.js', true);
    expect(afterToggle.plugins.find((p) => p.id === 'playback-hud.js')?.enabled).toBe(true);
    expect(manager.getEnabledPluginScripts().map((s) => s.id)).toEqual(['playback-hud.js']);

    // Reload from disk to verify persistence
    const reloadedStore = new SettingsStore(tempDir);
    expect(reloadedStore.get().enabledPlugins).toEqual(['playback-hud.js']);
  });

  it('keeps newly dropped user plugins disabled until explicitly enabled and supports scoped storage', () => {
    const store = new SettingsStore(tempDir);
    const manager = new ExtensionManager(tempDir, store);

    writeFileSync(
      join(manager.pluginsDir, 'custom-test.js'),
      '// @name Custom Test\nconsole.log("ok");',
      'utf8',
    );

    const list = manager.listExtensions();
    const custom = list.plugins.find((p) => p.id === 'custom-test.js');
    expect(custom).toBeDefined();
    expect(custom?.name).toBe('Custom Test');
    expect(custom?.enabled).toBe(false);

    // Scoped plugin storage
    manager.pluginStorageSet('custom-test.js', 'offsetSec', 2.5);
    expect(manager.pluginStorageGet('custom-test.js', 'offsetSec')).toBe(2.5);
    expect(manager.pluginStorageGet('custom-test.js', 'missing')).toBeUndefined();
  });

  it('enforces a single active theme at a time and restores original theme when disabled', () => {
    const store = new SettingsStore(tempDir);
    const manager = new ExtensionManager(tempDir, store);

    const initial = manager.listExtensions();
    expect(initial.themes.length).toBeGreaterThanOrEqual(8);

    // Enable first theme
    const afterFirst = manager.toggleExtension('theme', 'cinema-noir.css', true);
    expect(afterFirst.themes.filter((t) => t.enabled).map((t) => t.id)).toEqual([
      'cinema-noir.css',
    ]);
    expect(manager.getEnabledThemeSources().map((t) => t.id)).toEqual(['cinema-noir.css']);

    // Enabling a second theme must automatically disable the first
    const afterSecond = manager.toggleExtension('theme', 'midnight-ocean.css', true);
    expect(afterSecond.themes.filter((t) => t.enabled).map((t) => t.id)).toEqual([
      'midnight-ocean.css',
    ]);
    expect(manager.getEnabledThemeSources().map((t) => t.id)).toEqual(['midnight-ocean.css']);

    // Disabling the active theme must leave zero themes enabled
    const afterDisable = manager.toggleExtension('theme', 'midnight-ocean.css', false);
    expect(afterDisable.themes.filter((t) => t.enabled)).toEqual([]);
    expect(manager.getEnabledThemeSources()).toEqual([]);

    // Persisted settings must also be empty
    const reloaded = new SettingsStore(tempDir);
    expect(reloaded.get().enabledThemes).toEqual([]);
  });

  it('normalizes legacy multi-theme settings to at most one active theme', () => {
    writeFileSync(
      join(tempDir, 'settings.json'),
      JSON.stringify({ enabledThemes: ['cinema-noir.css', 'tokyo-dusk.css'] }),
      'utf8',
    );
    const store = new SettingsStore(tempDir);
    expect(store.get().enabledThemes).toEqual(['cinema-noir.css']);

    const manager = new ExtensionManager(tempDir, store);
    expect(manager.listExtensions().themes.filter((t) => t.enabled).map((t) => t.id)).toEqual([
      'cinema-noir.css',
    ]);
  });

  it('seeds newly added built-in themes for existing installs without resurrecting deleted legacy starters', () => {
    writeFileSync(join(tempDir, '.extensions-initialized'), '2026-01-01T00:00:00.000Z', 'utf8');
    const store = new SettingsStore(tempDir);
    const manager = new ExtensionManager(tempDir, store);

    const ids = manager.listExtensions().themes.map((t) => t.id);
    // Legacy starters are not resurrected if missing on an upgraded install
    expect(ids).not.toContain('amoled-dark.css');
    expect(ids).not.toContain('clean-player.css');
    // Newly added built-in themes ARE seeded automatically
    expect(ids).toContain('cinema-noir.css');
    expect(ids).toContain('midnight-ocean.css');
    expect(ids).toContain('crimson-theater.css');
    expect(ids).toContain('nordic-frost.css');
    expect(ids).toContain('matcha-grove.css');
    expect(ids).toContain('tokyo-dusk.css');
  });

  it('parses theme swatches and keeps all built-in themes safe for libmpv player transparency', () => {
    const store = new SettingsStore(tempDir);
    const manager = new ExtensionManager(tempDir, store);

    for (const theme of manager.listExtensions().themes) {
      expect(theme.swatches && theme.swatches.length).toBeGreaterThanOrEqual(3);
      const css = manager.readSource('theme', theme.id);
      if (css.includes('#app')) {
        expect(css).toContain(':not(:has([class*="player-container"]))');
        expect(css).toContain('html:not(.se-offline-playing)');
      }
    }
  });
});
