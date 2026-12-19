import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { sanitizeSkipHotkey } from '../shared/skipHotkey';
import {
  DEFAULT_APP_SETTINGS,
  type AnimeUpscalePreset,
  type AppSettings,
  type SegmentType,
  type SubtitleStylePresetId,
} from '../shared/types';

const CURRENT_SCHEMA_VERSION = 2;

const SEGMENT_TYPES: SegmentType[] = ['intro', 'recap', 'outro', 'post_credits'];
const VALID_UPSCALE_PRESETS = new Set<AnimeUpscalePreset>(['off', 'mode_a', 'mode_aa', 'mode_b', 'mode_ca']);
const VALID_SUB_PRESETS = new Set<SubtitleStylePresetId>([
  'default',
  'arabic_cinema',
  'arabic_pill',
  'netflix_yellow',
  'clean_minimal',
  'high_contrast',
]);

function clampProbeLookups(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(30, Math.round(value)));
}

function clampStopAfterVerified(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(3, Math.round(value)));
}

function clampDelay(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(10, Math.round(value)));
}

function clampAssSize(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(50, Math.min(250, Math.round(value)));
}

function sanitizeStringList(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0 && !seen.has(item)) {
      seen.add(item);
      clean.push(item);
    }
  }
  return clean;
}

/**
 * Validates `downloads.directory`: empty string is allowed (uses default Videos folder),
 * otherwise must be a concrete local absolute subdirectory (never relative, UNC share,
 * or drive/filesystem root like `C:\` or `/`) so local-file playback & FFmpeg stay confined.
 */
export function sanitizeDownloadDirectory(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.includes('\0') || /^\\\\|^\/\//.test(trimmed)) {
    return fallback;
  }
  // Reject bare Windows drive-root forms (e.g. `C:`, `C:\`, `C:/`) across all OSes
  if (/^[a-z]:[\\/]*$/i.test(trimmed)) {
    return fallback;
  }
  const looksWindowsAbs = /^[a-z]:[\\/]/i.test(trimmed);
  if (!isAbsolute(trimmed) && !looksWindowsAbs) {
    return fallback;
  }
  if (looksWindowsAbs && process.platform !== 'win32') {
    const normalized = trimmed.replace(/[\\/]+$/, '');
    if (/^[a-z]:$/i.test(normalized)) return fallback;
    return normalized;
  }
  const resolved = resolve(trimmed);
  const parsedRoot = parse(resolved).root;
  if (resolved === parsedRoot || resolved === '/' || /^[a-z]:[\\/]?$/i.test(resolved)) {
    return fallback;
  }
  return resolved;
}

