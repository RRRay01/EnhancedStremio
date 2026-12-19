import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../src/main/settingsStore';
import {
  formatMouseButtonBinding,
  formatSkipHotkeyBadge,
  formatSkipHotkeyLabel,
  matchesSkipKeyBinding,
  matchesSkipMouseBinding,
  parseMouseButtonBinding,
  sanitizeSkipHotkey,
} from '../src/shared/skipHotkey';

describe('skipHotkey helpers', () => {
  it('formats and parses mouse button bindings', () => {
    expect(formatMouseButtonBinding(0)).toBe('Mouse0');
    expect(formatMouseButtonBinding(1)).toBe('Mouse1');
    expect(formatMouseButtonBinding(2)).toBe('Mouse2');
    expect(formatMouseButtonBinding(3)).toBe('Mouse3');
    expect(formatMouseButtonBinding(4)).toBe('Mouse4');
    expect(formatMouseButtonBinding(-1)).toBe('');

    expect(parseMouseButtonBinding('Mouse3')).toBe(3);
    expect(parseMouseButtonBinding('mouse4')).toBe(4);
    expect(parseMouseButtonBinding('Enter')).toBeNull();
  });

  it('formats human labels and compact badges for primary and secondary bindings', () => {
    expect(formatSkipHotkeyLabel('Enter')).toBe('Enter');
    expect(formatSkipHotkeyLabel(' ')).toBe('Space');
    expect(formatSkipHotkeyLabel('Mouse3')).toBe('Mouse 4 (Back)');
    expect(formatSkipHotkeyLabel('Mouse4')).toBe('Mouse 5 (Forward)');
    expect(formatSkipHotkeyLabel('')).toBe('Unbound');

    expect(formatSkipHotkeyBadge('Enter', '')).toBe('Enter');
    expect(formatSkipHotkeyBadge('Enter', 'Mouse3')).toBe('Enter / M4');
    expect(formatSkipHotkeyBadge('Mouse1', 'Mouse4')).toBe('MMB / M5');
    // Deduplicates identical primary and secondary
    expect(formatSkipHotkeyBadge('Enter', 'enter')).toBe('Enter');
  });

  it('matches keyboard and mouse events cleanly without cross-matching', () => {
    expect(matchesSkipKeyBinding('Enter', 'enter')).toBe(true);
    expect(matchesSkipKeyBinding(' ', ' ')).toBe(true);
    expect(matchesSkipKeyBinding('Mouse3', 'Mouse3')).toBe(false);

    expect(matchesSkipMouseBinding('Mouse3', 3)).toBe(true);
    expect(matchesSkipMouseBinding('Mouse3', 4)).toBe(false);
    expect(matchesSkipMouseBinding('Enter', 0)).toBe(false);
  });

  it('sanitizes hotkey values while preserving space and optional empty secondary', () => {
    expect(sanitizeSkipHotkey(' ', 'Enter', false)).toBe(' ');
    expect(sanitizeSkipHotkey('mouse4', 'Enter', false)).toBe('Mouse4');
    expect(sanitizeSkipHotkey('', 'Enter', false)).toBe('Enter');
    expect(sanitizeSkipHotkey('', 'Mouse3', true)).toBe('');
  });
});

describe('SettingsStore dual skip hotkeys', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'stremio-enhanced-hotkey-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists primary and secondary keyboard/mouse skip hotkeys and allows clearing secondary', () => {
    const store = new SettingsStore(tempDir);
    expect(store.get().skip.hotkey).toBe('Enter');
    expect(store.get().skip.secondaryHotkey).toBe('');

    store.update({
      skip: {
        ...store.get().skip,
        hotkey: 'Mouse4',
        secondaryHotkey: 's',
      },
    });

    const reloaded = new SettingsStore(tempDir);
    expect(reloaded.get().skip.hotkey).toBe('Mouse4');
    expect(reloaded.get().skip.secondaryHotkey).toBe('s');

    reloaded.update({
      skip: {
        ...reloaded.get().skip,
        secondaryHotkey: '',
      },
    });
    expect(new SettingsStore(tempDir).get().skip.secondaryHotkey).toBe('');
  });
});
