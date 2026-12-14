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
});