function mergeSettings(base: AppSettings, patch: Partial<AppSettings> | undefined): AppSettings {
  if (!patch || typeof patch !== 'object') {
    return structuredClone(base);
  }

  const nextTypes = { ...base.skip.types };
  const nextAutoSkip = { ...base.skip.autoSkip };

  if (patch.skip?.types && typeof patch.skip.types === 'object') {
    for (const key of SEGMENT_TYPES) {
      if (typeof patch.skip.types[key] === 'boolean') {
        nextTypes[key] = patch.skip.types[key];
      }
    }
  }

  if (patch.skip?.autoSkip && typeof patch.skip.autoSkip === 'object') {
    for (const key of SEGMENT_TYPES) {
      if (typeof patch.skip.autoSkip[key] === 'boolean') {
        nextAutoSkip[key] = patch.skip.autoSkip[key];
      }
    }
  }

  const hotkey =
    patch.skip?.hotkey !== undefined
      ? sanitizeSkipHotkey(patch.skip.hotkey, base.skip.hotkey, false)
      : base.skip.hotkey;

  const secondaryHotkey =
    patch.skip?.secondaryHotkey !== undefined
      ? sanitizeSkipHotkey(patch.skip.secondaryHotkey, base.skip.secondaryHotkey, true)
      : base.skip.secondaryHotkey;

  const preferredSubLang =
    typeof patch.streamPicker?.preferredSubLang === 'string' &&
    patch.streamPicker.preferredSubLang.trim().length > 0
      ? patch.streamPicker.preferredSubLang.trim().toLowerCase()
      : base.streamPicker.preferredSubLang;

  return {
    skip: {
      enabled: typeof patch.skip?.enabled === 'boolean' ? patch.skip.enabled : base.skip.enabled,
      hotkey,
      secondaryHotkey,
      types: nextTypes,
      autoSkip: nextAutoSkip,
      autoSkipDelaySec: clampDelay(patch.skip?.autoSkipDelaySec, base.skip.autoSkipDelaySec),
      showUndoToast:
        typeof patch.skip?.showUndoToast === 'boolean'
          ? patch.skip.showUndoToast
          : base.skip.showUndoToast,
    },
    subtitles: {
      fixOverlapsAndPosition:
        typeof patch.subtitles?.fixOverlapsAndPosition === 'boolean'
          ? patch.subtitles.fixOverlapsAndPosition
          : base.subtitles.fixOverlapsAndPosition,
      assFontSizePercent: clampAssSize(
        patch.subtitles?.assFontSizePercent,
        base.subtitles.assFontSizePercent,
      ),
      autoSyncExternalOnLoad:
        typeof patch.subtitles?.autoSyncExternalOnLoad === 'boolean'
          ? patch.subtitles.autoSyncExternalOnLoad
          : base.subtitles.autoSyncExternalOnLoad,
      stylePreset:
        typeof patch.subtitles?.stylePreset === 'string' &&
        VALID_SUB_PRESETS.has(patch.subtitles.stylePreset as SubtitleStylePresetId)
          ? (patch.subtitles.stylePreset as SubtitleStylePresetId)
          : base.subtitles.stylePreset,
      smartAutoPick:
        typeof patch.subtitles?.smartAutoPick === 'boolean'
          ? patch.subtitles.smartAutoPick
          : base.subtitles.smartAutoPick,
      autoVerifyExternalBatch:
        typeof patch.subtitles?.autoVerifyExternalBatch === 'boolean'
          ? patch.subtitles.autoVerifyExternalBatch
          : base.subtitles.autoVerifyExternalBatch,
    },
    player: {
      useLibmpv:
        typeof patch.player?.useLibmpv === 'boolean'
          ? patch.player.useLibmpv
          : base.player.useLibmpv,
      hardwareDecoding:
        typeof patch.player?.hardwareDecoding === 'boolean'
          ? patch.player.hardwareDecoding
          : base.player.hardwareDecoding,
      preloadNextEpisode:
        typeof patch.player?.preloadNextEpisode === 'boolean'
          ? patch.player.preloadNextEpisode
          : base.player.preloadNextEpisode,
      autoPlayNextEpisode:
        typeof patch.player?.autoPlayNextEpisode === 'boolean'
          ? patch.player.autoPlayNextEpisode
          : base.player.autoPlayNextEpisode,
      animeUpscalePreset:
        typeof patch.player?.animeUpscalePreset === 'string' &&
        VALID_UPSCALE_PRESETS.has(patch.player.animeUpscalePreset as AnimeUpscalePreset)
          ? (patch.player.animeUpscalePreset as AnimeUpscalePreset)
          : base.player.animeUpscalePreset,
      animeUpscaleAutoForAnime:
        typeof patch.player?.animeUpscaleAutoForAnime === 'boolean'
          ? patch.player.animeUpscaleAutoForAnime
          : base.player.animeUpscaleAutoForAnime,
    },
    streamPicker: {
      enabled:
        typeof patch.streamPicker?.enabled === 'boolean'
          ? patch.streamPicker.enabled
          : base.streamPicker.enabled,
      preferredSubLang,
      preferCachedDebrid:
        typeof patch.streamPicker?.preferCachedDebrid === 'boolean'
          ? patch.streamPicker.preferCachedDebrid
          : base.streamPicker.preferCachedDebrid,
      autoProbeTopStreams:
        typeof patch.streamPicker?.autoProbeTopStreams === 'boolean'
          ? patch.streamPicker.autoProbeTopStreams
          : base.streamPicker.autoProbeTopStreams,
      maxProbeLookups: clampProbeLookups(
        patch.streamPicker?.maxProbeLookups,
        base.streamPicker.maxProbeLookups,
      ),
      stopAfterVerifiedCount: clampStopAfterVerified(
        patch.streamPicker?.stopAfterVerifiedCount,
        base.streamPicker.stopAfterVerifiedCount,
      ),
      probeCachedTorBox:
        typeof patch.streamPicker?.probeCachedTorBox === 'boolean'
          ? patch.streamPicker.probeCachedTorBox
          : base.streamPicker.probeCachedTorBox,
    },
    downloads: {
      directory: sanitizeDownloadDirectory(patch.downloads?.directory, base.downloads.directory),
      autoDownloadSubtitles:
        typeof patch.downloads?.autoDownloadSubtitles === 'boolean'
          ? patch.downloads.autoDownloadSubtitles
          : base.downloads.autoDownloadSubtitles,
    },
    home: {
      showWatchlistRow:
        typeof patch.home?.showWatchlistRow === 'boolean'
          ? patch.home.showWatchlistRow
          : base.home.showWatchlistRow,
      showRecommendedRow:
        typeof patch.home?.showRecommendedRow === 'boolean'
          ? patch.home.showRecommendedRow
          : base.home.showRecommendedRow,
      showMoreLikeThis:
        typeof patch.home?.showMoreLikeThis === 'boolean'
          ? patch.home.showMoreLikeThis
          : base.home.showMoreLikeThis,
    },
    watchParty: {
      nickname:
        typeof patch.watchParty?.nickname === 'string' &&
        patch.watchParty.nickname.trim().length > 0
          ? patch.watchParty.nickname.trim().slice(0, 24)
          : base.watchParty.nickname,
      hostOnlyControl:
        typeof patch.watchParty?.hostOnlyControl === 'boolean'
          ? patch.watchParty.hostOnlyControl
          : base.watchParty.hostOnlyControl,
      customRelayUrl:
        typeof patch.watchParty?.customRelayUrl === 'string'
          ? patch.watchParty.customRelayUrl.trim().slice(0, 200)
          : base.watchParty.customRelayUrl,
    },
    enabledPlugins:
      patch.enabledPlugins !== undefined
        ? sanitizeStringList(patch.enabledPlugins, base.enabledPlugins)
        : [...base.enabledPlugins],
    enabledThemes: (
      patch.enabledThemes !== undefined
        ? sanitizeStringList(patch.enabledThemes, base.enabledThemes)
        : [...base.enabledThemes]
    ).slice(0, 1),
  };
}

