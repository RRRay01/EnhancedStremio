import { existsSync, realpathSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { getMpvSlangList, normalizeSubtitleLanguageCode } from '../shared/streamScorer';
import { parseStrictEmbeddedTrackSid } from '../shared/subtitleDelayPolicy';
import { getSubtitlePreset } from '../shared/subtitlePresets';
import type {
  AnimeUpscalePreset,
  MpvChapter,
  MpvMediaTrack,
  MpvPlaybackState,
  MpvRuntimeStatus,
  ProbedSubtitleTrack,
  SubtitleStylePresetId,
} from '../shared/types';
import { validateOutboundHttpUrl } from './safeNet';

const ALLOWED_SHELL_OBSERVE_PROPS = new Set<string>([
  // Core playback & timeline
  'time-pos',
  'duration',
  'percent-pos',
  'pause',
  'paused-for-cache',
  'cache-buffering-state',
  'demuxer-cache-duration',
  'seeking',
  'eof-reached',
  'core-idle',
  'idle-active',
  'speed',
  'loop-file',
  'loop-playlist',
  // Media metadata & tracks
  'video-params',
  'track-list',
  'chapter-list',
  'path',
  'file-format',
  'video-codec',
  'audio-codec-name',
  'hwdec',
  'hwdec-current',
  'vo-configured',
  // Audio / Video / Subtitle state
  'vid',
  'aid',
  'sid',
  'secondary-sid',
  'volume',
  'mute',
  'audio-delay',
  'sub-delay',
  'sub-visibility',
  'sub-scale',
  'sub-pos',
  'sub-font-size',
  'sub-ass-override',
  'sub-text',
  // Version strings
  'mpv-version',
  'ffmpeg-version',
]);

const ALLOWED_SHELL_MPV_PROPS = new Set<string>([
  // Playback
  'pause',
  'time-pos',
  'percent-pos',
  'speed',
  'loop-file',
  'loop-playlist',
  'ab-loop-a',
  'ab-loop-b',
  'keep-open',
  // Audio
  'volume',
  'mute',
  'aid',
  'audio-delay',
  'alang',
  'audio-channels',
  'audio-spdif',
  'audio-pitch-correction',
  // Video
  'vid',
  'hwdec',
  'video-aspect-override',
  'video-rotate',
  'video-zoom',
  'video-pan-x',
  'video-pan-y',
  'deinterlace',
  'brightness',
  'contrast',
  'saturation',
  'gamma',
  'hue',
  'panscan',
  // Subtitles
  'sid',
  'secondary-sid',
  'slang',
  'sub-visibility',
  'sub-delay',
  'sub-scale',
  'sub-pos',
  'sub-font',
  'sub-font-size',
  'sub-bold',
  'sub-italic',
  'sub-color',
  'sub-back-color',
  'sub-border-size',
  'sub-border-color',
  'sub-shadow-offset',
  'sub-shadow-color',
  'sub-margin-y',
  'sub-margin-x',
  'sub-align-x',
  'sub-align-y',
  'sub-ass-override',
  'sub-ass-force-margins',
  'sub-ass-scale-with-window',
  'sub-use-margins',
  'sub-fix-timing',
  'sub-auto',
  'sub-codepage',
]);

const ALLOWED_SHELL_MPV_COMMANDS = new Set<string>([
  'loadfile',
  'stop',
  'seek',
  'sub-add',
  'sub-remove',
  'sub-reload',
  'playlist-clear',
  'playlist-next',
  'playlist-prev',
  'cycle',
  'frame-step',
  'frame-back-step',
]);

const ALLOWED_LOADFILE_MODES = new Set<string>([
  'replace',
  'append',
  'append-play',
  'insert-next',
  'insert-next-play',
  'insert-at',
  'insert-at-play',
]);

const ALLOWED_LOADFILE_OPTIONS = new Set<string>([
  'start',
  'end',
  'pause',
  'aid',
  'sid',
  'vid',
  'sub-delay',
  'audio-delay',
  'speed',
  'volume',
  'mute',
  'http-header-fields',
  'user-agent',
  'referrer',
  'force-media-title',
  'network-timeout',
]);

const ALLOWED_LOCAL_MEDIA_EXTS = new Set(['.mkv', '.mp4', '.webm', '.avi', '.mov', '.m4v']);
const ALLOWED_LOCAL_SUB_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub']);
const PROXY_PATH_TOKEN_RE = /^(http:\/\/127\.0\.0\.1:\d+\/s\/)[a-f0-9]+(\/s\d+(?:[/?#].*)?)$/i;

export function isAllowedShellMpvProperty(propName: string): boolean {
  return ALLOWED_SHELL_MPV_PROPS.has(propName);
}

export function isAllowedShellObserveProperty(propName: string): boolean {
  return ALLOWED_SHELL_OBSERVE_PROPS.has(propName) || ALLOWED_SHELL_MPV_PROPS.has(propName);
}

function splitStrictLoadfileOptionEntries(raw: string): string[] | null {
  // Reject characters that cause parser differentials with libmpv's m_option_type_keyvalue:
  // single quotes (not quotes in mpv), backslashes (not escapes inside quotes in mpv),
  // and `%<len>%` length-prefixed framing.
  if (/['\\]/.test(raw) || /%\d+%/.test(raw)) {
    return null;
  }
  const entries: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const start = i;
    while (i < raw.length && raw[i] !== '=' && raw[i] !== ',' && raw[i] !== '"') {
      i++;
    }
    if (i >= raw.length || raw[i] !== '=') {
      return null;
    }
    i++; // consume '='
    if (i < raw.length && raw[i] === '"') {
      i++; // consume opening '"' immediately after '='
      while (i < raw.length && raw[i] !== '"') {
        i++;
      }
      if (i >= raw.length || raw[i] !== '"') {
        return null; // unterminated double quote
      }
      i++; // consume closing '"'
      if (i < raw.length && raw[i] !== ',') {
        return null; // trailing characters after closing quote
      }
    } else {
      while (i < raw.length && raw[i] !== ',') {
        if (raw[i] === '"') {
          return null; // mid-value quote not immediately after '='
        }
        i++;
      }
    }
    entries.push(raw.slice(start, i));
    if (i < raw.length && raw[i] === ',') {
      i++;
      if (i === raw.length) return null; // trailing empty entry
    }
  }
  return entries;
}

export function validateShellMpvCommand(cmdArgs: string[]): { ok: boolean; reason?: string } {
  if (!Array.isArray(cmdArgs) || cmdArgs.length === 0) {
    return { ok: false, reason: 'Empty command' };
  }
  for (const arg of cmdArgs) {
    if (typeof arg !== 'string' || /[\r\n\0]/.test(arg)) {
      return { ok: false, reason: 'Control characters not allowed in mpv command arguments' };
    }
  }
  const cmdName = cmdArgs[0];
  if (!ALLOWED_SHELL_MPV_COMMANDS.has(cmdName)) {
    return { ok: false, reason: `Blocked mpv command: ${cmdName}` };
  }

  if (cmdName === 'loadfile') {
    const target = (cmdArgs[1] ?? '').trim();
    if (!target || target.startsWith('-') || !/^https?:\/\//i.test(target)) {
      return { ok: false, reason: 'loadfile requires an http(s) URL' };
    }
    if (!validateOutboundHttpUrl(target, { allowLocalStreamingServer: true })) {
      return { ok: false, reason: 'loadfile URL not allowed' };
    }
    if (cmdArgs[2] && !ALLOWED_LOADFILE_MODES.has(cmdArgs[2])) {
      return { ok: false, reason: `Unsupported loadfile mode: ${cmdArgs[2]}` };
    }
    // Validate optional per-file mpv option strings (cmdArgs[3] or cmdArgs[4] in mpv 0.38+ with index arg)
    for (let i = 3; i < cmdArgs.length; i++) {
      const arg = cmdArgs[i];
      if (!arg) continue;
      // mpv 0.38+ loadfile signature can have an integer insert index as arg[3]
      if (i === 3 && /^-?\d+$/.test(arg)) continue;
      const entries = splitStrictLoadfileOptionEntries(arg);
      if (!entries) {
        return { ok: false, reason: 'Unsafe or malformed loadfile option syntax' };
      }
      for (const entry of entries) {
        const eqIdx = entry.indexOf('=');
        if (eqIdx <= 0) {
          return { ok: false, reason: `Malformed loadfile option: ${entry}` };
        }
        const key = entry.slice(0, eqIdx).trim().toLowerCase();
        if (!ALLOWED_LOADFILE_OPTIONS.has(key)) {
          return { ok: false, reason: `Blocked loadfile option: ${key}` };
        }
      }
    }
    return { ok: true };
  }

  if (cmdName === 'sub-add') {
    const target = (cmdArgs[1] ?? '').trim();
    if (!target || target.startsWith('-') || !/^https?:\/\//i.test(target)) {
      return { ok: false, reason: 'sub-add requires an http(s) URL' };
    }
    if (!validateOutboundHttpUrl(target, { allowLocalStreamingServer: true })) {
      return { ok: false, reason: 'sub-add URL not allowed' };
    }
    return { ok: true };
  }

  if (cmdName === 'cycle') {
    const prop = cmdArgs[1] ?? '';
    if (!ALLOWED_SHELL_MPV_PROPS.has(prop)) {
      return { ok: false, reason: `Blocked cycle property: ${prop}` };
    }
    return { ok: true };
  }

  return { ok: true };
}

export function validateLocalFileInDir(
  filePath: string,
  allowedDir: string,
  allowedExts: ReadonlySet<string>,
): string | null {
  if (!filePath || !allowedDir || !existsSync(filePath) || !existsSync(allowedDir)) {
    return null;
  }
  try {
    const canonicalDir = realpathSync(resolve(allowedDir));
    const canonicalFile = realpathSync(resolve(filePath));
    const isWin = process.platform === 'win32';
    const normDir = isWin ? canonicalDir.toLowerCase() : canonicalDir;
    const normFile = isWin ? canonicalFile.toLowerCase() : canonicalFile;
    const prefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`;
    if (!normFile.startsWith(prefix)) {
      return null;
    }
    const ext = extname(canonicalFile).toLowerCase();
    if (!allowedExts.has(ext)) {
      return null;
    }
    return canonicalFile;
  } catch {
    return null;
  }
}

const ANIME4K_SHADER_CHAINS: Record<AnimeUpscalePreset, string[]> = {
  off: [],
  mode_a: [
    'Anime4K_Clamp_Highlights.glsl',
    'Anime4K_Restore_CNN_M.glsl',
    'Anime4K_Upscale_CNN_x2_M.glsl',
    'Anime4K_AutoDownscalePre_x2.glsl',
    'Anime4K_AutoDownscalePre_x4.glsl',
    'Anime4K_Upscale_CNN_x2_M.glsl',
  ],
  mode_aa: [
    'Anime4K_Clamp_Highlights.glsl',
    'Anime4K_Restore_CNN_VL.glsl',
    'Anime4K_Upscale_CNN_x2_VL.glsl',
    'Anime4K_Restore_CNN_M.glsl',
    'Anime4K_AutoDownscalePre_x2.glsl',
    'Anime4K_AutoDownscalePre_x4.glsl',
    'Anime4K_Upscale_CNN_x2_M.glsl',
  ],
  mode_b: [
    'Anime4K_Clamp_Highlights.glsl',
    'Anime4K_Restore_CNN_Soft_M.glsl',
    'Anime4K_Upscale_CNN_x2_M.glsl',
    'Anime4K_AutoDownscalePre_x2.glsl',
    'Anime4K_AutoDownscalePre_x4.glsl',
    'Anime4K_Upscale_CNN_x2_M.glsl',
  ],
  mode_ca: [
    'Anime4K_Clamp_Highlights.glsl',
    'Anime4K_Upscale_Denoise_CNN_x2_VL.glsl',
    'Anime4K_AutoDownscalePre_x2.glsl',
    'Anime4K_AutoDownscalePre_x4.glsl',
    'Anime4K_Restore_CNN_M.glsl',
    'Anime4K_Upscale_CNN_x2_M.glsl',
  ],
};

function resolveBundledResourceDir(subdir: 'shaders' | 'fonts'): string | null {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    resourcesPath ? join(resourcesPath, subdir) : '',
    join(__dirname, '..', 'assets', subdir),
    join(process.cwd(), 'assets', subdir),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

export function findLocalLibmpvPath(): string | null {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';

  const candidates = [
    process.env.LIBMPV_PATH ?? '',
    localAppData ? join(localAppData, 'Programs', 'Stremio', 'libmpv-2.dll') : '',
    join(programFiles, 'Stremio', 'libmpv-2.dll'),
    localAppData ? join(localAppData, 'Programs', 'LNV', 'Stremio-4', 'libmpv-2.dll') : '',
    localAppData ? join(localAppData, 'Programs', 'LNV', 'Stremio-4', 'mpv-1.dll') : '',
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

const NUMERIC_PROPS = new Set([
  'time-pos',
  'duration',
  'volume',
  'speed',
  'sub-scale',
  'sub-pos',
  'sub-delay',
  'demuxer-cache-time',
  'cache-buffering-state',
]);

const TRACK_ID_PROPS = new Set(['aid', 'vid', 'sid']);

const BOOLEAN_PROPS = new Set([
  'pause',
  'seeking',
  'eof-reached',
  'paused-for-cache',
  'sub-bold',
  'mute',
]);

const JSON_PROPS = new Set(['track-list', 'video-params', 'metadata', 'chapter-list']);

const MPV_EVENT_SHUTDOWN = 1;
const MPV_EVENT_LOG_MESSAGE = 2;
const MPV_EVENT_START_FILE = 6;
const MPV_EVENT_END_FILE = 7;
const MPV_EVENT_FILE_LOADED = 8;
const MPV_EVENT_VIDEO_RECONFIG = 17;
const MPV_EVENT_SEEK = 20;
const MPV_EVENT_PLAYBACK_RESTART = 21;
const MPV_EVENT_PROPERTY_CHANGE = 22;

const MPV_FORMAT_NONE = 0;
const MPV_FORMAT_STRING = 1;

const CORE_NATIVE_OBSERVED_PROPS = [
  'time-pos',
  'duration',
  'pause',
  'paused-for-cache',
  'seeking',
  'eof-reached',
  'video-params',
  'track-list',
  'chapter-list',
  'path',
  'sid',
  'aid',
  'volume',
  'mute',
  'sub-delay',
  'speed',
  'hwdec-current',
  'vo-configured',
  'video-codec',
  'audio-codec-name',
  'file-format',
  'idle-active',
  'core-idle',
  'demuxer-via-network',
  'cache-buffering-state',
  'demuxer-cache-duration',
] as const;

function extractMediaLabelFromUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl) return 'Unknown stream';
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    const last = segs[segs.length - 1];
    if (last) {
      const decoded = decodeURIComponent(last);
      if (decoded.length > 0 && decoded.length <= 140) return decoded;
      return decoded.slice(0, 120);
    }
    return u.host || rawUrl.slice(0, 80);
  } catch {
    const parts = rawUrl.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? rawUrl.slice(0, 80);
  }
}

function extractStartOffsetFromLoadArgs(extraArgs: string[]): number | undefined {
  for (const arg of extraArgs) {
    const m = /(?:^|,)start=\+?(\d+(?:\.\d+)?)/.exec(arg);
    if (m) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) return val;
    }
  }
  return undefined;
}

const END_FILE_REASONS: Record<number, string> = {
  0: 'eof',
  2: 'stop',
  3: 'quit',
  4: 'error',
  5: 'redirect',
};

/**
 * Normalizes embedded subtitle `lang` fields in mpv's `track-list` (e.g. `ar-SA`, `arb`,
 * `ar`, or `und` with title `"Arabic"`) to Stremio Web's canonical ISO 639-2 codes (`ara`, `eng`, etc.)
 * so Stremio groups them under the real language category (e.g. "العربية") instead of a separate
 * orphan category and auto-selects them immediately.
 */
export function normalizeMpvTrackList(parsed: unknown): unknown {
  if (!Array.isArray(parsed)) return parsed;
  return parsed.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const t = entry as Record<string, unknown>;
    if (t.type !== 'sub' || t.external === true) return entry;
    const rawLang = typeof t.lang === 'string' ? t.lang : undefined;
    const rawTitle = typeof t.title === 'string' ? t.title : undefined;
    const normalized = normalizeSubtitleLanguageCode(rawLang, rawTitle);
    if (normalized && normalized !== 'und' && normalized !== rawLang) {
      return { ...t, lang: normalized };
    }
    return entry;
  });
}

/**
 * Extracts normalized embedded (non-external) subtitle tracks from mpv's JSON `track-list`.
 * `ready` is only true once at least one video or audio stream is present so we never
 * prematurely cache an empty track list before libmpv finishes demuxing the container header.
 */
export function extractEmbeddedSubtitleTracksFromMpvTrackList(parsed: unknown): {
  ready: boolean;
  tracks: ProbedSubtitleTrack[];
} {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ready: false, tracks: [] };
  }
  let hasMediaTrack = false;
  const tracks: ProbedSubtitleTrack[] = [];

  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const t = entry as Record<string, unknown>;
    if (t.type === 'video' || t.type === 'audio') {
      hasMediaTrack = true;
      continue;
    }
    if (t.type !== 'sub' || t.external === true) continue;
    const rawLang = typeof t.lang === 'string' ? t.lang : undefined;
    const rawTitle = typeof t.title === 'string' ? t.title : undefined;
    const language = normalizeSubtitleLanguageCode(rawLang, rawTitle);
    const codec = String(t.codec ?? 'unknown').toLowerCase();
    tracks.push({
      language,
      title: rawTitle,
      codec,
      isAss: codec === 'ass' || codec === 'ssa',
    });
  }

  return { ready: hasMediaTrack, tracks };
}

/**
 * Selects the best embedded text subtitle stream index (0-based among embedded sub streams)
 * to use as an auto-sync timing reference, skipping bitmap codecs and deprioritizing
 * Forced / Signs & Songs / Commentary tracks so auto-sync aligns against full dialogue.
 */
export function pickBestReferenceEmbeddedSubIndex(
  embeddedSubs: ReadonlyArray<{
    codec?: string;
    title?: string;
    lang?: string;
    forced?: boolean;
  }>,
): number {
  const bitmapRe = /pgs|dvd_subtitle|dvb_subtitle|xsub|vobsub|bitmap/i;
  const nonDialogueRe = /\b(?:forced|signs?|songs?|commentary|lyrics?)\b/i;

  let bestIdx = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < embeddedSubs.length; i++) {
    const t = embeddedSubs[i];
    if (bitmapRe.test(t.codec ?? '')) continue;
    let score = 100;
    if (t.forced || nonDialogueRe.test(t.title ?? '')) {
      score -= 80;
    }
    const lang = (t.lang ?? '').toLowerCase();
    if (lang === 'eng' || lang === 'en' || lang === 'ara' || lang === 'ar') {
      score += 10;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function parseMpvPropertyValue(name: string, raw: string | null): unknown {
  if (raw === null) return null;
  if (BOOLEAN_PROPS.has(name)) {
    return raw === 'yes' || raw === 'true' || raw === '1';
  }
  if (TRACK_ID_PROPS.has(name)) {
    if (raw === 'no' || raw === 'false' || raw === '') return false;
    const num = Number(raw);
    return Number.isFinite(num) ? num : raw;
  }
  if (NUMERIC_PROPS.has(name)) {
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }
  if (JSON_PROPS.has(name)) {
    try {
      const parsed = JSON.parse(raw);
      return name === 'track-list' ? normalizeMpvTrackList(parsed) : parsed;
    } catch {
      return null;
    }
  }
  return raw;
}

export function formatMpvPropertyArg(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (value === null || value === undefined) return '';
  return String(value);
}

/**
 * Leading-edge immediate + trailing-edge coalescer for rapid scrub-bar drags.
 * Single clicks and arrow jumps execute in 0 ms; fast slider drags coalesce
 * intermediate timestamps within `windowMs` so libmpv never piles up 20+ HTTP seeks.
 */
export class SeekCoalescer {
  private lastDispatchedAt = 0;
  private pendingTarget: number | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly onDispatch: (targetSec: number) => void,
    private readonly windowMs = 28,
  ) {}

  schedule(targetSec: number, now = Date.now()): void {
    const clamped = Math.max(0, targetSec);
    if (!Number.isFinite(clamped)) return;

    const elapsed = now - this.lastDispatchedAt;
    if (this.timer === null && elapsed >= this.windowMs) {
      this.lastDispatchedAt = now;
      this.pendingTarget = null;
      this.onDispatch(clamped);
      return;
    }

    this.pendingTarget = clamped;
    if (this.timer === null) {
      const delay = Math.max(1, this.windowMs - elapsed);
      this.timer = setTimeout(() => {
        this.timer = null;
        const next = this.pendingTarget;
        this.pendingTarget = null;
        if (next !== null) {
          this.lastDispatchedAt = Date.now();
          this.onDispatch(next);
        }
      }, delay);
    }
  }

  cancel(): void {
    this.pendingTarget = null;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export interface MpvStartupOptionContext {
  wid: string;
  hardwareDecoding: boolean;
  preferredSubLang: string;
  fontsDir?: string | null;
}

/**
 * Returns the battle-tested libmpv startup option pairs.
 * Deliberately excludes `stream-lavf-o` (`multiple_requests=1`), `demuxer-lavf-o`
 * (`fflags=+fastseek`), `vd-lavc-fast`, and tightened probesize/analyzeduration
 * which break HTTP range seeking and 4K/HDR/multi-track MKV playback in FFmpeg/libmpv.
 */
export function getDefaultMpvStartupOptions(ctx: MpvStartupOptionContext): Array<[string, string]> {
  const options: Array<[string, string]> = [
    ['wid', ctx.wid],
    ['vo', 'gpu-next,gpu'],
    ['hwdec', ctx.hardwareDecoding ? 'd3d11va' : 'no'],
    ['idle', 'yes'],
    ['keep-open', 'no'],
    ['osc', 'no'],
    ['input-default-bindings', 'no'],
    ['input-vo-keyboard', 'no'],
    ['terminal', 'no'],
    ['ytdl', 'no'],
    ['network-timeout', '15'],
    ['hr-seek', 'no'],
    ['hr-seek-framedrop', 'yes'],
    ['cache', 'yes'],
    ['demuxer-max-bytes', '250MiB'],
    ['demuxer-max-back-bytes', '120MiB'],
    ['demuxer-readahead-secs', '60'],
    ['sub-ass-scale-with-window', 'yes'],
    ['sub-ass-override', 'no'],
    ['sub-auto', 'no'],
    ['demuxer-mkv-subtitle-preroll', 'yes'],
    ['slang', getMpvSlangList(ctx.preferredSubLang)],
    ['force-window', 'no'],
  ];
  if (ctx.fontsDir) {
    options.push(['sub-fonts-dir', ctx.fontsDir]);
  }
  return options;
}

export interface SidChangeResetInput {
  prevSid: string | number | false | null;
  nextSidRaw: string;
  trackList: unknown;
  retimedSubTrackId: number | null;
  hasExternalSubLoadedInMpv: boolean;
}

/**
 * Determines whether switching libmpv's `sid` property should automatically reset `sub-delay`
 * back to `0` so an embedded subtitle never inherits a stale offset from an external track.
 */
export function shouldResetSubDelayOnSidChange(input: SidChangeResetInput): boolean {
  const raw = input.nextSidRaw.trim().toLowerCase();
  if (!raw || raw === 'no' || raw === 'false') {
    return false;
  }

  const parsedNum = Number(raw);
  const nextSid: string | number = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.round(parsedNum) : raw;

  // Redundant re-selection of the exact same track must preserve any manual delay the user set on it
  if (input.prevSid !== null && input.prevSid !== false && String(input.prevSid) === String(nextSid)) {
    return false;
  }

  // Never wipe delay when selecting our retimed external track
  if (
    typeof nextSid === 'number' &&
    input.retimedSubTrackId !== null &&
    nextSid === input.retimedSubTrackId
  ) {
    return false;
  }

  if (Array.isArray(input.trackList) && input.trackList.length > 0) {
    if (typeof nextSid === 'number') {
      const match = input.trackList.find((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const t = entry as Record<string, unknown>;
        return t.type === 'sub' && Number(t.id) === nextSid;
      }) as Record<string, unknown> | undefined;
      if (match) {
        return match.external !== true;
      }
    } else if (raw === 'auto') {
      return input.trackList.some((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const t = entry as Record<string, unknown>;
        return t.type === 'sub' && t.external !== true;
      });
    }
  }

  // Fallback when track-list hasn't populated yet: numeric sid with no external sub in mpv is embedded
  return typeof nextSid === 'number' && !input.hasExternalSubLoadedInMpv;
}

export interface EndFileDecisionInput {
  reason: string;
  eventPlaylistEntryId: number | null;
  activePlaylistEntryId: number | null;
  supersededPlaylistEntryId?: number | null;
  awaitingStartFile?: boolean;
  hasActiveFile: boolean;
  videoReadyEmitted: boolean;
  streamMode: MpvRuntimeStatus['streamMode'];
  retriedDirectFallback: boolean;
  hasRawFallback: boolean;
}

export type EndFileAction = 'ignore' | 'retry-direct' | 'emit-ended';

/**
 * Pure state-transition decision for `MPV_EVENT_END_FILE` so redirects, stale
 * replaced playlist entries, and redundant post-stop events never abort active playback,
 * while proxy errors or 0-second early EOFs automatically retry the raw direct URL once.
 */
export function evaluateEndFileDecision(input: EndFileDecisionInput): EndFileAction {
  if (input.reason === 'redirect') {
    return 'ignore';
  }
  if (
    input.awaitingStartFile &&
    (input.reason === 'stop' ||
      (input.eventPlaylistEntryId !== null &&
        input.supersededPlaylistEntryId != null &&
        input.eventPlaylistEntryId <= input.supersededPlaylistEntryId))
  ) {
    return 'ignore';
  }
  if (
    input.activePlaylistEntryId !== null &&
    input.eventPlaylistEntryId !== null &&
    input.eventPlaylistEntryId !== 0 &&
    input.eventPlaylistEntryId !== input.activePlaylistEntryId
  ) {
    return 'ignore';
  }
  if (input.reason === 'stop' && !input.hasActiveFile) {
    return 'ignore';
  }
  if (
    input.streamMode === 'direct-proxy' &&
    !input.retriedDirectFallback &&
    input.hasRawFallback &&
    (input.reason === 'error' || (input.reason === 'eof' && !input.videoReadyEmitted))
  ) {
    return 'retry-direct';
  }
  return 'emit-ended';
}

export interface MpvLoadTimingEvent {
  type: 'start' | 'phase' | 'file-loaded' | 'first-frame' | 'ended';
  loadId: number;
  label?: string;
  mode?: string;
  prewarmHit?: boolean;
  startOffsetSec?: number;
  phaseName?: string;
  durationMs?: number;
  detail?: string;
  status?: 'ready' | 'failed' | 'aborted';
  error?: string;
}

export interface MpvControllerCallbacks {
  sendShellMessage(payloadJson: string): void;
  onPlaybackStateChanged(state: MpvPlaybackState): void;
  onWindowVisibilityRequest(payload: { fullscreen?: boolean }): void;
  onInterfaceScaleRequest(scale: number): void;
  onQuitRequest(): void;
  onPlaybackStarting?: (rawUrl?: string) => void;
  onPlaybackStopped?: () => void;
  onEmbeddedTracksDiscovered?: (rawUrl: string, tracks: ProbedSubtitleTrack[]) => void;
  resolveCachedUrl?: (rawUrl: string) => string | null;
  wrapStreamUrl?: (
    rawUrl: string,
    options?: { hasStartOffset?: boolean },
  ) => { url: string; proxied: boolean; prewarmHit?: boolean };
  onDiagnosticLog?: (
    source: 'perf' | 'mpv' | 'shell',
    level: 'error' | 'warn' | 'info' | 'debug',
    message: string,
    details?: string,
  ) => void;
  onLoadTiming?: (event: MpvLoadTimingEvent) => void;
}

interface KoffiMpvBindings {
  koffi: typeof import('koffi');
  mpv_create: () => unknown;
  mpv_initialize: (ctx: unknown) => number;
  mpv_set_option_string: (ctx: unknown, name: string, value: string) => number;
  mpv_set_property_string: (ctx: unknown, name: string, value: string) => number;
  mpv_get_property_string: (ctx: unknown, name: string) => string | null;
  mpv_observe_property:
    | ((ctx: unknown, replyUserdata: number, name: string, format: number) => number)
    | null;
  mpv_command: (ctx: unknown, args: Array<string | null>) => number;
  mpv_command_async: ((ctx: unknown, replyUserdata: number, args: Array<string | null>) => number) | null;
  mpv_request_log_messages: ((ctx: unknown, minLevel: string) => number) | null;
  mpv_wait_event: (ctx: unknown, timeout: number) => unknown;
  mpv_terminate_destroy: (ctx: unknown) => void;
  eventStruct: unknown;
  startFileStruct: unknown;
  endFileStruct: unknown;
  logMessageStruct: unknown;
  propertyStruct: unknown;
  strPtrStruct: unknown;
}

let cachedKoffiStructs: {
  eventStruct: unknown;
  startFileStruct: unknown;
  endFileStruct: unknown;
  logMessageStruct: unknown;
  propertyStruct: unknown;
  strPtrStruct: unknown;
} | null = null;

function getOrCreateKoffiStructs(koffi: typeof import('koffi')): {
  eventStruct: unknown;
  startFileStruct: unknown;
  endFileStruct: unknown;
  logMessageStruct: unknown;
  propertyStruct: unknown;
  strPtrStruct: unknown;
} {
  if (cachedKoffiStructs) return cachedKoffiStructs;
  cachedKoffiStructs = {
    eventStruct: koffi.struct('mpv_event_se', {
      event_id: 'int',
      error: 'int',
      reply_userdata: 'uint64',
      data: 'void*',
    }),
    startFileStruct: koffi.struct('mpv_event_start_file_se', {
      playlist_entry_id: 'int64',
    }),
    endFileStruct: koffi.struct('mpv_event_end_file_se', {
      reason: 'int',
      error: 'int',
      playlist_entry_id: 'int64',
    }),
    logMessageStruct: koffi.struct('mpv_event_log_message_se', {
      prefix: 'const char*',
      level: 'const char*',
      text: 'const char*',
      log_level: 'int',
    }),
    propertyStruct: koffi.struct('mpv_event_property_se', {
      name: 'const char*',
      format: 'int',
      data: 'void*',
    }),
    strPtrStruct: koffi.struct('mpv_str_ptr_se', {
      value: 'const char*',
    }),
  };
  return cachedKoffiStructs;
}

export class MpvController {
  private bindings: KoffiMpvBindings | null = null;
  private ctx: unknown = null;
  private hostHwnd: bigint | null = null;
  private hideOccludersFn: ((hwnd: bigint) => void) | null = null;
  private dllPath: string | null = null;
  private initError: string | undefined;
  private mpvVersion: string | undefined;
  private ffmpegVersion: string | undefined;
  private pollTimer: NodeJS.Timeout | null = null;
  private startupPollTimer: NodeJS.Timeout | null = null;
  private fastSeekPollTimer: NodeJS.Timeout | null = null;
  private readonly seekCoalescer = new SeekCoalescer((targetSec) => {
    this.dispatchAsyncKeyframeSeek(targetSec);
  }, 28);

  private readonly observedProps = new Set<string>([
    'time-pos',
    'duration',
    'pause',
    'paused-for-cache',
    'seeking',
    'eof-reached',
    'video-params',
    'track-list',
    'chapter-list',
    'path',
    'sid',
  ]);
  private readonly lastEmittedRaw = new Map<string, string | null>();
  private readonly propCache = new Map<string, string | null>();
  private readonly nativeObservedProps = new Set<string>();

  private loadId = 0;
  private loadStartedAt = 0;
  private fileLoadedAt = 0;
  private firstFrameEmitted = false;
  private seekStartedAt = 0;
  private rebufferStartedAt = 0;
  private lastLoadMs: number | undefined;
  private readonly loggedBlockedProps = new Set<string>();
  private usedDirectCdnUrl = false;
  private streamMode: MpvRuntimeStatus['streamMode'];
  private activeMediaUrl: string | null = null;
  private activeRawUrl: string | null = null;
  private activeLoadArgs: string[] | null = null;
  private activePlaylistEntryId: number | null = null;
  private lastSeenPlaylistEntryId = 0;
  private supersededPlaylistEntryId: number | null = null;
  private awaitingStartFile = false;
  private activeExternalSubUrl: string | null = null;
  private retimedSubTrackId: number | null = null;
  private retimedSubLoadedAt = 0;
  private lastSelectedSid: string | number | false | null = null;
  private lastNumericSidSelectedAt = 0;
  private videoReadyAt = 0;
  private pendingLocalSubtitlePaths: string[] = [];
  private appliedUpscalePreset: AnimeUpscalePreset | null = null;
  private retriedDirectFallback = false;
  private videoReadyEmitted = false;
  private hasActiveFile = false;
  private isLocalFilePlayback = false;
  private verboseLogging = false;
  private assFontSizePercent = 100;
  private assStylingActive = false;
  private activeStylePreset: SubtitleStylePresetId = 'arabic_cinema';
  private preferredSubLang = 'ara';
  private static readonly PRESET_GUARDED_PROPS = new Set<string>([
    'sub-font',
    'sub-color',
    'sub-border-color',
    'sub-border-size',
    'sub-shadow-offset',
    'sub-shadow-color',
    'sub-back-color',
    'sub-bold',
    'sub-ass-override',
  ]);
  private lastPlaybackJson = '';
  private cachedChaptersRaw: string | null = null;
  private cachedChapters: MpvChapter[] = [];
  private cachedVideoParamsRaw: string | null = null;
  private cachedWidth: number | undefined;
  private cachedHeight: number | undefined;
  private cachedVideoCodec: string | undefined;
  private cachedAudioCodec: string | undefined;
  private cachedHwdec: string | undefined;
  private cachedMediaMetaTracksRaw: string | null = null;
  private cachedAudioTracks: MpvMediaTrack[] = [];
  private cachedSubTracks: MpvMediaTrack[] = [];
  private learnedTracksForUrl: string | null = null;
  private lastPlaybackState: MpvPlaybackState = {
    active: false,
    playing: false,
    paused: true,
    buffering: false,
    currentTime: 0,
    duration: 0,
    chapters: [],
  };

  constructor(
    private readonly callbacks: MpvControllerCallbacks,
    private readonly enabledBySetting: boolean,
    private readonly hardwareDecoding: boolean,
    assFontSizePercent = 100,
  ) {
    this.assFontSizePercent = assFontSizePercent;
    this.dllPath = findLocalLibmpvPath();
  }

  getStatus(): MpvRuntimeStatus {
    return {
      available: Boolean(this.dllPath),
      enabled: this.enabledBySetting,
      initialized: Boolean(this.ctx),
      dllPath: this.dllPath ?? undefined,
      mpvVersion: this.mpvVersion,
      ffmpegVersion: this.ffmpegVersion,
      hwdec: this.ctx ? this.getPropString('hwdec-current') ?? undefined : undefined,
      lastLoadMs: this.lastLoadMs,
      usedDirectCdnUrl: this.usedDirectCdnUrl,
      streamMode: this.streamMode,
      error: this.initError,
    };
  }

  getPlaybackState(): MpvPlaybackState {
    return { ...this.lastPlaybackState };
  }

  isInitialized(): boolean {
    return Boolean(this.ctx);
  }

  private diag(
    source: 'perf' | 'mpv' | 'shell',
    level: 'error' | 'warn' | 'info' | 'debug',
    message: string,
    details?: string,
  ): void {
    this.callbacks.onDiagnosticLog?.(source, level, message, details);
  }

  setVerboseLogging(enabled: boolean): void {
    this.verboseLogging = Boolean(enabled);
    if (this.bindings?.mpv_request_log_messages && this.ctx) {
      try {
        const rc = this.bindings.mpv_request_log_messages(this.ctx, this.verboseLogging ? 'v' : 'info');
        this.diag('mpv', 'info', `Log level set to ${this.verboseLogging ? 'v' : 'info'} (rc=${rc})`);
      } catch {
        // Ignore
      }
    }
  }

  getDiagnosticProps(): Record<string, string | null> {
    if (!this.ctx || !this.bindings) return {};
    const names = [
      'vo-configured',
      'hwdec-current',
      'idle-active',
      'core-idle',
      'demuxer-via-network',
      'file-format',
      'video-codec',
      'audio-codec-name',
      'pause',
      'eof-reached',
      'cache-buffering-state',
      'demuxer-cache-duration',
      'sid',
      'sub-delay',
      'path',
    ];
    const out: Record<string, string | null> = {};
    for (const name of names) {
      const raw = this.getPropString(name);
      out[name] = raw !== null ? this.sanitizeObservedPropertyRaw(name, raw) : null;
    }
    return out;
  }

  /**
   * Hides Chromium's internal `Chrome_RenderWidgetHostHWND` and `Intermediate D3D Window`
   * child HWNDs inside the Electron host BrowserWindow so they never paint solid `#000000`
   * over libmpv's DXGI flip-model swapchain (safe to re-call on resize/fullscreen/restore).
   */
  hideHostOccluders(): void {
    if (this.hostHwnd !== null && this.hideOccludersFn) {
      try {
        this.hideOccludersFn(this.hostHwnd);
      } catch {
        // Ignore Win32 call failures on teardown
      }
    }
  }

  attachToWindowHandle(nativeWindowHandle: Buffer): boolean {
    if (!this.enabledBySetting || !this.dllPath) {
      this.diag(
        'mpv',
        'warn',
        `Skipping libmpv attach (enabled=${this.enabledBySetting}, dllPath=${this.dllPath ?? 'not found'})`,
      );
      return false;
    }
    if (this.ctx) return true;

    try {
      // Dynamic require so koffi stays external and unpackable from app.asar
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const koffi = require('koffi') as typeof import('koffi');
      const lib = koffi.load(this.dllPath);

      const mpv_free = lib.func('void mpv_free(void*)');
      const MpvDisposableStr = koffi.disposable('str', mpv_free);
      const {
        eventStruct,
        startFileStruct,
        endFileStruct,
        logMessageStruct,
        propertyStruct,
        strPtrStruct,
      } = getOrCreateKoffiStructs(koffi);

      let mpvObserveProperty: KoffiMpvBindings['mpv_observe_property'] = null;
      try {
        mpvObserveProperty = lib.func('int mpv_observe_property(void*, uint64, const char*, int)');
      } catch {
        mpvObserveProperty = null;
      }

      let mpvCommandAsync: KoffiMpvBindings['mpv_command_async'] = null;
      try {
        mpvCommandAsync = lib.func('int mpv_command_async(void*, uint64, const char**)');
      } catch {
        mpvCommandAsync = null;
      }

      let mpvRequestLogMessages: KoffiMpvBindings['mpv_request_log_messages'] = null;
      try {
        mpvRequestLogMessages = lib.func('int mpv_request_log_messages(void*, const char*)');
      } catch {
        mpvRequestLogMessages = null;
      }

      const bindings: KoffiMpvBindings = {
        koffi,
        mpv_create: lib.func('void* mpv_create(void)'),
        mpv_initialize: lib.func('int mpv_initialize(void*)'),
        mpv_set_option_string: lib.func('int mpv_set_option_string(void*, const char*, const char*)'),
        mpv_set_property_string: lib.func(
          'int mpv_set_property_string(void*, const char*, const char*)',
        ),
        mpv_get_property_string: lib.func('mpv_get_property_string', MpvDisposableStr, [
          'void*',
          'const char*',
        ]),
        mpv_observe_property: mpvObserveProperty,
        mpv_command: lib.func('int mpv_command(void*, const char**)'),
        mpv_command_async: mpvCommandAsync,
        mpv_request_log_messages: mpvRequestLogMessages,
        mpv_wait_event: lib.func('void* mpv_wait_event(void*, double)'),
        mpv_terminate_destroy: lib.func('void mpv_terminate_destroy(void*)'),
        eventStruct,
        startFileStruct,
        endFileStruct,
        logMessageStruct,
        propertyStruct,
        strPtrStruct,
      };

      const ctx = bindings.mpv_create();
      if (!ctx) {
        this.initError = 'mpv_create() returned null.';
        this.diag('mpv', 'error', this.initError);
        return false;
      }

      const hwnd =
        nativeWindowHandle.length >= 8
          ? nativeWindowHandle.readBigUInt64LE(0)
          : BigInt(nativeWindowHandle.readUInt32LE(0));

      // Prepare Win32 helper to hide Chromium's child HWNDs inside hostWin so libmpv's
      // gpu-next D3D11 swapchain is never occluded by Chromium's solid black D3D surface.
      try {
        const user32 = koffi.load('user32.dll');
        const FindWindowExW = user32.func(
          'uintptr_t __stdcall FindWindowExW(uintptr_t, uintptr_t, const char16*, const char16*)',
        );
        const GetClassNameW = user32.func('int __stdcall GetClassNameW(uintptr_t, uint16*, int)');
        const ShowWindow = user32.func('bool __stdcall ShowWindow(uintptr_t, int)');
        this.hostHwnd = hwnd;
        this.hideOccludersFn = (parentHwnd: bigint) => {
          let child: bigint | number = 0n;
          for (let i = 0; i < 16; i++) {
            child = FindWindowExW(parentHwnd, child, null, null);
            if (!child) break;
            const clsBuf = new Uint16Array(128);
            const len = GetClassNameW(child, clsBuf, 128);
            if (len > 0) {
              const clsName = Buffer.from(clsBuf.buffer, 0, len * 2).toString('utf16le');
              if (
                clsName.includes('Intermediate D3D') ||
                clsName.includes('Chrome_RenderWidgetHostHWND')
              ) {
                ShowWindow(child, 0); // SW_HIDE
              }
            }
          }
        };
        this.hideHostOccluders();
      } catch {
        // Non-fatal fallback
      }

      const fontsDir = resolveBundledResourceDir('fonts');
      const startupOptions = getDefaultMpvStartupOptions({
        wid: hwnd.toString(),
        hardwareDecoding: this.hardwareDecoding,
        preferredSubLang: this.preferredSubLang,
        fontsDir,
      });
      for (const [optName, optVal] of startupOptions) {
        const optRc = bindings.mpv_set_option_string(ctx, optName, optVal);
        if (optRc < 0) {
          console.warn(`[StremioEnhanced] libmpv option "${optName}=${optVal}" returned ${optRc}`);
          this.diag('mpv', 'warn', `Startup option "${optName}=${optVal}" returned rc=${optRc}`);
        }
      }

      if (fontsDir && process.platform === 'win32') {
        try {
          const gdi32 = bindings.koffi.load('gdi32.dll');
          const AddFontResourceExW = gdi32.func(
            'int __stdcall AddFontResourceExW(str16 lpszFilename, uint32 fl, void* pdv)',
          );
          for (const fileName of ['Cairo-Bold.ttf', 'Tajawal-Bold.ttf']) {
            const fullFontPath = join(fontsDir, fileName);
            if (existsSync(fullFontPath)) {
              AddFontResourceExW(fullFontPath, 0x10, null); // FR_PRIVATE
            }
          }
        } catch {
          // Non-fatal: libass still loads via sub-fonts-dir
        }
      }

      const rc = bindings.mpv_initialize(ctx);
      if (rc < 0) {
        bindings.mpv_terminate_destroy(ctx);
        this.initError = `mpv_initialize() failed with error code ${rc}.`;
        this.diag('mpv', 'error', this.initError);
        return false;
      }

      this.bindings = bindings;
      this.ctx = ctx;
      this.propCache.clear();
      this.nativeObservedProps.clear();
      if (bindings.mpv_request_log_messages) {
        try {
          bindings.mpv_request_log_messages(ctx, this.verboseLogging ? 'v' : 'info');
        } catch {
          // Non-fatal
        }
      }
      // Read static version strings once while mpv core is completely idle before any playback/VO work.
      let rawMpvVersion = '0.41.0';
      try {
        rawMpvVersion = bindings.mpv_get_property_string(ctx, 'mpv-version') ?? '0.41.0';
      } catch {
        // Ignore
      }
      const semverMatch = /(\d+\.\d+\.\d+)/.exec(rawMpvVersion);
      this.mpvVersion = semverMatch ? semverMatch[1] : rawMpvVersion;
      try {
        this.ffmpegVersion = bindings.mpv_get_property_string(ctx, 'ffmpeg-version') ?? '';
      } catch {
        this.ffmpegVersion = '';
      }
      // Subscribe to all core properties asynchronously via mpv_observe_property so the Electron
      // main/GUI thread NEVER blocks in synchronous mpv_get_property_string during playback.
      for (const propName of CORE_NATIVE_OBSERVED_PROPS) {
        this.observeNativeProperty(propName);
      }
      this.diag(
        'mpv',
        'info',
        `libmpv initialized v${this.mpvVersion}`,
        `ffmpeg=${this.ffmpegVersion || 'n/a'} hwdec=${this.hardwareDecoding ? 'd3d11va' : 'no'} asyncCmd=${Boolean(mpvCommandAsync)} asyncObserve=${Boolean(mpvObserveProperty)} logHook=${Boolean(mpvRequestLogMessages)} dll=${this.dllPath}`,
      );
      this.startEventLoop();
      return true;
    } catch (err) {
      this.initError = err instanceof Error ? err.message : String(err);
      this.diag('mpv', 'error', `attachToWindowHandle threw: ${this.initError}`);
      return false;
    }
  }

  private observeNativeProperty(name: string): void {
    if (!this.bindings?.mpv_observe_property || !this.ctx) return;
    if (!name || name === 'mpv-version' || name === 'ffmpeg-version') return;
    if (this.nativeObservedProps.has(name)) return;
    this.nativeObservedProps.add(name);
    try {
      this.bindings.mpv_observe_property(this.ctx, 0, name, MPV_FORMAT_STRING);
    } catch {
      // Non-fatal
    }
  }

  /**
   * Non-blocking property read backed by `mpv_observe_property` + `MPV_EVENT_PROPERTY_CHANGE`.
   * Never calls synchronous `mpv_get_property_string` on the Electron GUI thread when async
   * observation is available, preventing Win32 `wid` and LocalStreamProxy main-thread deadlocks.
   */
  private getPropString(name: string): string | null {
    if (!this.bindings || !this.ctx) return null;
    if (this.bindings.mpv_observe_property) {
      this.observeNativeProperty(name);
      return this.propCache.get(name) ?? null;
    }
    try {
      return this.bindings.mpv_get_property_string(this.ctx, name) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Non-blocking property write via `mpv_command_async(['set', name, value])` so setting
   * properties never blocks the Electron GUI thread waiting on `mpv_core`.
   */
  private setPropString(name: string, value: string): number {
    if (!this.bindings || !this.ctx) return -1;
    if (this.bindings.mpv_command_async) {
      try {
        const rc = this.bindings.mpv_command_async(this.ctx, 0, ['set', name, value, null]);
        if (rc >= 0) {
          this.propCache.set(name, value);
        }
        return rc;
      } catch {
        return -1;
      }
    }
    try {
      const rc = this.bindings.mpv_set_property_string(this.ctx, name, value);
      if (rc >= 0) {
        this.propCache.set(name, value);
      }
      return rc;
    } catch {
      return -1;
    }
  }

  /**
   * Non-blocking command dispatch via `mpv_command_async` (falls back to `mpv_command` only
   * if the loaded libmpv DLL does not export `mpv_command_async`). Prevents main-thread hangs
   * when `loadfile`, `sub-add`, or `stop` wait on LocalStreamProxy / network I/O / D3D11 VO.
   */
  private runCommand(args: string[]): number {
    if (!this.bindings || !this.ctx || args.length === 0) return -1;
    if (this.bindings.mpv_command_async) {
      try {
        return this.bindings.mpv_command_async(this.ctx, 0, [...args, null]);
      } catch {
        return -1;
      }
    }
    try {
      return this.bindings.mpv_command(this.ctx, [...args, null]);
    } catch {
      return -1;
    }
  }

  /**
   * Non-blocking libmpv command dispatch (`mpv_command_async`).
   */
  private runCommandAsync(args: string[]): number {
    return this.runCommand(args);
  }

  private dispatchAsyncKeyframeSeek(seconds: number): void {
    if (!this.ctx || !Number.isFinite(seconds)) return;
    const clamped = Math.max(0, seconds);
    this.runCommandAsync(['seek', clamped.toFixed(3), 'absolute+keyframes']);
    this.startFastSeekPolling();
  }

  private emitShellSignal(signalName: string, payload: unknown): void {
    // Isolate offline local-file playback from web.stremio.com's online player transport
    if (this.isLocalFilePlayback && signalName.startsWith('mpv-')) {
      return;
    }
    this.callbacks.sendShellMessage(
      JSON.stringify({
        id: 0,
        type: 1, // SIGNAL
        args: [signalName, payload],
      }),
    );
  }

  emitWindowVisibility(isFullscreen: boolean, visible = true): void {
    this.emitShellSignal('win-visibility-changed', {
      visible,
      visibility: visible ? 1 : 0,
      isFullscreen,
    });
  }

  setAssFontSizePercent(percent: number): void {
    this.assFontSizePercent = Math.max(50, Math.min(250, Math.round(percent)));
    if (this.ctx && this.hasActiveFile && this.assStylingActive) {
      this.setPropString('sub-scale', (this.assFontSizePercent / 100).toFixed(2));
    }
  }

  seekTo(seconds: number, options?: { exact?: boolean }): void {
    if (!this.ctx || !Number.isFinite(seconds)) return;
    const clamped = Math.max(0, seconds);
    if (options?.exact) {
      this.seekCoalescer.cancel();
      this.runCommandAsync(['seek', clamped.toFixed(3), 'absolute+exact']);
      this.startFastSeekPolling();
    } else {
      this.seekCoalescer.schedule(clamped);
    }
    this.emitShellSignal('mpv-prop-change', {
      name: 'time-pos',
      data: clamped,
    });
  }

  setPaused(paused: boolean): void {
    if (!this.ctx) return;
    this.setPropString('pause', paused ? 'yes' : 'no');
    this.pollObservedProperties(true);
  }

  setSpeed(rate: number): void {
    if (!this.ctx || !Number.isFinite(rate)) return;
    const clamped = Math.max(0.5, Math.min(2.0, rate));
    const normalized = Math.round(clamped * 1000) / 1000;
    const formatted = normalized === 1 ? '1' : normalized.toFixed(3);
    this.setPropString('speed', formatted);
    this.lastEmittedRaw.set('speed', formatted);
  }

  setSubDelay(seconds: number): void {
    if (!this.ctx || !Number.isFinite(seconds)) return;
    const clamped = Math.max(-60, Math.min(60, seconds));
    const normalized = Object.is(clamped, -0) ? 0 : clamped;
    const formatted = normalized === 0 ? '0' : normalized.toFixed(3);
    this.setPropString('sub-delay', formatted);
    this.lastEmittedRaw.set('sub-delay', formatted);
    this.diag('shell', 'debug', `setSubDelay ${formatted}s`);
    this.emitShellSignal('mpv-prop-change', {
      name: 'sub-delay',
      data: normalized,
    });
  }

  private resetSubDelayToZero(reason: string): void {
    if (!this.ctx || !this.bindings) return;
    this.setPropString('sub-delay', '0');
    this.lastEmittedRaw.set('sub-delay', '0');
    this.diag('shell', 'debug', `Reset sub-delay=0 (${reason})`);
    this.emitShellSignal('mpv-prop-change', {
      name: 'sub-delay',
      data: 0,
    });
  }

  private getParsedTrackList(): unknown {
    const rawTracks = this.getPropString('track-list') ?? this.lastEmittedRaw.get('track-list');
    if (!rawTracks) return null;
    try {
      return JSON.parse(rawTracks);
    } catch {
      return null;
    }
  }

  getActiveMediaInfo(): {
    mediaUrl: string | null;
    hasEmbeddedSubs: boolean;
    embeddedSubStreamIndex: number;
    externalSubUrl: string | null;
    selectedSubIsEmbedded: boolean;
    currentTimeSec: number;
    durationSec: number;
  } {
    if (!this.ctx || !this.hasActiveFile) {
      return {
        mediaUrl: null,
        hasEmbeddedSubs: false,
        embeddedSubStreamIndex: 0,
        externalSubUrl: null,
        selectedSubIsEmbedded: false,
        currentTimeSec: 0,
        durationSec: 0,
      };
    }
    const url = this.activeMediaUrl || this.getPropString('path');
    const timePosRaw = this.getPropString('time-pos');
    const currentTimeSec =
      timePosRaw !== null && Number.isFinite(Number(timePosRaw))
        ? Math.max(0, Number(timePosRaw))
        : this.lastPlaybackState.currentTime;

    let hasEmbeddedSubs = false;
    let embeddedSubStreamIndex = 0;
    let externalSubUrl: string | null = null;
    let selectedSubIsEmbedded = false;

    const rawTracks = this.getPropString('track-list') ?? this.lastEmittedRaw.get('track-list');
    if (rawTracks) {
      try {
        const parsed = JSON.parse(rawTracks) as Array<{
          type?: string;
          external?: boolean;
          selected?: boolean;
          codec?: string;
          title?: string;
          lang?: string;
          forced?: boolean;
          'external-filename'?: string;
        }>;
        if (Array.isArray(parsed)) {
          const embeddedSubs = parsed.filter((t) => t.type === 'sub' && !t.external);
          const textIdx = pickBestReferenceEmbeddedSubIndex(embeddedSubs);
          if (textIdx >= 0) {
            hasEmbeddedSubs = true;
            embeddedSubStreamIndex = textIdx;
          }

          const selectedSub = parsed.find((t) => t.type === 'sub' && t.selected);
          if (selectedSub) {
            if (selectedSub.external) {
              externalSubUrl =
                (typeof selectedSub['external-filename'] === 'string' &&
                  selectedSub['external-filename'].trim()) ||
                this.activeExternalSubUrl;
            } else {
              selectedSubIsEmbedded = true;
            }
          } else {
            const anyExternal = parsed.find((t) => t.type === 'sub' && t.external);
            if (anyExternal && typeof anyExternal['external-filename'] === 'string') {
              externalSubUrl = anyExternal['external-filename'].trim() || this.activeExternalSubUrl;
            }
          }
        }
      } catch {
        // Ignore malformed track list
      }
    }

    if (!externalSubUrl && !selectedSubIsEmbedded && this.activeExternalSubUrl) {
      externalSubUrl = this.activeExternalSubUrl;
    }

    return {
      mediaUrl: url,
      hasEmbeddedSubs,
      embeddedSubStreamIndex,
      externalSubUrl,
      selectedSubIsEmbedded,
      currentTimeSec,
      durationSec: this.lastPlaybackState.duration,
    };
  }

  handleShellMessage(rawMessage: string): void {
    let msg: { id?: number; type?: number; args?: unknown[] };
    try {
      msg = JSON.parse(rawMessage) as { id?: number; type?: number; args?: unknown[] };
    } catch {
      return;
    }

    // Type 3: INIT handshake from Stremio Web
    if (msg.type === 3) {
      this.diag(
        'shell',
        'info',
        'ShellTransport INIT handshake received from Stremio Web',
        `id=${msg.id ?? 0} mpv=${this.mpvVersion ?? 'n/a'}`,
      );
      const properties: Array<[number, string, number, string]> = [
        [0, 'shellVersion', 0, '5.0.0-enhanced'],
        [1, 'streamingServerUrl', 0, 'http://127.0.0.1:11470'],
        [2, 'nativeAssSubtitles', 0, 'true'],
        [3, 'audioPassthrough', 0, 'true'],
        [4, 'gpuVideoProcessing', 0, 'true'],
      ];
      this.callbacks.sendShellMessage(
        JSON.stringify({
          id: msg.id ?? 0,
          type: 3,
          data: {
            transport: {
              properties,
            },
          },
        }),
      );
      if (this.mpvVersion) {
        this.emitShellSignal('mpv-prop-change', {
          name: 'mpv-version',
          data: this.mpvVersion,
        });
      }
      if (this.ffmpegVersion) {
        this.emitShellSignal('mpv-prop-change', {
          name: 'ffmpeg-version',
          data: this.ffmpegVersion,
        });
      }
      return;
    }

    // Type 6: INVOKE_METHOD
    if (msg.type !== 6 || !Array.isArray(msg.args) || msg.args.length === 0) return;

    const method = String(msg.args[0]);
    const payload = msg.args[1];

    switch (method) {
      case 'mpv-observe-prop': {
        if (typeof payload === 'string' && payload.length > 0) {
          if (!isAllowedShellObserveProperty(payload)) {
            const key = `observe:${payload}`;
            if (!this.loggedBlockedProps.has(key)) {
              this.loggedBlockedProps.add(key);
              this.diag('shell', 'debug', `Blocked disallowed mpv-observe-prop: ${payload} (further occurrences suppressed)`);
            }
            break;
          }
          this.observedProps.add(payload);
          if (payload === 'mpv-version' && this.mpvVersion) {
            this.lastEmittedRaw.set(payload, this.mpvVersion);
            this.emitShellSignal('mpv-prop-change', {
              name: 'mpv-version',
              data: this.mpvVersion,
            });
            break;
          }
          const raw = this.getPropString(payload);
          if (raw !== null) {
            const safeRaw = this.sanitizeObservedPropertyRaw(payload, raw);
            this.lastEmittedRaw.set(payload, safeRaw);
            this.emitShellSignal('mpv-prop-change', {
              name: payload,
              data: parseMpvPropertyValue(payload, safeRaw),
            });
          }
        }
        break;
      }

      case 'mpv-set-prop': {
        if (this.isLocalFilePlayback) break;
        if (!Array.isArray(payload) || payload.length < 2) break;
        const propName = String(payload[0]);
        const propVal = payload[1];

        // Enforce strict allowlist so remote web JS / plugins cannot set dangerous libmpv
        // properties like `log-file`, `stream-record`, `script`, `input-ipc-server`, or `vo`.
        if (!isAllowedShellMpvProperty(propName)) {
          const key = `set:${propName}`;
          if (!this.loggedBlockedProps.has(key)) {
            this.loggedBlockedProps.add(key);
            this.diag('shell', 'debug', `Blocked disallowed mpv-set-prop: ${propName} (further occurrences suppressed)`);
          }
          break;
        }

        if (propName === 'sub-ass-override') {
          this.assStylingActive = propVal === 'no';
        }

        // Fast non-blocking keyframe scrub when Stremio Web drags/clicks the timeline (`time-pos`)
        // during active playback; before the file finishes loading, let mpv set `time-pos` directly.
        if (propName === 'time-pos' && this.hasActiveFile && this.videoReadyEmitted) {
          const target = Number(propVal);
          if (Number.isFinite(target) && target >= 0) {
            this.seekCoalescer.schedule(target);
            this.lastEmittedRaw.set('time-pos', target.toFixed(3));
            this.emitShellSignal('mpv-prop-change', {
              name: 'time-pos',
              data: target,
            });
          }
          break;
        }

        const formattedVal = formatMpvPropertyArg(propVal);
        // Protect a freshly loaded Enhanced retimed VTT track from Stremio Web's async `sid=no` echo
        // when we clear Stremio's non-preferred embedded track selection right before/during handoff.
        if (
          propName === 'sid' &&
          this.retimedSubTrackId !== null &&
          Date.now() - this.retimedSubLoadedAt < 2500 &&
          (formattedVal === 'no' || formattedVal === 'false' || formattedVal === '')
        ) {
          this.diag('shell', 'debug', 'Ignored stale sid=no echo while retimed subtitle is active');
          break;
        }
        // Protect a freshly selected embedded track from Stremio Web's stale `sid=no` startup
        // reset that fires ~30ms after `mpv-event-video-ready`.
        const isStaleStartupSidClear =
          propName === 'sid' &&
          typeof this.lastSelectedSid === 'number' &&
          this.lastSelectedSid > 0 &&
          (formattedVal === 'no' || formattedVal === 'false' || formattedVal === '') &&
          Date.now() - this.lastNumericSidSelectedAt < 500 &&
          (this.videoReadyAt === 0 || Date.now() - this.videoReadyAt < 1000);
        if (isStaleStartupSidClear) {
          this.diag(
            'shell',
            'debug',
            `Ignored stale startup sid=no reset right after sid=${this.lastSelectedSid}`,
          );
          this.emitShellSignal('mpv-prop-change', {
            name: 'sid',
            data: this.lastSelectedSid,
          });
          break;
        }
        // Prevent Stremio Web's default subtitle theme from clobbering the user's chosen preset & bundled font
        let setRc = 0;
        if (
          this.activeStylePreset !== 'default' &&
          MpvController.PRESET_GUARDED_PROPS.has(propName)
        ) {
          this.applyActiveSubtitlePresetProps();
        } else if (propName === 'sub-scale' && this.assStylingActive && Number(propVal) === 1) {
          // Preserve user's ASS font scaling slider when Stremio resets sub-scale to 1 for ASS
          setRc = this.setPropString('sub-scale', (this.assFontSizePercent / 100).toFixed(2));
        } else {
          setRc = this.setPropString(propName, formattedVal);
        }

        if (propName === 'sid' && setRc >= 0) {
          const shouldResetDelay = shouldResetSubDelayOnSidChange({
            prevSid: this.lastSelectedSid,
            nextSidRaw: formattedVal,
            trackList: this.getParsedTrackList(),
            retimedSubTrackId: this.retimedSubTrackId,
            hasExternalSubLoadedInMpv: Boolean(this.activeExternalSubUrl || this.retimedSubTrackId !== null),
          });
          const parsedSid = parseMpvPropertyValue('sid', formattedVal);
          this.lastSelectedSid =
            typeof parsedSid === 'number' || typeof parsedSid === 'string' || parsedSid === false
              ? parsedSid
              : null;
          if (typeof parsedSid === 'number' && parsedSid > 0) {
            this.lastNumericSidSelectedAt = Date.now();
          }
          if (shouldResetDelay) {
            this.resetSubDelayToZero(`sid=${formattedVal}`);
          }
        }

        if (
          setRc < 0 ||
          propName === 'pause' ||
          propName === 'sid' ||
          propName === 'sub-delay' ||
          propName === 'aid' ||
          propName === 'vid' ||
          propName === 'hwdec' ||
          (propName === 'time-pos' && !this.videoReadyEmitted)
        ) {
          this.diag(
            'shell',
            setRc < 0 ? 'warn' : 'debug',
            `mpv-set-prop ${propName}=${formattedVal} (rc=${setRc})`,
          );
        }

        // Immediately reflect back if observed
        if (this.observedProps.has(propName)) {
          const updated = this.getPropString(propName);
          if (updated !== null && updated !== this.lastEmittedRaw.get(propName)) {
            this.lastEmittedRaw.set(propName, updated);
            this.emitShellSignal('mpv-prop-change', {
              name: propName,
              data: parseMpvPropertyValue(propName, updated),
            });
          }
        }
        break;
      }

      case 'mpv-command': {
        if (!Array.isArray(payload) || payload.length === 0) break;
        const cmdArgs = payload.map((item) => formatMpvPropertyArg(item));
        const cmdCheck = validateShellMpvCommand(cmdArgs);
        if (!cmdCheck.ok) {
          this.diag('shell', 'warn', `Blocked disallowed mpv-command: ${cmdCheck.reason ?? cmdArgs[0]}`);
          break;
        }
        const cmdName = cmdArgs[0];
        if (this.isLocalFilePlayback && cmdName !== 'loadfile') {
          break;
        }

        if (cmdName === 'loadfile') {
          const rawUrl = cmdArgs[1] || undefined;
          // Immediately abort OTHER background subtitle probes / pre-warms while keeping any
          // in-flight prewarm for the exact URL that is about to play!
          this.callbacks.onPlaybackStarting?.(rawUrl);

          this.seekCoalescer.cancel();
          this.stopFastSeekPolling();
          this.isLocalFilePlayback = false;
          this.pendingLocalSubtitlePaths = [];
          this.loadId++;
          this.loadStartedAt = Date.now();
          this.fileLoadedAt = 0;
          this.firstFrameEmitted = false;
          this.seekStartedAt = 0;
          this.rebufferStartedAt = 0;
          this.usedDirectCdnUrl = false;
          this.videoReadyEmitted = false;
          this.hasActiveFile = true;
          this.supersededPlaylistEntryId =
            this.lastSeenPlaylistEntryId > 0 ? this.lastSeenPlaylistEntryId : null;
          this.awaitingStartFile = true;
          this.activePlaylistEntryId = null;
          this.lastEmittedRaw.clear();
          this.lastSelectedSid = null;
          this.resetCachedFileMeta();
          this.resetSubDelayToZero('loadfile');
          this.setPropString('speed', '1');

          const startOffsetSec = extractStartOffsetFromLoadArgs(cmdArgs.slice(2));
          // Route remote HTTP(S) Debrid/TorBox streams through LocalStreamProxy (single-shot 302 resolve,
          // IPv4 keep-alive, parallel Head+Tail MKV Cues prefetch, and continuous sequential streaming)
          let prewarmHit: boolean | undefined;
          if (rawUrl) {
            this.activeRawUrl = rawUrl;
            this.activeLoadArgs = [...cmdArgs];
            this.activeExternalSubUrl = null;
            this.retimedSubTrackId = null;
            this.retimedSubLoadedAt = 0;
            this.retriedDirectFallback = false;
            if (/\/hlsv2\//i.test(rawUrl)) {
              this.streamMode = 'hlsv2';
            } else if (/^http:\/\/(?:127\.0\.0\.1|localhost):11470\//i.test(rawUrl)) {
              this.streamMode = 'local-torrent';
            } else if (this.callbacks.wrapStreamUrl) {
              const wrapped = this.callbacks.wrapStreamUrl(rawUrl, {
                hasStartOffset: Boolean(startOffsetSec && startOffsetSec > 0),
              });
              cmdArgs[1] = wrapped.url;
              prewarmHit = wrapped.prewarmHit;
              if (wrapped.proxied) {
                this.streamMode = 'direct-proxy';
                this.usedDirectCdnUrl = true;
              } else {
                this.streamMode = 'direct';
              }
            } else {
              const directUrl = this.callbacks.resolveCachedUrl?.(rawUrl);
              if (directUrl && directUrl !== rawUrl) {
                cmdArgs[1] = directUrl;
                this.usedDirectCdnUrl = true;
              }
              this.streamMode = 'direct';
            }
            this.activeMediaUrl = cmdArgs[1];
          }

          const mediaLabel = extractMediaLabelFromUrl(rawUrl);
          this.callbacks.onLoadTiming?.({
            type: 'start',
            loadId: this.loadId,
            label: mediaLabel,
            mode: this.streamMode ?? 'unknown',
            prewarmHit,
            startOffsetSec,
          });
          this.diag(
            'perf',
            'info',
            `Load #${this.loadId} started: ${mediaLabel} [${this.streamMode ?? 'unknown'}${prewarmHit !== undefined ? `, ${prewarmHit ? 'warm' : 'cold'}` : ''}${startOffsetSec ? `, start=+${Math.round(startOffsetSec)}s` : ''}]`,
          );

          this.diag(
            'shell',
            'info',
            `mpv-command loadfile #${this.loadId} (mode=${this.streamMode ?? 'unknown'})`,
            `raw=${rawUrl ?? 'none'} -> target=${cmdArgs[1] ?? 'none'} extraArgs=${JSON.stringify(cmdArgs.slice(2))}`,
          );

          this.emitShellSignal('mpv-event-video-ready', {
            loadId: this.loadId,
            ready: false,
          });
          this.startFastStartupPolling();
        } else if (cmdName === 'sub-add') {
          if (cmdArgs[1] && /^https?:\/\//i.test(cmdArgs[1])) {
            this.activeExternalSubUrl = cmdArgs[1];
          }
          this.diag('shell', 'debug', `mpv-command sub-add`, cmdArgs[1] ?? '');
        } else if (cmdName === 'seek') {
          // Force fast keyframe-aligned seeking unless caller explicitly asked for exact
          if (cmdArgs.length >= 2) {
            const flags = cmdArgs[2] ?? 'relative';
            if (!flags.includes('exact') && !flags.includes('keyframes')) {
              cmdArgs[2] = `${flags}+keyframes`;
            }
          }
          this.seekStartedAt = Date.now();
          this.diag('shell', 'debug', `mpv-command seek ${cmdArgs.slice(1).join(' ')}`);
          this.startFastSeekPolling();
        } else if (cmdName === 'stop') {
          this.diag('shell', 'info', 'mpv-command stop');
          this.seekCoalescer.cancel();
          this.stopFastStartupPolling();
          this.stopFastSeekPolling();
          this.callbacks.onPlaybackStopped?.();
          this.activeMediaUrl = null;
          this.activeRawUrl = null;
          this.activeLoadArgs = null;
          this.activePlaylistEntryId = null;
          this.awaitingStartFile = false;
          this.pendingLocalSubtitlePaths = [];
          this.activeExternalSubUrl = null;
          this.retimedSubTrackId = null;
          this.retimedSubLoadedAt = 0;
          this.lastSelectedSid = null;
          this.retriedDirectFallback = false;
          this.hasActiveFile = false;
          this.isLocalFilePlayback = false;
          this.videoReadyEmitted = false;
          this.lastEmittedRaw.clear();
          this.resetCachedFileMeta();
          this.resetSubDelayToZero('stop');
          this.setPropString('speed', '1');
          this.publishPlaybackState({
            active: false,
            playing: false,
            paused: true,
            buffering: false,
            currentTime: 0,
            duration: 0,
            speed: 1,
            chapters: [],
            isLocalFile: false,
          });
        } else {
          this.diag('shell', 'debug', `mpv-command ${cmdName}`, cmdArgs.slice(1).join(' '));
        }

        // `loadfile` and `stop` are already non-blocking in libmpv's playlist engine and MUST
        // run synchronously so subsequent `mpv-set-prop` calls execute in exact order.
        // Only mid-playback `seek` and `sub-add` use `mpv_command_async`.
        if (cmdName === 'seek' || cmdName === 'sub-add') {
          const rc = this.runCommandAsync(cmdArgs);
          if (rc < 0) {
            this.diag('mpv', 'warn', `mpv_command_async(${cmdName}) returned rc=${rc}`);
          }
        } else {
          let finalLoadRc = this.runCommand(cmdArgs);
          if (cmdName === 'loadfile') {
            this.diag(
              'mpv',
              finalLoadRc < 0 ? 'error' : 'info',
              `mpv_command(loadfile) returned rc=${finalLoadRc} (mode=${this.streamMode ?? 'unknown'})`,
            );
          } else if (finalLoadRc < 0) {
            this.diag('mpv', 'warn', `mpv_command(${cmdName}) returned rc=${finalLoadRc}`);
          }
          if (
            cmdName === 'loadfile' &&
            finalLoadRc < 0 &&
            this.streamMode === 'direct-proxy' &&
            !this.retriedDirectFallback &&
            this.activeRawUrl &&
            this.activeLoadArgs
          ) {
            console.warn(
              `[StremioEnhanced] libmpv loadfile failed via proxy (rc=${finalLoadRc}); retrying direct URL`,
            );
            this.retriedDirectFallback = true;
            this.streamMode = 'direct';
            this.usedDirectCdnUrl = false;
            const retryArgs = [...this.activeLoadArgs];
            retryArgs[1] = this.activeRawUrl;
            this.activeMediaUrl = this.activeRawUrl;
            finalLoadRc = this.runCommand(retryArgs);
            this.diag(
              'mpv',
              finalLoadRc < 0 ? 'error' : 'warn',
              `Direct URL fallback loadfile returned rc=${finalLoadRc}`,
              this.activeRawUrl,
            );
          }
          if (cmdName === 'loadfile' && finalLoadRc < 0) {
            this.handleImmediateLoadFailure(finalLoadRc);
          }
        }
        if (cmdName === 'loadfile' || cmdName === 'sub-add') {
          this.applyActiveSubtitlePresetProps();
        }
        break;
      }

      case 'mpv-set-gpu-video-processing': {
        const useGpu = Boolean(payload) && this.hardwareDecoding;
        this.setPropString('hwdec', useGpu ? 'd3d11va' : this.hardwareDecoding ? 'auto' : 'no');
        break;
      }

      case 'win-set-visibility': {
        if (payload && typeof payload === 'object') {
          this.callbacks.onWindowVisibilityRequest(payload as { fullscreen?: boolean });
        }
        break;
      }

      case 'win-set-interface-scale': {
        const scale = Number(payload);
        if (Number.isFinite(scale) && scale > 0.25 && scale <= 4) {
          this.callbacks.onInterfaceScaleRequest(scale);
        }
        break;
      }

      case 'quit': {
        this.callbacks.onQuitRequest();
        break;
      }

      default:
        break;
    }
  }

  private startFastStartupPolling(): void {
    this.stopFastStartupPolling();
    const startedAt = Date.now();
    this.startupPollTimer = setInterval(() => {
      if (!this.hasActiveFile || this.videoReadyEmitted || Date.now() - startedAt > 12_000) {
        this.stopFastStartupPolling();
        return;
      }
      this.drainEvents();
      this.checkAndEmitVideoReady();
    }, 20);
  }

  private stopFastStartupPolling(): void {
    if (this.startupPollTimer) {
      clearInterval(this.startupPollTimer);
      this.startupPollTimer = null;
    }
  }

  /**
   * Temporarily polls at 25 ms right after a scrub/seek so Stremio Web's timeline and
   * buffering spinner clear the millisecond libmpv finishes decoding the target keyframe.
   */
  private startFastSeekPolling(): void {
    this.stopFastSeekPolling();
    const startedAt = Date.now();
    this.fastSeekPollTimer = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      if (!this.hasActiveFile || elapsed > 1500) {
        this.stopFastSeekPolling();
        return;
      }
      this.drainEvents();
      this.pollObservedProperties(false);
      if (elapsed >= 120) {
        const seeking = this.lastEmittedRaw.get('seeking');
        const buffering = this.lastEmittedRaw.get('paused-for-cache');
        if (seeking !== 'yes' && seeking !== 'true' && buffering !== 'yes' && buffering !== 'true') {
          this.stopFastSeekPolling();
        }
      }
    }, 25);
  }

  private stopFastSeekPolling(): void {
    if (this.fastSeekPollTimer) {
      clearInterval(this.fastSeekPollTimer);
      this.fastSeekPollTimer = null;
    }
  }

  private startEventLoop(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      try {
        this.drainEvents();
        this.pollObservedProperties(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.diag('mpv', 'error', `Event loop tick threw: ${msg}`);
      }
    }, 125);
  }

  private sanitizeObservedPropertyRaw(prop: string, raw: string): string {
    if (prop === 'path') {
      if (PROXY_PATH_TOKEN_RE.test(raw)) {
        return this.activeRawUrl ?? raw.replace(PROXY_PATH_TOKEN_RE, '$1[redacted]$2');
      }
      if (this.isLocalFilePlayback || /^[a-z]:[\\/]|^\\\\|^\//i.test(raw)) {
        return '[local-file]';
      }
    }
    return raw;
  }

  private handleImmediateLoadFailure(errorCode: number): void {
    this.stopFastStartupPolling();
    this.stopFastSeekPolling();
    this.hasActiveFile = false;
    this.videoReadyEmitted = false;
    this.activePlaylistEntryId = null;
    this.pendingLocalSubtitlePaths = [];
    this.callbacks.onPlaybackStopped?.();
    this.emitShellSignal('mpv-event-ended', {
      reason: 'error',
      error: `mpv error ${errorCode}`,
    });
    this.publishPlaybackState(
      {
        active: false,
        playing: false,
        paused: true,
        buffering: false,
        currentTime: 0,
        duration: 0,
        chapters: [],
      },
      true,
    );
  }

  private drainEvents(): void {
    if (!this.bindings || !this.ctx) return;
    const {
      koffi,
      mpv_wait_event,
      eventStruct,
      startFileStruct,
      endFileStruct,
      logMessageStruct,
      propertyStruct,
      strPtrStruct,
    } = this.bindings;

    let nonLogEvents = 0;
    let logEvents = 0;
    let propEvents = 0;
    while (this.ctx && nonLogEvents < 128 && logEvents < 512 && propEvents < 512) {
      let ev: { event_id: number; error: number; data: unknown } | null = null;
      try {
        const evPtr = mpv_wait_event(this.ctx, 0);
        if (!evPtr) break;
        ev = koffi.decode(evPtr, eventStruct as never) as {
          event_id: number;
          error: number;
          data: unknown;
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.diag('mpv', 'error', `mpv_wait_event/decode failed: ${msg}`);
        break;
      }
      if (!ev || ev.event_id === 0) break;

      if (ev.event_id === MPV_EVENT_PROPERTY_CHANGE) {
        propEvents++;
        if (ev.data) {
          try {
            const prop = koffi.decode(ev.data, propertyStruct as never) as {
              name?: string | null;
              format: number;
              data: unknown;
            };
            const propName = prop?.name ? String(prop.name) : '';
            if (propName) {
              let val: string | null = null;
              if (prop.format === MPV_FORMAT_STRING && prop.data) {
                const boxed = koffi.decode(prop.data, strPtrStruct as never) as {
                  value?: string | null;
                };
                if (typeof boxed?.value === 'string') {
                  val = boxed.value;
                }
              } else if (prop.format === MPV_FORMAT_NONE) {
                val = null;
              }
              this.propCache.set(propName, val);
            }
          } catch {
            // Ignore property decode error
          }
        }
        continue;
      }

      if (ev.event_id === MPV_EVENT_SHUTDOWN) {
        this.diag('mpv', 'warn', 'Received MPV_EVENT_SHUTDOWN from libmpv; stopping event polling');
        this.stopFastStartupPolling();
        this.stopFastSeekPolling();
        if (this.pollTimer) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
        }
        this.hasActiveFile = false;
        this.videoReadyEmitted = false;
        break;
      }

      if (ev.event_id === MPV_EVENT_LOG_MESSAGE) {
        logEvents++;
        if (ev.data && logEvents <= 256) {
          try {
            const lm = koffi.decode(ev.data, logMessageStruct as never) as {
              prefix?: string | null;
              level?: string | null;
              text?: string | null;
            };
            const rawLevel = String(lm.level ?? '').trim().toLowerCase();
            const prefix = String(lm.prefix ?? 'mpv').trim();
            const text = String(lm.text ?? '').replace(/\r?\n$/, '').trim();
            if (text) {
              let mapped: 'error' | 'warn' | 'info' | 'debug' | null = null;
              if (rawLevel === 'fatal' || rawLevel === 'error') mapped = 'error';
              else if (rawLevel === 'warn') mapped = 'warn';
              else if (rawLevel === 'info') mapped = 'info';
              else if (
                this.verboseLogging &&
                /^(cplayer|ffmpeg|stream|lavf|vo|hwdec|vd|ad|demux|mkv|http|tls|tcp|cache)$/i.test(
                  prefix,
                )
              ) {
                mapped = 'debug';
              }
              if (mapped) {
                this.diag('mpv', mapped, `[${prefix}] ${text}`);
              }
            }
          } catch {
            // Ignore log decode error
          }
        }
        continue;
      }

      nonLogEvents++;

      if (ev.event_id === MPV_EVENT_START_FILE) {
        this.hasActiveFile = true;
        let parsedEntryId: number | null = null;
        if (ev.data) {
          try {
            const sf = koffi.decode(ev.data, startFileStruct as never) as {
              playlist_entry_id: number | bigint;
            };
            const entryId = Number(sf.playlist_entry_id);
            if (Number.isFinite(entryId) && entryId > 0) {
              parsedEntryId = entryId;
            }
          } catch {
            // Ignore decode error
          }
        }
        if (parsedEntryId !== null) {
          if (parsedEntryId > this.lastSeenPlaylistEntryId) {
            this.lastSeenPlaylistEntryId = parsedEntryId;
            this.awaitingStartFile = false;
            this.supersededPlaylistEntryId = null;
          }
          this.activePlaylistEntryId = parsedEntryId;
        } else {
          this.awaitingStartFile = false;
          this.supersededPlaylistEntryId = null;
        }
        const startFileDelta = this.loadStartedAt > 0 ? Math.max(0, Date.now() - this.loadStartedAt) : 0;
        this.callbacks.onLoadTiming?.({
          type: 'phase',
          loadId: this.loadId,
          phaseName: 'mpv-start-file',
          durationMs: startFileDelta,
          detail: `entryId=${this.activePlaylistEntryId ?? 'n/a'} mode=${this.streamMode ?? 'unknown'}`,
        });
        this.diag(
          'mpv',
          'info',
          `MPV_EVENT_START_FILE (entryId=${this.activePlaylistEntryId ?? 'n/a'}, mode=${this.streamMode ?? 'unknown'}, +${startFileDelta}ms)`,
        );
      } else if (ev.event_id === MPV_EVENT_SEEK) {
        if (this.firstFrameEmitted) {
          this.seekStartedAt = Date.now();
        }
      } else if (
        ev.event_id === MPV_EVENT_FILE_LOADED ||
        ev.event_id === MPV_EVENT_VIDEO_RECONFIG ||
        ev.event_id === MPV_EVENT_PLAYBACK_RESTART
      ) {
        if (ev.event_id === MPV_EVENT_FILE_LOADED) {
          this.fileLoadedAt = Date.now();
          const fileLoadedMs =
            this.loadStartedAt > 0 ? Math.max(0, this.fileLoadedAt - this.loadStartedAt) : 0;
          this.applyActiveSubtitlePresetProps();
          if (this.pendingLocalSubtitlePaths.length > 0) {
            const queuedSubs = this.pendingLocalSubtitlePaths.splice(0);
            for (const subPath of queuedSubs) {
              this.runCommand(['sub-add', subPath, 'select']);
            }
          }
          const fmt = this.getPropString('file-format') ?? 'n/a';
          const vcodec = this.getPropString('video-codec') ?? 'n/a';
          const acodec = this.getPropString('audio-codec-name') ?? 'n/a';
          const dur = this.getPropString('duration') ?? 'n/a';
          const hwdec = this.getPropString('hwdec-current') ?? 'n/a';
          this.callbacks.onLoadTiming?.({
            type: 'file-loaded',
            loadId: this.loadId,
            durationMs: fileLoadedMs,
            detail: `${fmt} / ${vcodec} / ${acodec} / hwdec=${hwdec}`,
          });
          this.diag(
            'mpv',
            'info',
            `MPV_EVENT_FILE_LOADED (+${fileLoadedMs}ms)`,
            `fmt=${fmt} vcodec=${vcodec} acodec=${acodec} dur=${dur} hwdec=${hwdec}`,
          );
        } else if (ev.event_id === MPV_EVENT_PLAYBACK_RESTART) {
          const now = Date.now();
          if (!this.firstFrameEmitted && this.loadStartedAt > 0) {
            this.firstFrameEmitted = true;
            const totalFirstFrameMs = Math.max(0, now - this.loadStartedAt);
            const decodeDeltaMs =
              this.fileLoadedAt > 0 ? Math.max(0, now - this.fileLoadedAt) : totalFirstFrameMs;
            const fileLoadedMs =
              this.fileLoadedAt > 0 ? Math.max(0, this.fileLoadedAt - this.loadStartedAt) : totalFirstFrameMs;
            this.callbacks.onLoadTiming?.({
              type: 'first-frame',
              loadId: this.loadId,
              durationMs: totalFirstFrameMs,
              detail: `decode/seek=${decodeDeltaMs}ms hwdec=${this.getPropString('hwdec-current') ?? 'n/a'} vo=${this.getPropString('vo-configured') ?? 'n/a'}`,
            });
            this.diag(
              'perf',
              'info',
              `Load #${this.loadId} FIRST FRAME ready in ${totalFirstFrameMs}ms (fileLoaded=${fileLoadedMs}ms + decode/seek=${decodeDeltaMs}ms)`,
              `mode=${this.streamMode ?? 'unknown'} hwdec=${this.getPropString('hwdec-current') ?? 'n/a'} vo=${this.getPropString('vo-configured') ?? 'n/a'}`,
            );
          } else if (this.seekStartedAt > 0) {
            const seekMs = Math.max(0, now - this.seekStartedAt);
            this.seekStartedAt = 0;
            const pos = this.getPropString('time-pos') ?? 'n/a';
            this.diag(
              'perf',
              seekMs >= 1500 ? 'warn' : 'info',
              `Seek completed in ${seekMs}ms -> t=${pos}s`,
            );
          }
        }
        this.checkAndEmitVideoReady();
      } else if (ev.event_id === MPV_EVENT_END_FILE) {
        let reason = 'eof';
        let errorCode = 0;
        let eventPlaylistEntryId: number | null = null;
        if (ev.data) {
          try {
            const ef = koffi.decode(ev.data, endFileStruct as never) as {
              reason: number;
              error: number;
              playlist_entry_id?: number | bigint;
            };
            reason = END_FILE_REASONS[ef.reason] ?? 'other';
            errorCode = ef.error;
            if (ef.playlist_entry_id !== undefined) {
              const parsedId = Number(ef.playlist_entry_id);
              if (Number.isFinite(parsedId) && parsedId > 0) {
                eventPlaylistEntryId = parsedId;
              }
            }
          } catch {
            // Ignore decode error
          }
        }

        const action = evaluateEndFileDecision({
          reason,
          eventPlaylistEntryId,
          activePlaylistEntryId: this.activePlaylistEntryId,
          supersededPlaylistEntryId: this.supersededPlaylistEntryId,
          awaitingStartFile: this.awaitingStartFile,
          hasActiveFile: this.hasActiveFile,
          videoReadyEmitted: this.videoReadyEmitted,
          streamMode: this.streamMode,
          retriedDirectFallback: this.retriedDirectFallback,
          hasRawFallback: Boolean(this.activeRawUrl && this.activeLoadArgs),
        });

        this.diag(
          'mpv',
          reason === 'error' ? 'error' : action === 'ignore' ? 'debug' : 'info',
          `MPV_EVENT_END_FILE reason=${reason} err=${errorCode} action=${action}`,
          `evEntry=${eventPlaylistEntryId ?? 'n/a'} activeEntry=${this.activePlaylistEntryId ?? 'n/a'} ready=${this.videoReadyEmitted} mode=${this.streamMode ?? 'none'}`,
        );

        if (action === 'ignore') {
          continue;
        }

        if (action === 'retry-direct' && this.activeRawUrl && this.activeLoadArgs) {
          console.warn(
            `[StremioEnhanced] LocalStreamProxy playback ended early (reason=${reason}, err=${errorCode}); retrying direct URL`,
          );
          this.retriedDirectFallback = true;
          this.streamMode = 'direct';
          this.usedDirectCdnUrl = false;
          const retryArgs = [...this.activeLoadArgs];
          retryArgs[1] = this.activeRawUrl;
          this.activeMediaUrl = this.activeRawUrl;
          this.supersededPlaylistEntryId =
            this.lastSeenPlaylistEntryId > 0 ? this.lastSeenPlaylistEntryId : null;
          this.awaitingStartFile = true;
          this.activePlaylistEntryId = null;
          this.videoReadyEmitted = false;
          this.hasActiveFile = true;
          const retryRc = this.runCommand(retryArgs);
          this.diag(
            'mpv',
            retryRc < 0 ? 'error' : 'warn',
            `Retrying raw direct URL after proxy early end (rc=${retryRc})`,
            this.activeRawUrl,
          );
          if (retryRc < 0) {
            this.handleImmediateLoadFailure(retryRc);
          } else {
            this.startFastStartupPolling();
          }
          continue;
        }

        if (reason === 'error') {
          console.warn(
            `[StremioEnhanced] libmpv playback ended with error (code=${errorCode}, mode=${this.streamMode ?? 'unknown'})`,
          );
        }

        if (reason === 'error' || !this.firstFrameEmitted) {
          const elapsed = this.loadStartedAt > 0 ? Math.max(0, Date.now() - this.loadStartedAt) : 0;
          this.callbacks.onLoadTiming?.({
            type: 'ended',
            loadId: this.loadId,
            durationMs: elapsed,
            status: reason === 'error' ? 'failed' : 'aborted',
            error: errorCode < 0 ? `mpv error ${errorCode}` : reason,
          });
        }

        const wasLocal = this.isLocalFilePlayback;
        this.hasActiveFile = false;
        this.isLocalFilePlayback = false;
        this.videoReadyEmitted = false;
        this.awaitingStartFile = false;
        this.supersededPlaylistEntryId = null;
        this.activePlaylistEntryId = null;
        this.pendingLocalSubtitlePaths = [];
        this.diag(
          'shell',
          reason === 'error' ? 'error' : 'info',
          `Emit mpv-event-ended (reason=${reason}, error=${errorCode < 0 ? `mpv error ${errorCode}` : 'null'})`,
        );
        if (!wasLocal) {
          this.emitShellSignal('mpv-event-ended', {
            reason,
            error: errorCode < 0 ? `mpv error ${errorCode}` : null,
          });
        }
        this.publishPlaybackState({
          active: false,
          playing: false,
          paused: true,
          buffering: false,
          currentTime: 0,
          duration: 0,
          chapters: [],
          isLocalFile: false,
        });
      }
    }
  }

  private checkAndEmitVideoReady(): void {
    if (!this.hasActiveFile || this.videoReadyEmitted) return;
    const videoParamsRaw = this.getPropString('video-params');
    const durationRaw = this.getPropString('duration');
    if (videoParamsRaw && durationRaw && Number(durationRaw) > 0) {
      this.videoReadyEmitted = true;
      this.videoReadyAt = Date.now();
      this.hideHostOccluders();
      if (this.loadStartedAt > 0) {
        this.lastLoadMs = Date.now() - this.loadStartedAt;
      }
      this.diag(
        'shell',
        'info',
        `Emit mpv-event-video-ready (loadId=${this.loadId}, loadMs=${this.lastLoadMs ?? 0})`,
        `hwdec=${this.getPropString('hwdec-current') ?? 'n/a'} vo=${this.getPropString('vo-configured') ?? 'n/a'}`,
      );
      this.emitShellSignal('mpv-event-video-ready', {
        loadId: this.loadId,
        ready: true,
      });
      if (this.assStylingActive && this.assFontSizePercent !== 100) {
        this.setPropString('sub-scale', (this.assFontSizePercent / 100).toFixed(2));
      }
    }
  }

  private resetCachedFileMeta(): void {
    this.cachedChaptersRaw = null;
    this.cachedChapters = [];
    this.cachedVideoParamsRaw = null;
    this.cachedWidth = undefined;
    this.cachedHeight = undefined;
    this.cachedVideoCodec = undefined;
    this.cachedAudioCodec = undefined;
    this.cachedHwdec = undefined;
    this.cachedMediaMetaTracksRaw = null;
    this.cachedAudioTracks = [];
    this.cachedSubTracks = [];
    this.learnedTracksForUrl = null;
    this.lastNumericSidSelectedAt = 0;
    this.videoReadyAt = 0;
    for (const key of [
      'time-pos',
      'duration',
      'video-params',
      'track-list',
      'chapter-list',
      'eof-reached',
      'paused-for-cache',
      'seeking',
      'file-format',
      'video-codec',
      'audio-codec-name',
      'path',
    ]) {
      this.propCache.delete(key);
    }
  }

  private pollObservedProperties(forceEmitPlayback: boolean): void {
    if (!this.ctx) return;

    // Avoid polling 15+ Koffi FFI string properties 8x/sec while idling on Home/Details
    if (!this.hasActiveFile && !forceEmitPlayback) return;

    for (const prop of this.observedProps) {
      if (prop === 'mpv-version' || prop === 'ffmpeg-version') continue;
      const raw = this.getPropString(prop);
      const safeRaw = raw !== null ? this.sanitizeObservedPropertyRaw(prop, raw) : null;
      const prev = this.lastEmittedRaw.get(prop);
      if (safeRaw !== prev) {
        this.lastEmittedRaw.set(prop, safeRaw);
        if (safeRaw !== null) {
          const parsedVal = parseMpvPropertyValue(prop, safeRaw);
          if (prop === 'sid') {
            this.lastSelectedSid =
              typeof parsedVal === 'number' || typeof parsedVal === 'string' || parsedVal === false
                ? parsedVal
                : null;
          }
          this.emitShellSignal('mpv-prop-change', {
            name: prop,
            data: parsedVal,
          });
        }
      }
    }

    if (this.hasActiveFile) {
      this.checkAndEmitVideoReady();
      const timeRaw = this.lastEmittedRaw.get('time-pos') ?? this.getPropString('time-pos');
      const durRaw = this.lastEmittedRaw.get('duration') ?? this.getPropString('duration');
      const pauseRaw = this.lastEmittedRaw.get('pause') ?? this.getPropString('pause');
      const cacheRaw =
        this.lastEmittedRaw.get('paused-for-cache') ?? this.getPropString('paused-for-cache');
      const chaptersRaw =
        this.lastEmittedRaw.get('chapter-list') ??
        (this.isLocalFilePlayback ? this.getPropString('chapter-list') : null);
      const vpRaw =
        this.lastEmittedRaw.get('video-params') ??
        (this.isLocalFilePlayback ? this.getPropString('video-params') : null);
      const tracksRaw =
        this.lastEmittedRaw.get('track-list') ??
        (this.isLocalFilePlayback ? this.getPropString('track-list') : null);
      const pathRaw =
        this.lastEmittedRaw.get('path') ?? (this.isLocalFilePlayback ? this.activeMediaUrl : null);

      const currentTime = timeRaw ? Number(timeRaw) : 0;
      const isPaused = pauseRaw === 'yes';
      const isBuffering = cacheRaw === 'yes';
      if (this.firstFrameEmitted && !isPaused) {
        if (isBuffering && this.rebufferStartedAt === 0) {
          this.rebufferStartedAt = Date.now();
        } else if (!isBuffering && this.rebufferStartedAt > 0) {
          const stallMs = Math.max(0, Date.now() - this.rebufferStartedAt);
          this.rebufferStartedAt = 0;
          if (stallMs >= 150) {
            this.diag(
              'perf',
              'warn',
              `Rebuffer stall lasted ${stallMs}ms at t=${currentTime.toFixed(1)}s`,
            );
          }
        }
      } else if (!isBuffering) {
        this.rebufferStartedAt = 0;
      }
      const duration = durRaw ? Number(durRaw) : 0;
      const paused = pauseRaw === 'yes' || pauseRaw === 'true';
      const buffering = cacheRaw === 'yes' || cacheRaw === 'true';

      if (chaptersRaw !== this.cachedChaptersRaw) {
        this.cachedChaptersRaw = chaptersRaw;
        this.cachedChapters = [];
        if (chaptersRaw) {
          try {
            const parsed = JSON.parse(chaptersRaw) as Array<{ title?: string; time?: number }>;
            if (Array.isArray(parsed)) {
              this.cachedChapters = parsed
                .filter((c) => typeof c.time === 'number' && Number.isFinite(c.time))
                .map((c) => ({ title: typeof c.title === 'string' ? c.title : '', time: c.time! }));
            }
          } catch {
            // Ignore malformed chapter list
          }
        }
      }

      if (vpRaw !== this.cachedVideoParamsRaw) {
        this.cachedVideoParamsRaw = vpRaw;
        this.cachedWidth = undefined;
        this.cachedHeight = undefined;
        if (vpRaw) {
          try {
            const vp = JSON.parse(vpRaw) as { w?: number; h?: number };
            if (typeof vp.w === 'number') this.cachedWidth = vp.w;
            if (typeof vp.h === 'number') this.cachedHeight = vp.h;
          } catch {
            // Ignore
          }
        }
        this.cachedVideoCodec = this.getPropString('video-codec') ?? undefined;
        this.cachedHwdec = this.getPropString('hwdec-current') ?? undefined;
      }

      if (tracksRaw !== this.cachedMediaMetaTracksRaw) {
        this.cachedMediaMetaTracksRaw = tracksRaw;
        this.cachedAudioTracks = [];
        this.cachedSubTracks = [];
        this.cachedAudioCodec = this.getPropString('audio-codec-name') ?? undefined;
        if (!this.cachedVideoCodec) {
          this.cachedVideoCodec = this.getPropString('video-codec') ?? undefined;
        }
        if (!this.cachedHwdec) {
          this.cachedHwdec = this.getPropString('hwdec-current') ?? undefined;
        }
        if (tracksRaw) {
          try {
            const parsedTracks = JSON.parse(tracksRaw);
            if (Array.isArray(parsedTracks)) {
              for (const rawEntry of parsedTracks) {
                if (!rawEntry || typeof rawEntry !== 'object') continue;
                const t = rawEntry as Record<string, unknown>;
                const id = typeof t.id === 'number' ? t.id : Number(t.id);
                if (!Number.isFinite(id)) continue;
                const rawType = t.type;
                if (rawType === 'audio' || rawType === 'sub') {
                  const rawLang = typeof t.lang === 'string' ? t.lang : undefined;
                  const rawTitle = typeof t.title === 'string' ? t.title : undefined;
                  const normLang =
                    rawType === 'sub'
                      ? normalizeSubtitleLanguageCode(rawLang, rawTitle)
                      : rawLang;
                  const trackInfo: MpvMediaTrack = {
                    id,
                    type: rawType,
                    lang: normLang && normLang !== 'und' ? normLang : rawLang,
                    title: rawTitle,
                    codec: typeof t.codec === 'string' ? t.codec : undefined,
                    selected: Boolean(t.selected),
                    external: Boolean(t.external),
                  };
                  if (
                    rawType === 'sub' &&
                    Boolean(t.external) &&
                    this.retimedSubTrackId === null &&
                    this.activeExternalSubUrl &&
                    t['external-filename'] === this.activeExternalSubUrl &&
                    /^http:\/\/127\.0\.0\.1:\d+\/sub\//i.test(this.activeExternalSubUrl)
                  ) {
                    this.retimedSubTrackId = id;
                    this.lastSelectedSid = id;
                  }
                  if (rawType === 'audio') {
                    this.cachedAudioTracks.push(trackInfo);
                  } else {
                    this.cachedSubTracks.push(trackInfo);
                  }
                }
              }
            }
            if (
              this.activeRawUrl &&
              this.learnedTracksForUrl !== this.activeRawUrl &&
              this.callbacks.onEmbeddedTracksDiscovered
            ) {
              const extracted = extractEmbeddedSubtitleTracksFromMpvTrackList(parsedTracks);
              if (extracted.ready) {
                this.learnedTracksForUrl = this.activeRawUrl;
                this.callbacks.onEmbeddedTracksDiscovered(this.activeRawUrl, extracted.tracks);
              }
            }
          } catch {
            // Ignore malformed track-list JSON
          }
        }
      }

      let volume: number | undefined;
      let muted: boolean | undefined;
      let subDelay: number | undefined;
      if (this.isLocalFilePlayback) {
        const volRaw = this.getPropString('volume');
        const muteRaw = this.getPropString('mute');
        const delayRaw = this.getPropString('sub-delay');
        const parsedVol = volRaw !== null ? Number(volRaw) : NaN;
        if (Number.isFinite(parsedVol)) volume = Math.round(parsedVol);
        muted = muteRaw === 'yes' || muteRaw === 'true';
        const parsedDelay = delayRaw !== null ? Number(delayRaw) : NaN;
        if (Number.isFinite(parsedDelay)) subDelay = Math.round(parsedDelay * 100) / 100;
      }

      const speedRaw = this.lastEmittedRaw.get('speed');
      const parsedSpeed = speedRaw !== undefined && speedRaw !== null ? Number(speedRaw) : NaN;
      const speed =
        Number.isFinite(parsedSpeed) && parsedSpeed > 0
          ? Math.round(parsedSpeed * 1000) / 1000
          : 1;

      const nextState: MpvPlaybackState = {
        active: true,
        playing: !paused && !buffering && duration > 0,
        firstFrameReady: this.firstFrameEmitted,
        paused,
        buffering,
        currentTime: Number.isFinite(currentTime) ? currentTime : 0,
        duration: Number.isFinite(duration) ? duration : 0,
        speed,
        videoCodec: this.cachedVideoCodec,
        audioCodec: this.cachedAudioCodec,
        hwdec: this.cachedHwdec,
        width: this.cachedWidth,
        height: this.cachedHeight,
        chapters: this.cachedChapters,
        path: pathRaw ?? undefined,
        isLocalFile: this.isLocalFilePlayback,
        ...(this.isLocalFilePlayback
          ? {
              volume,
              muted,
              subDelay,
              audioTracks: this.cachedAudioTracks,
              subTracks: this.cachedSubTracks,
            }
          : {}),
      };
      this.publishPlaybackState(nextState, forceEmitPlayback);
    }
  }

  private publishPlaybackState(state: MpvPlaybackState, force = false): void {
    // Round currentTime to 0.1s for diffing so Watch Party stays tightly synced without spamming IPC
    const key = JSON.stringify({
      ...state,
      currentTime: Math.round(state.currentTime * 10) / 10,
    });
    if (!force && key === this.lastPlaybackJson) return;
    this.lastPlaybackJson = key;
    this.lastPlaybackState = state;
    this.callbacks.onPlaybackStateChanged(state);
  }

  setAnimeUpscalePreset(preset: AnimeUpscalePreset): { ok: boolean; preset: AnimeUpscalePreset } {
    if (!this.ctx || !this.bindings) {
      return { ok: false, preset };
    }
    if (this.appliedUpscalePreset === preset) {
      return { ok: true, preset };
    }
    const files = ANIME4K_SHADER_CHAINS[preset] ?? [];
    if (files.length === 0) {
      this.runCommand(['change-list', 'glsl-shaders', 'clr', '']);
      this.appliedUpscalePreset = 'off';
      return { ok: true, preset: 'off' };
    }
    const shadersDir = resolveBundledResourceDir('shaders');
    if (!shadersDir) {
      return { ok: false, preset: 'off' };
    }
    const resolvedPaths = files
      .map((f) => join(shadersDir, f))
      .filter((full) => existsSync(full));
    if (resolvedPaths.length === 0) {
      return { ok: false, preset: 'off' };
    }
    const sep = process.platform === 'win32' ? ';' : ':';
    const rc = this.runCommand(['change-list', 'glsl-shaders', 'set', resolvedPaths.join(sep)]);
    if (rc >= 0) {
      this.appliedUpscalePreset = preset;
    }
    return { ok: rc >= 0, preset };
  }

  private applyActiveSubtitlePresetProps(): void {
    if (!this.ctx || !this.bindings) return;
    const preset = getSubtitlePreset(this.activeStylePreset);
    this.setPropString('sub-ass-override', preset.mpvAssOverride);
    for (const [prop, val] of Object.entries(preset.mpvProps)) {
      this.setPropString(prop, val);
    }
  }

  setSubtitleStylePreset(presetId: SubtitleStylePresetId): void {
    this.activeStylePreset = presetId;
    this.applyActiveSubtitlePresetProps();
  }

  setPreferredSubLang(langCode: string): void {
    const clean = (langCode || 'ara').trim().toLowerCase();
    this.preferredSubLang = clean || 'ara';
    if (this.ctx && this.bindings) {
      this.setPropString('slang', getMpvSlangList(this.preferredSubLang));
    }
  }

  /**
   * Directly selects an embedded subtitle track in libmpv (accepts strict numeric sid or
   * Stremio IDs like `EMBEDDED_3` / `3`). Verifies the track actually exists as an embedded
   * (non-external) subtitle in the active file and skips redundant `sid` emissions when already
   * selected so Stremio Web never spams "Embedded subtitles loaded" toasts.
   */
  selectEmbeddedSubtitleTrack(trackId: string | number): { ok: boolean; sid?: number } {
    if (!this.ctx || !this.bindings || !this.hasActiveFile) {
      return { ok: false };
    }
    const sid = parseStrictEmbeddedTrackSid(trackId);
    if (sid === null) return { ok: false };

    // Verify the requested embedded track actually exists in the currently loaded file
    const rawTracks = this.getPropString('track-list');
    if (rawTracks) {
      try {
        const parsed = JSON.parse(rawTracks) as Array<{
          type?: string;
          id?: number;
          external?: boolean;
        }>;
        const exists =
          Array.isArray(parsed) &&
          parsed.some((t) => t.type === 'sub' && !t.external && t.id === sid);
        if (!exists) {
          return { ok: false };
        }
      } catch {
        return { ok: false };
      }
    } else {
      return { ok: false };
    }

    // Idempotent: if this exact embedded sid is already active in libmpv, do NOT re-emit
    const currentSid = this.getPropString('sid');
    if (currentSid === String(sid) && this.lastSelectedSid === sid) {
      return { ok: true, sid };
    }

    const rc = this.setPropString('sid', String(sid));
    if (rc < 0) return { ok: false };

    this.lastSelectedSid = sid;
    this.resetSubDelayToZero(`selectEmbeddedSubtitleTrack:${sid}`);
    this.lastEmittedRaw.set('sid', String(sid));
    this.emitShellSignal('mpv-prop-change', {
      name: 'sid',
      data: sid,
    });
    return { ok: true, sid };
  }

  setVolume(volume: number): void {
    if (!this.ctx || !this.bindings || !Number.isFinite(volume)) return;
    const clamped = Math.max(0, Math.min(150, Math.round(volume)));
    this.setPropString('volume', String(clamped));
    if (clamped > 0) {
      this.setPropString('mute', 'no');
    }
    this.pollObservedProperties(true);
  }

  setMuted(muted: boolean): void {
    if (!this.ctx || !this.bindings) return;
    this.setPropString('mute', muted ? 'yes' : 'no');
    this.pollObservedProperties(true);
  }

  setAudioTrack(trackId: string | number): void {
    if (!this.ctx || !this.bindings || !this.hasActiveFile) return;
    const raw = String(trackId).trim();
    if (!/^(?:auto|no|\d+)$/.test(raw)) return;
    this.setPropString('aid', raw);
    this.cachedMediaMetaTracksRaw = null;
    this.pollObservedProperties(true);
  }

  setSubtitleTrack(trackId: string | number | 'no'): void {
    if (!this.ctx || !this.bindings || !this.hasActiveFile) return;
    const raw = String(trackId).trim();
    if (!/^(?:auto|no|\d+)$/.test(raw)) return;
    const shouldResetDelay = shouldResetSubDelayOnSidChange({
      prevSid: this.lastSelectedSid,
      nextSidRaw: raw,
      trackList: this.getParsedTrackList(),
      retimedSubTrackId: this.retimedSubTrackId,
      hasExternalSubLoadedInMpv: Boolean(
        this.activeExternalSubUrl || this.retimedSubTrackId !== null || this.isLocalFilePlayback,
      ),
    });
    const rc = this.setPropString('sid', raw);
    if (rc >= 0) {
      const parsedSid = parseMpvPropertyValue('sid', raw);
      this.lastSelectedSid =
        typeof parsedSid === 'number' || typeof parsedSid === 'string' || parsedSid === false
          ? parsedSid
          : null;
      if (shouldResetDelay) {
        this.resetSubDelayToZero(`setSubtitleTrack(${raw})`);
      }
    }
    this.cachedMediaMetaTracksRaw = null;
    this.pollObservedProperties(true);
  }

  playLocalFile(
    filePath: string,
    subtitlePaths: string[] = [],
    allowedDir?: string,
    resolveAllowedPath?: (candidatePath: string, allowedExts: Set<string>) => string | null,
  ): { ok: boolean; error?: string } {
    if (!this.ctx || !this.bindings) {
      return { ok: false, error: 'Native libmpv is not initialized.' };
    }
    if (!allowedDir && !resolveAllowedPath) {
      return { ok: false, error: 'Offline downloads directory is not configured.' };
    }
    const validatePath = (p: string, exts: Set<string>) =>
      resolveAllowedPath ? resolveAllowedPath(p, exts) : validateLocalFileInDir(p, allowedDir!, exts);
    const validatedMedia = validatePath(filePath, ALLOWED_LOCAL_MEDIA_EXTS);
    if (!validatedMedia) {
      return { ok: false, error: 'Downloaded file not found or outside downloads directory.' };
    }
    const validatedSubs: string[] = [];
    for (const subPath of subtitlePaths) {
      const validatedSub = validatePath(subPath, ALLOWED_LOCAL_SUB_EXTS);
      if (validatedSub) {
        validatedSubs.push(validatedSub);
      }
    }

    this.callbacks.onPlaybackStopped?.();
    this.seekCoalescer.cancel();
    this.stopFastStartupPolling();
    this.stopFastSeekPolling();
    this.hideHostOccluders();
    this.hasActiveFile = true;
    this.isLocalFilePlayback = true;
    this.videoReadyEmitted = false;
    this.loadId++;
    this.loadStartedAt = Date.now();
    this.fileLoadedAt = 0;
    this.firstFrameEmitted = false;
    this.lastLoadMs = 0;
    this.activeRawUrl = null;
    this.activeLoadArgs = null;
    this.activeExternalSubUrl = null;
    this.retimedSubTrackId = null;
    this.supersededPlaylistEntryId =
      this.lastSeenPlaylistEntryId > 0 ? this.lastSeenPlaylistEntryId : null;
    this.awaitingStartFile = true;
    this.activePlaylistEntryId = null;
    this.lastSelectedSid = null;
    this.retriedDirectFallback = false;
    this.streamMode = undefined;
    this.lastEmittedRaw.clear();
    this.resetCachedFileMeta();
    this.pendingLocalSubtitlePaths = validatedSubs;
    this.resetSubDelayToZero('playLocalFile');
    this.setPropString('speed', '1');
    this.setPropString('vid', 'auto');
    this.setPropString('pause', 'no');
    const rc = this.runCommand(['loadfile', validatedMedia, 'replace']);
    if (rc < 0) {
      this.hasActiveFile = false;
      this.isLocalFilePlayback = false;
      this.awaitingStartFile = false;
      this.pendingLocalSubtitlePaths = [];
      return { ok: false, error: `libmpv loadfile failed (${rc}).` };
    }
    this.activeMediaUrl = validatedMedia;
    this.applyActiveSubtitlePresetProps();
    this.startFastStartupPolling();
    this.publishPlaybackState(
      {
        active: true,
        playing: true,
        paused: false,
        buffering: false,
        currentTime: 0,
        duration: 0,
        speed: 1,
        chapters: [],
        path: validatedMedia,
        isLocalFile: true,
      },
      true,
    );
    return { ok: true };
  }

  stopLocalFile(): void {
    if (!this.ctx || !this.bindings) return;
    this.seekCoalescer.cancel();
    this.stopFastStartupPolling();
    this.stopFastSeekPolling();
    this.runCommand(['stop']);
    this.hasActiveFile = false;
    this.isLocalFilePlayback = false;
    this.awaitingStartFile = false;
    this.supersededPlaylistEntryId = null;
    this.videoReadyEmitted = false;
    this.activeMediaUrl = null;
    this.activeRawUrl = null;
    this.activeLoadArgs = null;
    this.activePlaylistEntryId = null;
    this.activeExternalSubUrl = null;
    this.retimedSubTrackId = null;
    this.lastSelectedSid = null;
    this.pendingLocalSubtitlePaths = [];
    this.lastEmittedRaw.clear();
    this.resetCachedFileMeta();
    this.resetSubDelayToZero('stopLocalFile');
    this.setPropString('speed', '1');
    this.publishPlaybackState(
      {
        active: false,
        playing: false,
        paused: true,
        buffering: false,
        currentTime: 0,
        duration: 0,
        speed: 1,
        chapters: [],
        isLocalFile: false,
      },
      true,
    );
  }

  loadRetimedSubtitle(
    vttUrl: string,
    title = 'Enhanced Synced Sub',
    expectedPort?: number,
  ): { ok: boolean } {
    if (!this.ctx || !this.bindings || !this.hasActiveFile) return { ok: false };
    let parsed: URL;
    try {
      parsed = new URL(vttUrl);
    } catch {
      return { ok: false };
    }
    if (
      parsed.protocol !== 'http:' ||
      parsed.hostname !== '127.0.0.1' ||
      !parsed.pathname.startsWith('/sub/')
    ) {
      return { ok: false };
    }
    const urlPort = Number(parsed.port);
    if (!Number.isInteger(urlPort) || urlPort <= 0) {
      return { ok: false };
    }
    if (typeof expectedPort === 'number' && (expectedPort <= 0 || urlPort !== expectedPort)) {
      return { ok: false };
    }
    this.clearRetimedSubtitle();
    this.setPropString('sub-delay', '0');
    const lang = this.preferredSubLang || 'ara';
    const rc = this.runCommand(['sub-add', vttUrl, 'select', title, lang]);
    if (rc < 0) return { ok: false };
    this.activeExternalSubUrl = vttUrl;
    this.retimedSubLoadedAt = Date.now();
    this.applyActiveSubtitlePresetProps();

    const rawTracks = this.getPropString('track-list');
    if (rawTracks) {
      try {
        const parsed = JSON.parse(rawTracks) as Array<{
          id?: number;
          type?: string;
          external?: boolean;
          'external-filename'?: string;
        }>;
        if (Array.isArray(parsed)) {
          const added = parsed.find(
            (t) =>
              t.type === 'sub' &&
              t.external &&
              typeof t.id === 'number' &&
              t['external-filename'] === vttUrl,
          );
          if (added && typeof added.id === 'number') {
            this.retimedSubTrackId = added.id;
            this.lastSelectedSid = added.id;
          }
        }
      } catch {
        // Ignore parse error
      }
    }
    return { ok: true };
  }

  clearRetimedSubtitle(): void {
    this.retimedSubLoadedAt = 0;
    if (!this.ctx || !this.bindings) {
      this.retimedSubTrackId = null;
      return;
    }
    if (this.retimedSubTrackId !== null) {
      this.runCommand(['sub-remove', String(this.retimedSubTrackId)]);
      this.retimedSubTrackId = null;
    } else {
      const rawTracks = this.getPropString('track-list');
      if (rawTracks) {
        try {
          const parsed = JSON.parse(rawTracks) as Array<{
            id?: number;
            type?: string;
            external?: boolean;
            'external-filename'?: string;
          }>;
          if (Array.isArray(parsed)) {
            for (const t of parsed) {
              if (
                t.type === 'sub' &&
                t.external &&
                typeof t.id === 'number' &&
                typeof t['external-filename'] === 'string' &&
                /^http:\/\/127\.0\.0\.1:\d+\/sub\//i.test(t['external-filename'])
              ) {
                this.runCommand(['sub-remove', String(t.id)]);
              }
            }
          }
        } catch {
          // Ignore
        }
      }
    }
  }

  dispose(): void {
    this.seekCoalescer.cancel();
    this.stopFastStartupPolling();
    this.stopFastSeekPolling();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const ctx = this.ctx;
    const bindings = this.bindings;
    this.ctx = null;
    this.bindings = null;
    this.propCache.clear();
    this.nativeObservedProps.clear();
    this.hasActiveFile = false;
    this.videoReadyEmitted = false;
    if (ctx && bindings) {
      try {
        bindings.mpv_terminate_destroy(ctx);
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