export class SettingsStore {
  private readonly filePath: string;
  private settings: AppSettings;

  constructor(baseDir: string) {
    this.filePath = join(baseDir, 'settings.json');
    this.settings = this.loadFromDisk();
  }

  private loadFromDisk(): AppSettings {
    try {
      if (!existsSync(this.filePath)) {
        return structuredClone(DEFAULT_APP_SETTINGS);
      }
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppSettings> & { schemaVersion?: number };
      const diskSchema =
        typeof parsed?.schemaVersion === 'number' && Number.isFinite(parsed.schemaVersion)
          ? parsed.schemaVersion
          : 0;
      const hadLegacyHighProbeCap =
        diskSchema < CURRENT_SCHEMA_VERSION &&
        (parsed?.streamPicker?.maxProbeLookups === 50 ||
          parsed?.streamPicker?.maxProbeLookups === 12);
      const merged = mergeSettings(DEFAULT_APP_SETTINGS, parsed);
      if (hadLegacyHighProbeCap || diskSchema < CURRENT_SCHEMA_VERSION) {
        if (hadLegacyHighProbeCap) {
          merged.streamPicker.maxProbeLookups = DEFAULT_APP_SETTINGS.streamPicker.maxProbeLookups;
        }
        this.settings = merged;
        this.saveToDisk();
      }
      return merged;
    } catch {
      return structuredClone(DEFAULT_APP_SETTINGS);
    }
  }

  private saveToDisk(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const serialized = JSON.stringify(
      { schemaVersion: CURRENT_SCHEMA_VERSION, ...this.settings },
      null,
      2,
    );
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpPath, serialized, 'utf8');
      renameSync(tmpPath, this.filePath);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error
      }
      writeFileSync(this.filePath, serialized, 'utf8');
    }
  }

  get(): AppSettings {
    return structuredClone(this.settings);
  }

  update(patch: Partial<AppSettings>): AppSettings {
    this.settings = mergeSettings(this.settings, patch);
    this.saveToDisk();
    return this.get();
  }
}
