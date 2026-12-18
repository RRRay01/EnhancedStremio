import { formatDiagnosticReport } from '../shared/debugFormat';
import { formatTimestamp, SEGMENT_LABELS } from '../shared/skipLogic';
import { SUPPORTED_SUB_LANGUAGES } from '../shared/streamScorer';
import {
  buildMediaEpisodeKey,
  resolveSubtitleDelayAction,
  shouldSkipAutoSyncForActiveTrack,
} from '../shared/subtitleDelayPolicy';
import { SUBTITLE_PRESET_LIST } from '../shared/subtitlePresets';
import type {
  AnimeUpscalePreset,
  AppSettings,
  DebugDiagnosticsSnapshot,
  DebugLogSource,
  DownloadItem,
  DownloadListResponse,
  EnhancedBridgeAPI,
  ExtensionKind,
  ExtensionListResponse,
  ExtensionMetadata,
  MpvRuntimeStatus,
  PlaybackSnapshot,
  SegmentType,
  StreamingServerStatus,
  StremioLibraryItem,
  StremioLibrarySnapshot,
  SubtitleStylePresetId,
  SubtitleSyncResult,
  UpdateStatus,
  WatchPartyState,
} from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';
import type { PluginRuntime } from './pluginRuntime';
import type { SubtitleFixer } from './subtitleFixer';
import {
  ensureStudioFontsLoaded,
  escapeHtml,
  SE_ICONS,
  setOverlaySlotVar,
  UI_BASE_CSS,
} from './uiTheme';

type PanelTab = 'now' | 'downloads' | 'party' | 'library' | 'skip' | 'plugins' | 'themes' | 'debug';
type DebugFilter = 'all' | 'error' | DebugLogSource;
type LibrarySubTab = 'watching' | 'watchlist' | 'watched' | 'addons';
type SettingsSection = 'all' | 'skip' | 'player' | 'streams' | 'subtitles' | 'home';

const SEGMENT_ORDER: SegmentType[] = ['intro', 'recap', 'outro', 'post_credits'];

const TAB_ITEMS: Array<{ id: PanelTab; label: string }> = [
  { id: 'now', label: 'Now' },
  { id: 'library', label: 'Library' },
  { id: 'party', label: 'Party' },
  { id: 'downloads', label: 'Offline' },
  { id: 'skip', label: 'Settings' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'themes', label: 'Themes' },
  { id: 'debug', label: 'Debug' },
];

const SETTINGS_SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'skip', label: 'Skip' },
  { id: 'player', label: 'Player' },
  { id: 'streams', label: 'Streams' },
  { id: 'subtitles', label: 'Subtitles' },
  { id: 'home', label: 'Home' },
];

export class EnhancedPanel {
  private readonly bridge: EnhancedBridgeAPI;
  private readonly tracker: PlaybackTracker;
  private readonly pluginRuntime: PluginRuntime;
  private readonly subtitleFixer?: SubtitleFixer;

  private settings: AppSettings;
  private library: StremioLibrarySnapshot;
  private updateStatus: UpdateStatus;
  private watchPartyState: WatchPartyState;
  private extensions: ExtensionListResponse | null = null;
  private serverStatus: StreamingServerStatus | null = null;
  private mpvStatus: MpvRuntimeStatus | null = null;
  private subSyncRunning = false;
  private lastSubSyncResult: SubtitleSyncResult | null = null;
  private downloadsState: DownloadListResponse = { directory: '', items: [] };
  private activeOfflineFilePath: string | null = null;
  private partyJoinDraftCode = '';
  private partyCopyFeedback = '';
  private partyBusy = false;
  private onJoinRemotePlayback: (() => void) | null = null;
  private debugSnapshot: DebugDiagnosticsSnapshot | null = null;
  private debugFilter: DebugFilter = 'all';
  private debugCopyFeedback = '';
  private debugBusy = false;
  private debugPollTimer: number | null = null;
  private embeddedNudgeDelaySec = 0;
  private lastNudgeMediaKey = '';
  private offlinePlayError = '';
  private onPlayOfflineItem: ((item: DownloadItem) => Promise<{ ok: boolean; error?: string }>) | null =
    null;
  private onStopOfflineItem: (() => void) | null = null;

  private isOpen = false;
  private activeTab: PanelTab = 'now';
  private librarySubTab: LibrarySubTab = 'watching';
  private settingsSection: SettingsSection = 'all';
  private librarySearch = '';
  private librarySyncing = false;
  private capturingHotkey = false;
  private modalSourceText = '';

  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly fabBtn: HTMLButtonElement;
  private readonly backdrop: HTMLDivElement;
  private readonly drawer: HTMLDivElement;
  private readonly bodyEl: HTMLDivElement;
  private readonly modalEl: HTMLDivElement;
  private readonly modalTitleEl: HTMLDivElement;
  private readonly modalCodeEl: HTMLPreElement;
  private readonly modalCopyBtn: HTMLButtonElement;

  constructor(
    bridge: EnhancedBridgeAPI,
    tracker: PlaybackTracker,
    pluginRuntime: PluginRuntime,
    initialSettings: AppSettings,
    initialLibrary: StremioLibrarySnapshot,
    initialUpdateStatus: UpdateStatus,
    subtitleFixer?: SubtitleFixer,
    initialWatchParty?: WatchPartyState,
  ) {
    ensureStudioFontsLoaded();

    this.bridge = bridge;
    this.tracker = tracker;
    this.pluginRuntime = pluginRuntime;
    this.subtitleFixer = subtitleFixer;
    this.settings = initialSettings;
    this.library = initialLibrary;
    this.updateStatus = initialUpdateStatus;
    this.watchPartyState = initialWatchParty ?? {
      status: 'idle',
      isHost: false,
      hostOnlyControl: initialSettings.watchParty.hostOnlyControl,
      clientId: '',
      nickname: initialSettings.watchParty.nickname,
      members: [],
      remotePlayback: null,
      chat: [],
    };

    this.host = document.createElement('div');
    this.host.id = 'se-enhanced-panel-host';
    Object.assign(this.host.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '2147483646',
    });

    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.shadow.innerHTML = `
      <style>
        ${UI_BASE_CSS}

        .fab {
          position: fixed;
          top: 14px;
          right: 20px;
          height: 36px;
          display: inline-flex;
          align-items: center;
          gap: 7px;
          padding: 0 13px;
          border-radius: var(--se-radius-md);
          border: 1px solid var(--se-border-strong);
          background: rgba(18, 22, 31, 0.92);
          color: var(--se-text);
          font-size: 12.5px;
          font-weight: 600;
          letter-spacing: 0.01em;
          white-space: nowrap;
          cursor: pointer;
          pointer-events: auto;
          box-shadow: var(--se-shadow-md);
          backdrop-filter: blur(12px);
          transition: background 150ms var(--se-ease), border-color 150ms var(--se-ease), transform 150ms var(--se-ease);
        }
        .fab.hidden-for-video,
        .fab.hidden-for-shell {
          display: none;
        }
        .fab:hover {
          background: var(--se-bg-elevated);
          border-color: var(--se-accent-border);
          transform: translateY(-1px);
        }
        .fab svg {
          color: var(--se-accent);
          flex-shrink: 0;
        }

        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(5, 7, 11, 0.62);
          backdrop-filter: blur(2px);
          opacity: 0;
          pointer-events: none;
          transition: opacity 180ms var(--se-ease);
        }
        .backdrop.open {
          opacity: 1;
          pointer-events: auto;
        }

        .drawer {
          position: fixed;
          top: 0;
          right: 0;
          width: 472px;
          max-width: 96vw;
          height: 100vh;
          background: var(--se-bg-canvas);
          border-left: 1px solid var(--se-border);
          display: flex;
          flex-direction: column;
          pointer-events: none;
          opacity: 0;
          transform: translateX(100%);
          box-shadow: var(--se-shadow-lg);
          transition: transform 200ms var(--se-ease), opacity 180ms var(--se-ease);
        }
        .drawer.open {
          opacity: 1;
          transform: translateX(0);
          pointer-events: auto;
        }

        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 18px 20px 14px;
          border-bottom: 1px solid var(--se-border);
          flex-shrink: 0;
        }
        .title-group {
          min-width: 0;
          flex: 1;
        }
        .title-group h2 {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 16px;
          font-weight: 700;
          letter-spacing: -0.01em;
          color: var(--se-text);
          overflow-wrap: break-word;
        }
        .title-sub {
          margin-top: 2px;
          font-size: 12px;
          color: var(--se-text-muted);
          overflow-wrap: break-word;
        }
        .icon-close {
          width: 34px;
          height: 34px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border);
          background: transparent;
          color: var(--se-text-secondary);
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          transition: background 140ms var(--se-ease), color 140ms var(--se-ease), border-color 140ms var(--se-ease);
        }
        .icon-close:hover {
          background: var(--se-bg-hover);
          border-color: var(--se-border-strong);
          color: var(--se-text);
        }

        .tabs {
          display: flex;
          align-items: center;
          gap: 2px;
          padding: 0 14px;
          border-bottom: 1px solid var(--se-border);
          overflow-x: auto;
          scrollbar-width: none;
          flex-shrink: 0;
        }
        .tabs::-webkit-scrollbar { display: none; }
        .tab-btn {
          position: relative;
          padding: 11px 11px;
          border: none;
          background: transparent;
          color: var(--se-text-muted);
          font-size: 12.5px;
          font-weight: 600;
          white-space: nowrap;
          flex-shrink: 0;
          cursor: pointer;
          transition: color 140ms var(--se-ease);
        }
        .tab-btn:hover {
          color: var(--se-text);
        }
        .tab-btn.active {
          color: var(--se-text);
        }
        .tab-btn.active::after {
          content: '';
          position: absolute;
          left: 8px;
          right: 8px;
          bottom: 0;
          height: 2px;
          background: var(--se-accent);
          border-radius: 2px 2px 0 0;
        }

        .body {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          overflow-x: hidden;
          padding: 18px 20px 28px;
          display: flex;
          flex-direction: column;
          gap: 18px;
        }
        .body > * {
          flex-shrink: 0;
        }

        .section {
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-lg);
          padding: 16px;
          min-width: 0;
          flex-shrink: 0;
          overflow: hidden;
        }
        .section-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 8px 10px;
          margin-bottom: 12px;
          min-width: 0;
        }
        .section-title {
          font-family: var(--se-font-display);
          font-size: 13.5px;
          font-weight: 700;
          color: var(--se-text);
          margin: 0;
          min-width: 0;
          overflow-wrap: break-word;
        }
        .section-meta {
          font-size: 12px;
          color: var(--se-text-muted);
          line-height: 1.45;
          overflow-wrap: break-word;
          word-break: break-word;
        }

        .row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          min-width: 0;
        }
        .row-wrap {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
          min-width: 0;
        }

        .btn {
          height: 32px;
          max-width: 100%;
          padding: 0 12px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text);
          font-size: 12px;
          font-weight: 600;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          flex-shrink: 0;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          cursor: pointer;
          transition: background 140ms var(--se-ease), border-color 140ms var(--se-ease), color 140ms var(--se-ease);
        }
        .btn-truncate {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .btn:hover:not(:disabled) {
          background: rgba(255, 255, 255, 0.1);
          border-color: rgba(255, 255, 255, 0.24);
        }
        .btn:disabled {
          opacity: 0.48;
          cursor: not-allowed;
        }
        .btn.primary {
          background: var(--se-accent);
          border-color: var(--se-accent);
          color: var(--se-accent-ink);
          font-weight: 700;
        }
        .btn.primary:hover:not(:disabled) {
          background: var(--se-accent-hover);
          border-color: var(--se-accent-hover);
        }
        .btn.danger {
          background: rgba(239, 68, 68, 0.1);
          border-color: rgba(239, 68, 68, 0.32);
          color: var(--se-err-text);
        }
        .btn.danger:hover:not(:disabled) {
          background: rgba(239, 68, 68, 0.2);
          border-color: rgba(239, 68, 68, 0.5);
        }
        .btn.compact {
          height: 28px;
          padding: 0 9px;
          font-size: 11.5px;
        }

        .segmented {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 3px;
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-md);
          flex-wrap: wrap;
        }
        .seg-btn {
          height: 28px;
          padding: 0 10px;
          border-radius: 7px;
          border: none;
          background: transparent;
          color: var(--se-text-muted);
          font-size: 12px;
          font-weight: 600;
          white-space: nowrap;
          cursor: pointer;
          transition: background 140ms var(--se-ease), color 140ms var(--se-ease);
        }
        .seg-btn:hover {
          color: var(--se-text);
        }
        .seg-btn.active {
          background: var(--se-bg-elevated);
          color: var(--se-text);
          box-shadow: inset 0 0 0 1px var(--se-border-strong);
        }

        .input {
          width: 100%;
          min-width: 0;
          height: 36px;
          padding: 0 12px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-canvas);
          color: var(--se-text);
          font-size: 13px;
          outline: none;
          transition: border-color 140ms var(--se-ease);
        }
        .input:focus {
          border-color: var(--se-accent);
        }
        .input::placeholder {
          color: var(--se-text-subtle);
        }

        .select {
          height: 32px;
          max-width: 184px;
          min-width: 0;
          flex-shrink: 0;
          padding: 0 10px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-canvas);
          color: var(--se-text);
          font-size: 12px;
          font-weight: 500;
          text-overflow: ellipsis;
          cursor: pointer;
        }

        .slider-input {
          width: 112px;
          max-width: 100%;
          flex-shrink: 0;
          accent-color: var(--se-accent);
          cursor: pointer;
        }

        .divider-list {
          display: flex;
          flex-direction: column;
        }
        .divider-row {
          padding: 11px 0;
          border-top: 1px solid var(--se-border);
        }
        .divider-row:first-child {
          border-top: none;
          padding-top: 0;
        }
        .divider-row:last-child {
          padding-bottom: 0;
        }

        .kv-row {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 12px;
          padding: 8px 0;
          border-top: 1px solid var(--se-border);
          min-width: 0;
        }
        .kv-row.center {
          align-items: center;
        }
        .kv-row:first-child {
          border-top: none;
          padding-top: 0;
        }
        .kv-row:last-child {
          padding-bottom: 0;
        }
        .kv-label {
          font-size: 12px;
          line-height: 1.4;
          color: var(--se-text-muted);
          white-space: nowrap;
          flex-shrink: 0;
        }
        .kv-val {
          flex: 1;
          min-width: 0;
          font-size: 12px;
          font-weight: 600;
          line-height: 1.4;
          color: var(--se-text);
          text-align: right;
          white-space: normal;
          overflow-wrap: anywhere;
          word-break: break-word;
        }
        .kv-val.se-status {
          display: block;
          white-space: normal;
          line-height: 1.4;
        }

        .media-title {
          font-family: var(--se-font-display);
          font-size: 15px;
          font-weight: 700;
          color: var(--se-text);
          margin-bottom: 3px;
          overflow-wrap: break-word;
          word-break: break-word;
        }
        .media-sub {
          font-size: 12px;
          color: var(--se-text-muted);
          margin-bottom: 12px;
          overflow-wrap: break-word;
          word-break: break-word;
        }
        .time-readout {
          font-family: var(--se-font-mono);
          font-variant-numeric: tabular-nums;
          font-size: 13.5px;
          font-weight: 600;
          color: var(--se-accent-hover);
        }
        .progress-track {
          margin-top: 8px;
          height: 4px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.1);
          overflow: hidden;
        }
        .progress-fill {
          height: 100%;
          background: var(--se-accent);
          border-radius: 999px;
          transition: width 160ms linear;
        }

        .seg-item {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 10px 0;
          border-top: 1px solid var(--se-border);
          min-width: 0;
        }
        .seg-item > div:first-child {
          min-width: 0;
          flex: 1;
        }
        .seg-item > .row-wrap {
          flex-shrink: 0;
        }
        .seg-item:first-child { border-top: none; padding-top: 0; }
        .seg-item:last-child { padding-bottom: 0; }
        .seg-item.active .seg-name {
          color: var(--se-accent-hover);
        }
        .seg-name {
          font-size: 13px;
          font-weight: 600;
          color: var(--se-text);
          overflow-wrap: break-word;
        }
        .seg-time {
          font-size: 11.5px;
          color: var(--se-text-muted);
          font-family: var(--se-font-mono);
          font-variant-numeric: tabular-nums;
          margin-top: 2px;
          overflow-wrap: break-word;
        }

        .lib-item {
          display: flex;
          align-items: center;
          gap: 12px;
          padding: 10px 12px;
          border-radius: var(--se-radius-md);
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          cursor: pointer;
          transition: background 140ms var(--se-ease), border-color 140ms var(--se-ease);
        }
        .lib-item:hover {
          background: var(--se-bg-elevated);
          border-color: var(--se-accent-border);
        }
        .lib-poster {
          width: 40px;
          height: 58px;
          border-radius: var(--se-radius-sm);
          object-fit: cover;
          background: var(--se-bg-elevated);
          border: 1px solid var(--se-border);
          flex-shrink: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          font-family: var(--se-font-display);
          font-size: 13px;
          font-weight: 700;
          color: var(--se-text-muted);
        }
        .lib-info {
          min-width: 0;
          flex: 1;
        }
        .lib-name {
          font-size: 13.5px;
          font-weight: 600;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .lib-sub {
          font-size: 12px;
          color: var(--se-text-muted);
          margin-top: 2px;
          font-variant-numeric: tabular-nums;
          overflow-wrap: break-word;
          word-break: break-word;
        }
        .lib-skips {
          font-size: 11px;
          color: var(--se-text-subtle);
          margin-top: 4px;
          font-family: var(--se-font-mono);
          font-variant-numeric: tabular-nums;
          overflow-wrap: break-word;
          word-break: break-word;
        }

        .switch {
          position: relative;
          display: inline-block;
          width: 38px;
          height: 22px;
          flex-shrink: 0;
        }
        .switch input {
          opacity: 0;
          width: 0;
          height: 0;
        }
        .slider {
          position: absolute;
          inset: 0;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.14);
          border: 1px solid rgba(255, 255, 255, 0.12);
          cursor: pointer;
          transition: background 150ms var(--se-ease), border-color 150ms var(--se-ease);
        }
        .slider::before {
          content: '';
          position: absolute;
          width: 16px;
          height: 16px;
          left: 2px;
          top: 2px;
          border-radius: 50%;
          background: #fff;
          transition: transform 150ms var(--se-ease);
        }
        .switch input:checked + .slider {
          background: var(--se-accent);
          border-color: var(--se-accent);
        }
        .switch input:checked + .slider::before {
          transform: translateX(16px);
          background: var(--se-accent-ink);
        }
        .switch input:focus-visible + .slider {
          outline: 2px solid var(--se-accent);
          outline-offset: 2px;
        }

        .setting-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 11px 0;
          border-top: 1px solid var(--se-border);
          gap: 14px;
          min-width: 0;
        }
        .setting-row > div:first-child {
          min-width: 0;
          flex: 1;
        }
        .setting-row:first-of-type { border-top: none; padding-top: 2px; }
        .setting-row:last-child { padding-bottom: 0; }
        .setting-label {
          font-size: 13px;
          font-weight: 600;
          color: var(--se-text);
          overflow-wrap: break-word;
          word-break: break-word;
        }
        .setting-hint {
          font-size: 12px;
          color: var(--se-text-muted);
          margin-top: 2px;
          line-height: 1.4;
          overflow-wrap: break-word;
          word-break: break-word;
        }

        .seg-table {
          width: 100%;
          border-collapse: collapse;
          font-size: 12.5px;
        }
        .seg-table th {
          text-align: left;
          font-size: 12px;
          color: var(--se-text-muted);
          padding-bottom: 8px;
          font-weight: 600;
        }
        .seg-table td {
          padding: 9px 0;
          border-top: 1px solid var(--se-border);
          color: var(--se-text);
        }
        .seg-table th:not(:first-child),
        .seg-table td:not(:first-child) {
          text-align: center;
        }

        .notice {
          font-size: 12.5px;
          line-height: 1.5;
          padding: 12px 14px;
          border-radius: var(--se-radius-md);
          background: var(--se-accent-soft);
          border: 1px solid var(--se-accent-border);
          color: var(--se-text);
        }
        .notice code {
          font-family: var(--se-font-mono);
          font-size: 11.5px;
          color: var(--se-accent-hover);
        }

        .room-code {
          font-family: var(--se-font-mono);
          font-variant-numeric: tabular-nums;
          font-size: 26px;
          font-weight: 700;
          letter-spacing: 0.16em;
          text-align: center;
          color: var(--se-accent-hover);
          padding: 10px 0 4px;
          user-select: all;
        }

        .chat-scroll {
          max-height: 196px;
          overflow-y: auto;
          margin-bottom: 10px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .chat-scroll > * {
          flex-shrink: 0;
        }
        .chat-msg {
          font-size: 12.5px;
          line-height: 1.45;
          color: var(--se-text-secondary);
          word-break: break-word;
        }
        .chat-msg strong {
          color: var(--se-text);
          font-weight: 600;
        }
        .chat-msg.sys {
          font-size: 11.5px;
          color: var(--se-warn-text);
        }

        .empty {
          font-size: 12.5px;
          color: var(--se-text-muted);
          text-align: center;
          padding: 20px 10px;
          line-height: 1.5;
        }

        .modal {
          position: fixed;
          inset: 0;
          background: rgba(5, 7, 11, 0.78);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 24px;
          opacity: 0;
          pointer-events: none;
          z-index: 20;
          transition: opacity 160ms var(--se-ease);
        }
        .modal.open {
          opacity: 1;
          pointer-events: auto;
        }
        .modal-card {
          width: 740px;
          max-width: 92vw;
          max-height: 82vh;
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border-strong);
          border-radius: var(--se-radius-lg);
          display: flex;
          flex-direction: column;
          overflow: hidden;
          box-shadow: var(--se-shadow-lg);
        }
        .modal-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 13px 16px;
          border-bottom: 1px solid var(--se-border);
          font-family: var(--se-font-display);
          font-size: 13.5px;
          font-weight: 700;
          min-width: 0;
        }
        .modal-title {
          min-width: 0;
          flex: 1;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .modal-code {
          margin: 0;
          padding: 16px;
          overflow: auto;
          font-family: var(--se-font-mono);
          font-size: 12px;
          line-height: 1.55;
          color: var(--se-text-secondary);
          background: var(--se-bg-canvas);
          white-space: pre;
        }

        .debug-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 8px;
        }
        .debug-stat {
          background: var(--se-bg-canvas);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-md);
          padding: 10px 12px;
          min-width: 0;
        }
        .debug-stat-label {
          font-size: 11px;
          color: var(--se-text-muted);
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .debug-stat-val {
          margin-top: 4px;
          font-size: 12.5px;
          font-weight: 600;
          color: var(--se-text);
          display: flex;
          align-items: center;
          gap: 6px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .debug-stat-sub {
          margin-top: 2px;
          font-size: 11px;
          color: var(--se-text-muted);
          font-family: var(--se-font-mono);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .debug-dot {
          width: 7px;
          height: 7px;
          border-radius: 999px;
          flex-shrink: 0;
        }
        .debug-dot.ok { background: #34d399; }
        .debug-dot.warn { background: #fbbf24; }
        .debug-dot.err { background: #f87171; }
        .debug-filters {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          margin-bottom: 10px;
        }
        .debug-filter-btn {
          border: 1px solid var(--se-border);
          background: var(--se-bg-canvas);
          color: var(--se-text-secondary);
          border-radius: 6px;
          padding: 4px 8px;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
        }
        .debug-filter-btn.active {
          background: var(--se-accent-soft);
          border-color: var(--se-accent-border);
          color: var(--se-accent-hover);
        }
        .debug-log-box {
          max-height: 360px;
          overflow-y: auto;
          background: var(--se-bg-canvas);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-md);
          font-family: var(--se-font-mono);
          font-size: 11px;
          line-height: 1.45;
        }
        .debug-row {
          padding: 7px 10px;
          border-bottom: 1px solid var(--se-border);
          word-break: break-word;
        }
        .debug-row:last-child { border-bottom: none; }
        .debug-row.level-error { background: rgba(248, 113, 113, 0.09); }
        .debug-row.level-warn { background: rgba(251, 191, 36, 0.07); }
        .debug-row-head {
          display: flex;
          align-items: baseline;
          gap: 6px;
          flex-wrap: wrap;
        }
        .debug-ts {
          color: var(--se-text-muted);
          font-variant-numeric: tabular-nums;
          flex-shrink: 0;
        }
        .debug-src {
          font-size: 10px;
          font-weight: 700;
          padding: 1px 5px;
          border-radius: 4px;
          text-transform: uppercase;
          background: rgba(255, 255, 255, 0.08);
          color: var(--se-text-secondary);
          flex-shrink: 0;
        }
        .debug-src.src-mpv { color: #93c5fd; background: rgba(59, 130, 246, 0.16); }
        .debug-src.src-shell { color: #c4b5fd; background: rgba(139, 92, 246, 0.16); }
        .debug-src.src-proxy { color: #6ee7b7; background: rgba(16, 185, 129, 0.16); }
        .debug-src.src-server { color: #fcd34d; background: rgba(245, 158, 11, 0.16); }
        .debug-src.src-renderer { color: #fda4af; background: rgba(244, 63, 94, 0.16); }
        .debug-msg { color: var(--se-text); }
        .debug-row.level-error .debug-msg { color: #fca5a5; }
        .debug-row.level-warn .debug-msg { color: #fde68a; }
        .debug-details {
          margin-top: 3px;
          color: var(--se-text-muted);
          font-size: 10.5px;
          white-space: pre-wrap;
        }
      </style>

      <button class="fab" type="button" title="Stremio Enhanced (Ctrl+Shift+E)" aria-label="Open Stremio Enhanced Panel">
        ${SE_ICONS.sliders}
        <span>Enhanced</span>
      </button>

      <div class="backdrop"></div>

      <aside class="drawer" role="dialog" aria-modal="true" aria-label="Stremio Enhanced Panel">
        <div class="header">
          <div class="title-group">
            <h2>Stremio Enhanced</h2>
            <div class="title-sub">Playback controls, sync &amp; extensions · Ctrl+Shift+E</div>
          </div>
          <button class="icon-close" type="button" title="Close (Esc)" aria-label="Close panel">${SE_ICONS.close}</button>
        </div>

        <nav class="tabs" role="tablist" aria-label="Enhanced panel sections">
          ${TAB_ITEMS.map(
            (tab) =>
              `<button class="tab-btn ${tab.id === 'now' ? 'active' : ''}" role="tab" aria-selected="${tab.id === 'now' ? 'true' : 'false'}" data-tab="${tab.id}" type="button">${tab.label}</button>`,
          ).join('')}
        </nav>

        <div class="body" role="tabpanel"></div>
      </aside>

      <div class="modal" role="dialog" aria-modal="true" aria-label="Source preview">
        <div class="modal-card">
          <div class="modal-header">
            <div class="modal-title">Source Preview</div>
            <div class="row-wrap">
              <button class="btn compact modal-copy" type="button">${SE_ICONS.copy} Copy</button>
              <button class="icon-close modal-close" type="button" aria-label="Close preview">${SE_ICONS.close}</button>
            </div>
          </div>
          <pre class="modal-code"></pre>
        </div>
      </div>
    `;

    this.fabBtn = this.shadow.querySelector('.fab')!;
    this.backdrop = this.shadow.querySelector('.backdrop')!;
    this.drawer = this.shadow.querySelector('.drawer')!;
    this.bodyEl = this.shadow.querySelector('.body')!;
    this.modalEl = this.shadow.querySelector('.modal')!;
    this.modalTitleEl = this.shadow.querySelector('.modal-title')!;
    this.modalCodeEl = this.shadow.querySelector('.modal-code')!;
    this.modalCopyBtn = this.shadow.querySelector('.modal-copy')!;

    this.fabBtn.addEventListener('click', () => this.toggle());
    this.backdrop.addEventListener('click', () => this.close());
    this.shadow.querySelector('.drawer .icon-close')!.addEventListener('click', () => this.close());
    this.shadow.querySelector('.modal-close')!.addEventListener('click', () => {
      this.modalEl.classList.remove('open');
    });
    this.modalCopyBtn.addEventListener('click', async () => {
      if (!this.modalSourceText) return;
      await navigator.clipboard.writeText(this.modalSourceText).catch(() => {});
      this.modalCopyBtn.textContent = 'Copied';
      window.setTimeout(() => {
        this.modalCopyBtn.innerHTML = `${SE_ICONS.copy} Copy`;
      }, 1500);
    });
    this.modalEl.addEventListener('click', (e) => {
      if (e.target === this.modalEl) this.modalEl.classList.remove('open');
    });

    this.drawer.addEventListener('keydown', (e) => {
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        if (e.key !== 'Escape' && !(e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'e')) {
          e.stopPropagation();
        }
      }
    });
    this.drawer.addEventListener('keyup', (e) => {
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        if (e.key !== 'Escape') e.stopPropagation();
      }
    });
    this.drawer.addEventListener('keypress', (e) => {
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        e.stopPropagation();
      }
    });

    const tabButtons = Array.from(this.shadow.querySelectorAll<HTMLButtonElement>('.tab-btn'));
    for (const tabBtn of tabButtons) {
      tabBtn.addEventListener('click', () => {
        const nextTab = tabBtn.dataset.tab as PanelTab;
        if (!nextTab) return;
        this.activeTab = nextTab;
        this.capturingHotkey = false;
        this.updateTabButtons();
        this.syncDebugPolling();
        if (nextTab === 'debug') {
          void this.refreshDebugSnapshot();
        }
        this.renderTab(true);
      });
      tabBtn.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const idx = tabButtons.indexOf(tabBtn);
        const nextIdx =
          e.key === 'ArrowRight'
            ? (idx + 1) % tabButtons.length
            : (idx - 1 + tabButtons.length) % tabButtons.length;
        tabButtons[nextIdx].click();
        tabButtons[nextIdx].focus();
      });
    }
  }

  mount(): void {
    this.attachToViewport();
    if (document.documentElement.hasAttribute('data-se-web-shell')) {
      this.fabBtn.classList.add('hidden-for-shell');
    }
    document.addEventListener('fullscreenchange', () => this.attachToViewport());
    window.addEventListener('keydown', this.handleGlobalKeyDown, true);
    window.addEventListener('se:toggle-panel', this.handleExternalToggle);
    window.addEventListener('se:open-panel-tab', this.handleExternalOpenTab);

    this.tracker.on('timeupdate', (snapshot) => {
      this.updateFabSubtlety(snapshot);
      if (this.isOpen && this.activeTab === 'now') {
        this.updateLiveNowPlayingMetrics(snapshot);
      }
    });

    this.tracker.on('state', (snapshot) => {
      this.updateFabSubtlety(snapshot);
      if (this.isOpen && this.activeTab === 'now') {
        this.renderTab();
      }
    });

    this.pluginRuntime.onStatusChange(() => {
      if (this.isOpen && this.activeTab === 'plugins') {
        this.renderTab();
      }
    });

    void this.refreshExtensions();
    void this.refreshServerStatus();
    void this.bridge
      .getDownloads()
      .then((d) => {
        this.downloadsState = d;
        if (this.isOpen && this.activeTab === 'downloads') this.renderTab();
      })
      .catch(() => {});
    this.bridge.onDownloadsChanged((d) => {
      this.downloadsState = d;
      if (this.isOpen && this.activeTab === 'downloads') this.renderTab();
    });
  }

  private readonly handleExternalToggle = () => {
    this.toggle();
  };

  private readonly handleExternalOpenTab = (e: Event) => {
    const detail = (e as CustomEvent<{ tab?: PanelTab }>).detail;
    if (detail?.tab && TAB_ITEMS.some((t) => t.id === detail.tab)) {
      this.activeTab = detail.tab;
      this.updateTabButtons();
    }
    if (!this.isOpen) {
      this.open();
    } else {
      this.renderTab(true);
    }
  };

  isPanelOpen(): boolean {
    return this.isOpen;
  }

  updateSettings(next: AppSettings): void {
    this.settings = next;
    if (this.isOpen) {
      this.renderTab();
    }
  }

  setExtensions(list: ExtensionListResponse): void {
    this.extensions = list;
    if (this.isOpen && (this.activeTab === 'plugins' || this.activeTab === 'themes')) {
      this.renderTab();
    }
  }

  setLibrary(snapshot: StremioLibrarySnapshot): void {
    this.library = snapshot;
    this.librarySyncing = false;
    if (this.isOpen && (this.activeTab === 'library' || this.activeTab === 'now')) {
      // Preserve focus if user is actively typing in the library search box
      const activeSearch = this.shadow.activeElement?.hasAttribute('data-lib-search');
      if (this.activeTab === 'library' && activeSearch) {
        this.updateLibraryListOnly();
      } else {
        this.renderTab();
      }
    }
  }

  setUpdateStatus(status: UpdateStatus): void {
    this.updateStatus = status;
    if (this.isOpen && this.activeTab === 'now') {
      this.renderTab();
    }
  }

  setOnJoinRemotePlayback(cb: () => void): void {
    this.onJoinRemotePlayback = cb;
  }

  setOfflinePlaybackHandlers(handlers: {
    onPlay: (item: DownloadItem) => Promise<{ ok: boolean; error?: string }>;
    onStop: () => void;
  }): void {
    this.onPlayOfflineItem = handlers.onPlay;
    this.onStopOfflineItem = handlers.onStop;
  }

  setActiveOfflineFilePath(filePath: string | null): void {
    this.activeOfflineFilePath = filePath;
    if (filePath) {
      this.offlinePlayError = '';
    }
    this.updateFabSubtlety(this.tracker.getSnapshot());
    if (this.isOpen && this.activeTab === 'downloads') {
      this.renderTab();
    }
  }

  setWatchPartyState(state: WatchPartyState): void {
    this.watchPartyState = state;
    if (this.isOpen && this.activeTab === 'party') {
      if (!this.updateWatchPartyLiveInPlace()) {
        this.renderTab();
      }
    }
  }

  openWatchPartyTab(prefillCode?: string): void {
    if (prefillCode) {
      this.partyJoinDraftCode = prefillCode;
    }
    this.activeTab = 'party';
    this.updateTabButtons();
    if (!this.isOpen) {
      this.open();
    } else {
      this.renderTab(true);
    }
  }

  async runAutoSyncSubtitles(): Promise<SubtitleSyncResult> {
    if (this.subSyncRunning) {
      return (
        this.lastSubSyncResult ?? {
          ok: false,
          offsetSec: 0,
          confidence: 0,
          method: 'none',
          matchedCues: 0,
          message: 'Auto-sync already running...',
        }
      );
    }

    const activeSubAtStart = this.subtitleFixer?.getActiveSelectedSubtitleInfo();
    if (shouldSkipAutoSyncForActiveTrack(activeSubAtStart?.kind ?? 'none')) {
      const res: SubtitleSyncResult = {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Active subtitle is embedded in the video (already synced).',
      };
      this.lastSubSyncResult = res;
      if (this.isOpen && this.activeTab === 'now') this.renderTab();
      return res;
    }

    const subtitleText = this.subtitleFixer?.getCapturedSubtitleText() ?? '';
    const subtitleUrl = this.subtitleFixer?.getActiveExternalSubtitleUrl() ?? undefined;
    const mediaKeyAtStart = buildMediaEpisodeKey(this.tracker.getSnapshot().media);

    this.subSyncRunning = true;
    if (this.isOpen && this.activeTab === 'now') this.renderTab();
    try {
      const snap = this.tracker.getSnapshot();
      const res = await this.bridge.autoSyncSubtitles({
        subtitleText,
        subtitleUrl,
        currentTimeSec: snap.currentTime,
        durationSec: snap.duration > 0 ? snap.duration : undefined,
      });

      const currentMediaKey = buildMediaEpisodeKey(this.tracker.getSnapshot().media);
      const activeSubAfter = this.subtitleFixer?.getActiveSelectedSubtitleInfo();
      if (
        currentMediaKey !== mediaKeyAtStart ||
        shouldSkipAutoSyncForActiveTrack(activeSubAfter?.kind ?? 'none')
      ) {
        return {
          ok: false,
          offsetSec: 0,
          confidence: 0,
          method: 'none',
          matchedCues: 0,
          message: 'Embedded subtitle is active; skipped applying external sync offset.',
        };
      }

      this.lastSubSyncResult = res;
      if (res.ok) {
        if (res.retimedVttUrl) {
          const loaded = await this.bridge.mpvLoadRetimedSub(res.retimedVttUrl, 'Enhanced Synced');
          if (buildMediaEpisodeKey(this.tracker.getSnapshot().media) !== mediaKeyAtStart) {
            if (loaded.ok) {
              void this.bridge.mpvClearRetimedSub();
            }
            return {
              ok: false,
              offsetSec: 0,
              confidence: 0,
              method: 'none',
              matchedCues: 0,
              message: 'Media changed while loading synced subtitle.',
            };
          }
          if (loaded.ok) {
            this.embeddedNudgeDelaySec = 0;
            this.subtitleFixer?.setHasRetimedMpvSub(true);
            this.subtitleFixer?.disableExternalStremioSubtitle();
          }
        } else {
          void this.bridge.mpvClearRetimedSub();
          this.subtitleFixer?.setHasRetimedMpvSub(false);
          void this.bridge.mpvSetSubDelay(0);
          const appliedViaStremio = this.subtitleFixer?.setExternalSubtitleDelaySec(res.offsetSec);
          if (!appliedViaStremio) {
            void this.bridge.mpvSetSubDelay(res.offsetSec);
          }
        }
      }
      return res;
    } catch (err) {
      const res: SubtitleSyncResult = {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: err instanceof Error ? err.message : 'Auto-sync failed.',
      };
      this.lastSubSyncResult = res;
      return res;
    } finally {
      this.subSyncRunning = false;
      if (this.isOpen && this.activeTab === 'now') this.renderTab();
    }
  }

  openDebugTab(): void {
    this.activeTab = 'debug';
    this.updateTabButtons();
    if (!this.isOpen) {
      this.open();
    } else {
      this.syncDebugPolling();
      void this.refreshDebugSnapshot();
      this.renderTab(true);
    }
  }

  open(): void {
    this.isOpen = true;
    this.backdrop.classList.add('open');
    this.drawer.classList.add('open');
    setOverlaySlotVar('--se-drawer-open', '1');
    void this.refreshExtensions();
    void this.refreshServerStatus();
    this.syncDebugPolling();
    if (this.activeTab === 'debug') {
      void this.refreshDebugSnapshot();
    }
    this.renderTab();
  }

  close(): void {
    this.isOpen = false;
    this.capturingHotkey = false;
    this.syncDebugPolling();
    this.backdrop.classList.remove('open');
    this.drawer.classList.remove('open');
    this.modalEl.classList.remove('open');
    setOverlaySlotVar('--se-drawer-open', '0');
    this.updateFabSubtlety(this.tracker.getSnapshot());
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  private attachToViewport(): void {
    const parent = document.fullscreenElement || document.documentElement;
    if (this.host.parentElement !== parent) {
      parent.appendChild(this.host);
    }
  }

  private updateFabSubtlety(snapshot: PlaybackSnapshot): void {
    if (((snapshot.isPlayerRoute && !snapshot.paused) || Boolean(this.activeOfflineFilePath)) && !this.isOpen) {
      this.fabBtn.classList.add('hidden-for-video');
    } else {
      this.fabBtn.classList.remove('hidden-for-video');
    }
  }

  private handleGlobalKeyDown = (event: KeyboardEvent): void => {
    if (this.capturingHotkey && this.isOpen) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        this.capturingHotkey = false;
        this.renderTab();
        return;
      }
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return;
      this.capturingHotkey = false;
      void this.saveSettingsPatch({
        skip: { ...this.settings.skip, hotkey: event.key },
      });
      return;
    }

    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'e') {
      event.preventDefault();
      event.stopPropagation();
      this.toggle();
      return;
    }

    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'd') {
      event.preventDefault();
      event.stopPropagation();
      if (this.isOpen && this.activeTab === 'debug') {
        this.close();
      } else {
        this.openDebugTab();
      }
      return;
    }

    if (event.key === 'Escape' && this.isOpen) {
      event.preventDefault();
      if (this.modalEl.classList.contains('open')) {
        this.modalEl.classList.remove('open');
      } else {
        this.close();
      }
    }
  };

  private updateTabButtons(): void {
    for (const btn of Array.from(this.shadow.querySelectorAll<HTMLButtonElement>('.tab-btn'))) {
      const active = btn.dataset.tab === this.activeTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  private async refreshExtensions(): Promise<void> {
    try {
      this.extensions = await this.bridge.listExtensions();
      if (this.isOpen && (this.activeTab === 'plugins' || this.activeTab === 'themes')) {
        this.renderTab();
      }
    } catch {
      // Ignore transient errors
    }
  }

  private async refreshServerStatus(): Promise<void> {
    try {
      const [srv, mpv] = await Promise.all([
        this.bridge.probeStreamingServer(),
        this.bridge.getMpvStatus().catch(() => null),
      ]);
      this.serverStatus = srv;
      this.mpvStatus = mpv;
      if (this.isOpen && (this.activeTab === 'now' || this.activeTab === 'skip')) {
        this.renderTab();
      }
    } catch {
      // Ignore
    }
  }

  private async saveSettingsPatch(patch: Partial<AppSettings>): Promise<void> {
    this.settings = await this.bridge.updateSettings(patch);
    if (this.isOpen && this.activeTab !== 'party') {
      this.renderTab();
    }
  }

  private renderTab(resetScroll = false): void {
    const prevScroll = resetScroll ? 0 : this.bodyEl.scrollTop;
    switch (this.activeTab) {
      case 'now':
        this.renderNowPlayingTab();
        break;
      case 'downloads':
        this.renderDownloadsTab();
        break;
      case 'party':
        this.renderWatchPartyTab();
        break;
      case 'library':
        this.renderLibraryTab();
        break;
      case 'skip':
        this.renderSkipTab();
        break;
      case 'plugins':
        this.renderExtensionsTab('plugin');
        break;
      case 'themes':
        this.renderExtensionsTab('theme');
        break;
      case 'debug':
        this.renderDebugTab();
        break;
    }
    this.bodyEl.scrollTop = prevScroll;
  }

  private syncDebugPolling(): void {
    const shouldPoll = this.isOpen && this.activeTab === 'debug';
    if (shouldPoll && this.debugPollTimer === null) {
      this.debugPollTimer = window.setInterval(() => {
        if (this.isOpen && this.activeTab === 'debug' && !this.debugBusy) {
          void this.refreshDebugSnapshot();
        }
      }, 1500);
    } else if (!shouldPoll && this.debugPollTimer !== null) {
      window.clearInterval(this.debugPollTimer);
      this.debugPollTimer = null;
    }
  }

  private async refreshDebugSnapshot(): Promise<void> {
    try {
      const snap = await this.bridge.getDebugSnapshot();
      this.debugSnapshot = snap;
      if (this.isOpen && this.activeTab === 'debug') {
        this.renderDebugTab(true);
      }
    } catch {
      // Ignore transient IPC errors
    }
  }

  private buildLibraryItemsHtml(): string {
    const lib = this.library;
    const q = this.librarySearch.trim().toLowerCase();

    if (this.librarySubTab === 'addons') {
      const addons = q
        ? lib.addons.filter(
            (a) =>
              a.name.toLowerCase().includes(q) ||
              a.id.toLowerCase().includes(q) ||
              a.types.some((t) => t.toLowerCase().includes(q)),
          )
        : lib.addons;
      if (addons.length === 0) {
        return `<div class="empty">${q ? 'No addons match your filter.' : 'No addons synced yet.'}</div>`;
      }
      return `
        <div class="section">
          <div class="divider-list">
            ${addons
              .map(
                (a) => `
                  <div class="divider-row">
                    <div class="row">
                      <div class="setting-label" style="min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</div>
                      <span class="se-mono" style="font-size:11.5px; color:var(--se-text-muted); flex-shrink:0;">v${escapeHtml(a.version)}</span>
                    </div>
                    ${a.description ? `<div class="setting-hint">${escapeHtml(a.description.slice(0, 140))}</div>` : ''}
                    <div style="font-size:11px; color:var(--se-text-subtle); margin-top:4px; overflow-wrap:break-word;">${escapeHtml(a.types.join(' · ') || a.id)}</div>
                  </div>
                `,
              )
              .join('')}
          </div>
        </div>
      `;
    }

    const sourceList =
      this.librarySubTab === 'watching'
        ? lib.watching
        : this.librarySubTab === 'watchlist'
          ? lib.watchlist
          : lib.watched;
    const showProgress = this.librarySubTab === 'watching';
    const filtered = q
      ? sourceList.filter(
          (i) =>
            i.name.toLowerCase().includes(q) ||
            i.id.toLowerCase().includes(q) ||
            i.type.toLowerCase().includes(q),
        )
      : sourceList;

    if (filtered.length === 0) {
      return `<div class="empty">${q ? 'No items match your filter.' : 'No items in this list yet.'}</div>`;
    }

    return filtered
      .slice(0, 60)
      .map((item: StremioLibraryItem) => {
        const ep =
          item.state.season !== undefined && item.state.episode !== undefined
            ? `S${String(item.state.season).padStart(2, '0')}E${String(item.state.episode).padStart(2, '0')}`
            : '';
        let timeText = '';
        if (item.state.timeOffsetMs > 0 && item.state.durationMs > 0) {
          timeText = `${formatTimestamp(item.state.timeOffsetMs / 1000)} / ${formatTimestamp(item.state.durationMs / 1000)} (${item.state.progressPercent}%)`;
        } else if (item.state.timeOffsetMs > 0) {
          timeText = `at ${formatTimestamp(item.state.timeOffsetMs / 1000)}`;
        } else if (showProgress && item.state.durationMs > 0) {
          timeText = `0:00 / ${formatTimestamp(item.state.durationMs / 1000)}`;
        }
        const lastWatchedStr = item.state.lastWatched
          ? new Date(item.state.lastWatched).toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
            })
          : '';
        const subLine = [ep, timeText || item.type, lastWatchedStr].filter(Boolean).join(' · ');
        const skipSummary =
          item.skipSegments && item.skipSegments.length > 0
            ? `<div class="lib-skips">${item.skipSegments
                .map(
                  (s) =>
                    `${escapeHtml(SEGMENT_LABELS[s.type])} ${formatTimestamp(s.startSec)}–${formatTimestamp(s.endSec)}`,
                )
                .join(' · ')}</div>`
            : '';
        const initials = item.name.slice(0, 2).toUpperCase();
        const posterHtml = item.poster
          ? `<img class="lib-poster" src="${escapeHtml(item.poster)}" alt="${escapeHtml(item.name)}" referrerpolicy="no-referrer" loading="lazy" />`
          : `<div class="lib-poster" aria-hidden="true">${escapeHtml(initials)}</div>`;
        const barHtml =
          item.state.progressPercent > 0
            ? `<div class="progress-track" style="margin-top:6px; height:3px;"><div class="progress-fill" style="width:${item.state.progressPercent}%"></div></div>`
            : '';

        return `
          <div class="lib-item" role="button" tabindex="0" data-open-type="${escapeHtml(item.type)}" data-open-id="${escapeHtml(item.id)}">
            ${posterHtml}
            <div class="lib-info">
              <div class="lib-name">${escapeHtml(item.name)}</div>
              <div class="lib-sub">${escapeHtml(subLine)}</div>
              ${barHtml}
              ${skipSummary}
            </div>
          </div>
        `;
      })
      .join('');
  }

  private updateLibraryListOnly(): void {
    const listEl = this.bodyEl.querySelector<HTMLElement>('[data-lib-list]');
    if (listEl) {
      listEl.innerHTML = this.buildLibraryItemsHtml();
    }
  }

  private renderLibraryTab(): void {
    const lib = this.library;
    const sourceMap: Record<StremioLibrarySnapshot['source'], { label: string; cls: string }> = {
      cloud: { label: 'Synced (Stremio Cloud)', cls: 'ok' },
      'local-stremio': { label: 'Local Stremio Cache', cls: 'ok' },
      'web-session': { label: 'Web Session Cache', cls: 'warn' },
      none: { label: 'Not Synced', cls: 'muted' },
    };
    const status = sourceMap[lib.source];
    const userLabel = lib.user?.email || lib.user?.fullname || 'Local Session';
    const syncedTime = lib.syncedAt ? new Date(lib.syncedAt).toLocaleTimeString() : 'Never';

    this.bodyEl.innerHTML = `
      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Account Sync</h3>
          <span class="se-status ${status.cls}">${escapeHtml(status.label)}</span>
        </div>
        <div class="section-meta" style="margin-bottom:4px; color:var(--se-text-secondary);">${escapeHtml(userLabel)}</div>
        <div class="section-meta se-tabular" style="margin-bottom:12px;">
          Last synced ${escapeHtml(syncedTime)} · ${lib.totalItems} items · ${lib.addons.length} addons${lib.hydratedFromLocal ? ' · Imported locally' : ''}
        </div>
        ${lib.error ? `<div class="notice" style="margin-bottom:12px;">${escapeHtml(lib.error)}</div>` : ''}
        <div class="row-wrap">
          <button class="btn primary" data-action="sync-library" ${this.librarySyncing ? 'disabled' : ''}>
            ${SE_ICONS.refresh} ${this.librarySyncing ? 'Syncing...' : 'Sync Now'}
          </button>
          <button class="btn" data-action="reimport-local" title="Import profile, addons, settings, and library from local Stremio Desktop">
            Import Local
          </button>
        </div>
      </div>

      <div class="segmented" role="tablist" aria-label="Library category">
        <button class="seg-btn ${this.librarySubTab === 'watching' ? 'active' : ''}" data-subtab="watching" type="button">
          Watching (${lib.watching.length})
        </button>
        <button class="seg-btn ${this.librarySubTab === 'watchlist' ? 'active' : ''}" data-subtab="watchlist" type="button">
          Watchlist (${lib.watchlist.length})
        </button>
        <button class="seg-btn ${this.librarySubTab === 'watched' ? 'active' : ''}" data-subtab="watched" type="button">
          Watched (${lib.watched.length})
        </button>
        <button class="seg-btn ${this.librarySubTab === 'addons' ? 'active' : ''}" data-subtab="addons" type="button">
          Addons (${lib.addons.length})
        </button>
      </div>

      <input class="input" type="search" placeholder="Filter ${this.librarySubTab}..." value="${escapeHtml(this.librarySearch)}" data-lib-search aria-label="Filter library items" />

      <div style="display:flex; flex-direction:column; gap:8px;" data-lib-list>
        ${this.buildLibraryItemsHtml()}
      </div>
    `;

    this.bodyEl.querySelector('[data-action="sync-library"]')?.addEventListener('click', async () => {
      this.librarySyncing = true;
      if (this.isOpen && this.activeTab === 'library') this.renderTab();
      try {
        this.library = await this.bridge.syncLibrary();
      } finally {
        this.librarySyncing = false;
        if (this.isOpen && this.activeTab === 'library') this.renderTab();
      }
    });

    this.bodyEl.querySelector('[data-action="reimport-local"]')?.addEventListener('click', async () => {
      await this.bridge.reimportLocalStremio();
    });

    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-subtab]'))) {
      btn.addEventListener('click', () => {
        this.librarySubTab = btn.dataset.subtab as LibrarySubTab;
        this.renderTab();
      });
    }

    const openItem = (row: HTMLElement | null) => {
      if (!row) return;
      const type = row.dataset.openType || 'movie';
      const id = row.dataset.openId;
      if (!id) return;
      window.location.hash = `#/detail/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
      this.close();
    };

    const listEl = this.bodyEl.querySelector<HTMLElement>('[data-lib-list]');
    listEl?.addEventListener('click', (e) => {
      openItem((e.target as HTMLElement | null)?.closest<HTMLElement>('[data-open-id]') ?? null);
    });
    listEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-open-id]') ?? null;
        if (row) {
          e.preventDefault();
          openItem(row);
        }
      }
    });

    const searchInput = this.bodyEl.querySelector<HTMLInputElement>('[data-lib-search]');
    searchInput?.addEventListener('input', () => {
      this.librarySearch = searchInput.value;
      this.updateLibraryListOnly();
    });
  }

  private renderNowPlayingTab(): void {
    const snap = this.tracker.getSnapshot();
    const srv = this.serverStatus;
    const srvClass = srv?.online ? 'ok' : 'warn';
    const srvDetails = [
      srv?.managedByApp ? 'Managed' : null,
      srv?.keyframeSeekFixActive ? 'Keyframe Fix' : null,
      srv?.transcodeProfile ? `GPU ${srv.transcodeProfile}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const srvLabel = srv
      ? srv.online
        ? `Connected · 127.0.0.1:11470${srvDetails ? ` · ${srvDetails}` : ''}`
        : `Offline${srv.error ? ` · ${srv.error}` : ''}`
      : 'Checking...';

    const pct = snap.duration > 0 ? Math.min(100, (snap.currentTime / snap.duration) * 100) : 0;

    let mediaHtml = `<div class="empty">Not currently playing. Open a movie or episode to view live playback tracking and skip markers.</div>`;
    if (snap.isPlayerRoute && snap.media) {
      const m = snap.media;
      const epTag =
        m.season !== undefined && m.episode !== undefined
          ? `S${String(m.season).padStart(2, '0')}E${String(m.episode).padStart(2, '0')}`
          : m.type === 'movie'
            ? 'Movie'
            : '';
      const idText = m.imdbId ? m.imdbId : m.rawId;

      mediaHtml = `
        <div class="media-title">${escapeHtml(m.title || m.rawId)}</div>
        <div class="media-sub">
          ${[epTag, m.episodeTitle, idText].filter((v): v is string => Boolean(v)).map(escapeHtml).join(' · ')}
        </div>
        <div class="row">
          <span class="time-readout" data-live-time>${formatTimestamp(snap.currentTime)} / ${formatTimestamp(snap.duration)}</span>
          <span class="se-status ${snap.paused ? 'muted' : 'ok'}" data-live-state>${snap.paused ? 'Paused' : 'Playing'}</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" data-live-bar style="width: ${pct.toFixed(2)}%"></div>
        </div>
      `;
    }

    const sources = this.tracker.getLastSourcesQueried();
    let segmentsHtml = `<div class="empty">No skip segments loaded${sources.length ? ` · queried ${escapeHtml(sources.join(', '))}` : ''}.</div>`;
    if (snap.segments.length > 0) {
      segmentsHtml = `
        <div class="divider-list">
          ${snap.segments
            .map((seg) => {
              const isActive =
                snap.activeSegment?.type === seg.type &&
                snap.activeSegment?.startSec === seg.startSec;
              const conf =
                seg.confidence !== undefined ? ` · ${Math.round(seg.confidence * 100)}%` : '';
              return `
                <div class="seg-item ${isActive ? 'active' : ''}">
                  <div>
                    <div class="seg-name">${escapeHtml(SEGMENT_LABELS[seg.type])}${isActive ? ' · Active' : ''}</div>
                    <div class="seg-time">${formatTimestamp(seg.startSec)} – ${formatTimestamp(seg.endSec)} · ${escapeHtml(seg.source)}${conf}</div>
                  </div>
                  <div class="row-wrap">
                    <button class="btn compact" data-jump-sec="${seg.startSec}" title="Jump to start">Start</button>
                    <button class="btn compact primary" data-jump-sec="${seg.endSec}" title="Skip to end">Skip</button>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }

    const u = this.updateStatus;
    let updateStatusCls = 'muted';
    let updateStatusText = `v${u.currentVersion}`;
    let updateActionText = 'Check Updates';
    let updateActionId = 'check-updates';
    let updateActionDisabled = false;

    if (u.phase === 'checking') {
      updateStatusText = 'Checking GitHub...';
      updateActionDisabled = true;
    } else if (u.phase === 'available') {
      updateStatusCls = 'ok';
      updateStatusText = `v${u.availableVersion} available`;
      updateActionText = 'Update & Relaunch';
      updateActionId = 'install-update';
    } else if (u.phase === 'downloading') {
      updateStatusCls = 'warn';
      updateStatusText = `Downloading ${u.downloadPercent ?? 0}%`;
      updateActionDisabled = true;
    } else if (u.phase === 'downloaded') {
      updateStatusCls = 'ok';
      updateStatusText = `v${u.availableVersion} ready`;
      updateActionText = 'Relaunch Now';
      updateActionId = 'relaunch-update';
    } else if (u.phase === 'up-to-date') {
      updateStatusCls = 'ok';
      updateStatusText = `v${u.currentVersion} · Up to date`;
    } else if (u.phase === 'unsupported') {
      updateStatusText = `v${u.currentVersion} · Local build`;
    } else if (u.phase === 'error') {
      updateStatusCls = 'warn';
      updateStatusText = u.error ? u.error.slice(0, 48) : 'Check failed';
    }

    const mpv = this.mpvStatus;
    const mpvClass = mpv?.initialized ? 'ok' : mpv?.available ? 'muted' : 'warn';
    const modeLabel =
      mpv?.streamMode === 'direct-proxy'
        ? 'Direct Fast-Proxy'
        : mpv?.streamMode === 'direct'
          ? 'Direct'
          : mpv?.streamMode === 'local-torrent'
            ? 'Local Torrent'
            : mpv?.streamMode === 'hlsv2'
              ? 'HLSv2'
              : '';
    const loadTiming =
      typeof mpv?.lastLoadMs === 'number' && mpv.lastLoadMs > 0
        ? `${(mpv.lastLoadMs / 1000).toFixed(1)}s start`
        : '';
    const mpvLabel = mpv
      ? mpv.initialized
        ? [
            `libmpv ${mpv.mpvVersion ? mpv.mpvVersion.replace(/^mpv\s+/i, '').split('-')[0] : 'active'}`,
            mpv.hwdec,
            modeLabel,
            loadTiming,
          ]
            .filter(Boolean)
            .join(' · ')
        : mpv.available
          ? 'HTML5 Player (libmpv ready)'
          : 'HTML5 Player (Web mode)'
      : 'Detecting...';

    this.bodyEl.innerHTML = `
      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Live Playback</h3>
        </div>
        ${mediaHtml}
      </div>

      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Skip Markers</h3>
          <button class="btn compact" data-action="refetch-segments">${SE_ICONS.refresh} Refetch</button>
        </div>
        ${segmentsHtml}
      </div>

      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Subtitle Sync</h3>
          <button class="btn compact primary" data-action="auto-sync-subs" ${this.subSyncRunning ? 'disabled' : ''}>
            ${this.subSyncRunning ? 'Syncing...' : 'Auto-Sync'}
          </button>
        </div>
        <div class="section-meta" style="margin-bottom:10px;">
          ${
            this.lastSubSyncResult
              ? escapeHtml(this.lastSubSyncResult.message)
              : 'Aligns external subtitles using embedded reference tracks or speech detection.'
          }
        </div>
        <div class="row-wrap">
          <button class="btn compact se-mono" data-sub-nudge="-0.5">-0.5s</button>
          <button class="btn compact se-mono" data-sub-nudge="-0.1">-0.1s</button>
          <button class="btn compact se-mono" data-sub-reset>Reset (${(
            (this.subtitleFixer?.getActiveSelectedSubtitleInfo()?.kind === 'embedded'
              ? this.embeddedNudgeDelaySec
              : (this.subtitleFixer?.getExternalSubtitleDelaySec() ?? 0))
          ).toFixed(2)}s)</button>
          <button class="btn compact se-mono" data-sub-nudge="0.1">+0.1s</button>
          <button class="btn compact se-mono" data-sub-nudge="0.5">+0.5s</button>
        </div>
      </div>

      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Runtime &amp; Updates</h3>
          <button class="btn compact" data-action="probe-server">Recheck</button>
        </div>
        <div class="kv-row">
          <span class="kv-label">Streaming server</span>
          <span class="kv-val se-status ${srvClass}" title="${escapeHtml(srvLabel)}">${escapeHtml(srvLabel)}</span>
        </div>
        <div class="kv-row">
          <span class="kv-label">Video engine</span>
          <span class="kv-val se-status ${mpvClass}" title="${escapeHtml(mpvLabel)}">${escapeHtml(mpvLabel)}</span>
        </div>
        <div class="kv-row center">
          <span class="kv-label">Release</span>
          <div class="row-wrap" style="flex:1; justify-content:flex-end;">
            <span class="se-status ${updateStatusCls} se-tabular" style="white-space:normal; text-align:right; overflow-wrap:anywhere;">${escapeHtml(updateStatusText)}</span>
            <button class="btn compact ${updateActionId !== 'check-updates' ? 'primary' : ''}" data-action="${updateActionId}" ${updateActionDisabled ? 'disabled' : ''}>
              ${escapeHtml(updateActionText)}
            </button>
          </div>
        </div>
      </div>
    `;

    const liveMediaKey = buildMediaEpisodeKey(snap.media);
    if (liveMediaKey !== this.lastNudgeMediaKey) {
      this.lastNudgeMediaKey = liveMediaKey;
      this.embeddedNudgeDelaySec = 0;
    }

    this.bodyEl.querySelector('[data-action="auto-sync-subs"]')?.addEventListener('click', () => {
      void this.runAutoSyncSubtitles();
    });
    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-sub-nudge]'))) {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.subNudge || 0);
        const activeKind = this.subtitleFixer?.getActiveSelectedSubtitleInfo()?.kind ?? 'none';
        const hasRetimed = Boolean(this.subtitleFixer?.getHasRetimedMpvSub());
        const cur =
          activeKind === 'embedded' || hasRetimed
            ? this.embeddedNudgeDelaySec
            : (this.subtitleFixer?.getExternalSubtitleDelaySec() ?? 0);
        const action = resolveSubtitleDelayAction({
          activeSubKind: activeKind,
          hasRetimedMpvSub: hasRetimed,
          requestedDelaySec: cur + delta,
          isReset: false,
        });
        let appliedViaStremio = false;
        if (action.applyExternalDelay) {
          appliedViaStremio = Boolean(this.subtitleFixer?.setExternalSubtitleDelaySec(action.delaySec));
        }
        if (action.applyMpvSubDelay || (action.fallbackToMpvIfExternalUnapplied && !appliedViaStremio)) {
          if (activeKind === 'embedded' || hasRetimed) {
            this.embeddedNudgeDelaySec = action.delaySec;
          }
          void this.bridge.mpvSetSubDelay(action.delaySec);
        }
        this.renderTab();
      });
    }
    this.bodyEl.querySelector('[data-sub-reset]')?.addEventListener('click', () => {
      this.embeddedNudgeDelaySec = 0;
      this.subtitleFixer?.setExternalSubtitleDelaySec(0);
      void this.bridge.mpvSetSubDelay(0);
      this.lastSubSyncResult = null;
      this.renderTab();
    });

    this.bodyEl.querySelector('[data-action="probe-server"]')?.addEventListener('click', () => {
      void this.refreshServerStatus();
    });
    this.bodyEl.querySelector('[data-action="check-updates"]')?.addEventListener('click', () => {
      void this.bridge.checkForUpdates();
    });
    this.bodyEl.querySelector('[data-action="install-update"]')?.addEventListener('click', () => {
      void this.bridge.downloadAndInstallUpdate();
    });
    this.bodyEl.querySelector('[data-action="relaunch-update"]')?.addEventListener('click', () => {
      void this.bridge.quitAndInstallUpdate();
    });
    this.bodyEl.querySelector('[data-action="refetch-segments"]')?.addEventListener('click', () => {
      void this.tracker.refreshSegments();
    });
    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-jump-sec]'))) {
      btn.addEventListener('click', () => {
        const sec = Number(btn.dataset.jumpSec);
        if (Number.isFinite(sec)) this.tracker.seek(sec);
      });
    }
  }

  private updateLiveNowPlayingMetrics(snap: PlaybackSnapshot): void {
    const timeEl = this.bodyEl.querySelector<HTMLElement>('[data-live-time]');
    const stateEl = this.bodyEl.querySelector<HTMLElement>('[data-live-state]');
    const barEl = this.bodyEl.querySelector<HTMLElement>('[data-live-bar]');
    if (!timeEl || !stateEl || !barEl) return;

    timeEl.textContent = `${formatTimestamp(snap.currentTime)} / ${formatTimestamp(snap.duration)}`;
    stateEl.textContent = snap.paused ? 'Paused' : 'Playing';
    stateEl.className = `se-status ${snap.paused ? 'muted' : 'ok'}`;
    const pct = snap.duration > 0 ? Math.min(100, (snap.currentTime / snap.duration) * 100) : 0;
    barEl.style.width = `${pct.toFixed(2)}%`;
  }

  private updateWatchPartyLiveInPlace(): boolean {
    const wp = this.watchPartyState;
    const isActive = wp.status === 'connected' || wp.status === 'connecting';
    const activeContainer = this.bodyEl.querySelector<HTMLElement>('[data-wp-active-view]');
    if (!isActive || !activeContainer) return false;
    if (activeContainer.dataset.wpRoom !== (wp.roomCode || '')) return false;
    const remoteSig = wp.remotePlayback
      ? `${wp.remotePlayback.imdbId}:${wp.remotePlayback.videoId || ''}:${wp.remotePlayback.title || ''}`
      : '';
    if ((activeContainer.dataset.wpRemote || '') !== remoteSig) return false;

    const statusEl = activeContainer.querySelector<HTMLElement>('[data-wp-status-pill]');
    if (statusEl) {
      statusEl.className = `se-status ${wp.status === 'connected' ? 'ok' : 'warn'} se-tabular`;
      statusEl.textContent =
        wp.status === 'connected'
          ? `Connected${wp.latencyMs ? ` · ${wp.latencyMs}ms` : ''}`
          : 'Connecting...';
    }

    const membersCount = activeContainer.querySelector<HTMLElement>('[data-wp-members-count]');
    if (membersCount) membersCount.textContent = `Members (${wp.members.length})`;

    const membersList = activeContainer.querySelector<HTMLElement>('[data-wp-members-list]');
    if (membersList) {
      membersList.innerHTML = wp.members
        .map(
          (m) => `
          <div class="divider-row row">
            <span class="setting-label" style="min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(m.nickname)}">${escapeHtml(m.nickname)}${m.clientId === wp.clientId ? ' (You)' : ''}</span>
            <span class="se-status ${m.isHost ? 'ok' : 'muted'}" style="flex-shrink:0;">${m.isHost ? 'Host' : 'Guest'}</span>
          </div>
        `,
        )
        .join('');
    }

    const chatScroll = activeContainer.querySelector<HTMLElement>('[data-wp-chat-scroll]');
    if (chatScroll) {
      chatScroll.innerHTML =
        wp.chat.length === 0
          ? `<div class="empty">No messages yet.</div>`
          : wp.chat
              .slice(-25)
              .map((m) =>
                m.system
                  ? `<div class="chat-msg sys">${escapeHtml(m.text)}</div>`
                  : `<div class="chat-msg"><strong>${escapeHtml(m.nickname)}</strong> ${escapeHtml(m.text)}</div>`,
              )
              .join('');
      chatScroll.scrollTop = chatScroll.scrollHeight;
    }

    const hostToggle = activeContainer.querySelector<HTMLInputElement>('[data-wp-toggle-host-only]');
    if (hostToggle) hostToggle.checked = wp.hostOnlyControl;
    const hostHint = activeContainer.querySelector<HTMLElement>('[data-wp-policy-hint]');
    if (hostHint) {
      hostHint.textContent = wp.isHost
        ? wp.hostOnlyControl
          ? 'Only Host controls playback'
          : 'Shared control: anyone can pause or seek'
        : wp.hostOnlyControl
          ? 'Host-only control is active.'
          : 'Shared control is active.';
    }

    return true;
  }

  private renderWatchPartyTab(): void {
    const wp = this.watchPartyState;
    const isActive = wp.status === 'connected' || wp.status === 'connecting';

    if (!isActive) {
      this.bodyEl.innerHTML = `
        <div class="section">
          <div class="section-head">
            <h3 class="section-title">Start a Watch Party</h3>
            <span class="se-status ok">End-to-end encrypted</span>
          </div>
          <div class="section-meta" style="margin-bottom:12px;">
            Create a private room with a 6-character code and invite link. Syncs play, pause, seek, and episode without sharing stream credentials.
          </div>
          <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:12px;">
            <input class="input" type="text" placeholder="Your display name" value="${escapeHtml(this.settings.watchParty.nickname)}" data-wp-nick aria-label="Display name" />
            <div class="setting-row" style="border-top:none; padding:4px 0;">
              <div>
                <div class="setting-label">Host-Only Control</div>
                <div class="setting-hint">Restrict pause and seek to the host (toggleable live)</div>
              </div>
              <label class="switch">
                <input type="checkbox" data-wp-host-only ${this.settings.watchParty.hostOnlyControl ? 'checked' : ''} />
                <span class="slider"></span>
              </label>
            </div>
          </div>
          ${wp.error ? `<div class="notice" style="margin-bottom:12px;">${escapeHtml(wp.error)}</div>` : ''}
          <button class="btn primary" style="width:100%;" data-wp-create ${this.partyBusy ? 'disabled' : ''}>
            ${this.partyBusy ? 'Creating room...' : 'Start Watch Party'}
          </button>
        </div>

        <div class="section">
          <div class="section-head">
            <h3 class="section-title">Join an Existing Room</h3>
          </div>
          <div style="display:flex; gap:8px;">
            <input class="input" type="text" placeholder="Room code (e.g. K7M-4NP) or invite link" value="${escapeHtml(this.partyJoinDraftCode)}" data-wp-join-code aria-label="Room code or invite link" />
            <button class="btn primary" data-wp-join ${this.partyBusy ? 'disabled' : ''}>Join</button>
          </div>
        </div>
      `;

      const nickInput = this.bodyEl.querySelector<HTMLInputElement>('[data-wp-nick]');
      const hostOnlyInput = this.bodyEl.querySelector<HTMLInputElement>('[data-wp-host-only]');
      const codeInput = this.bodyEl.querySelector<HTMLInputElement>('[data-wp-join-code]');
      codeInput?.addEventListener('input', () => {
        this.partyJoinDraftCode = codeInput.value;
      });

      this.bodyEl.querySelector('[data-wp-create]')?.addEventListener('click', async () => {
        if (this.partyBusy) return;
        this.partyBusy = true;
        this.renderTab();
        try {
          const nickname = nickInput?.value.trim() || this.settings.watchParty.nickname;
          const hostOnlyControl = hostOnlyInput?.checked ?? true;
          await this.saveSettingsPatch({
            watchParty: { ...this.settings.watchParty, nickname, hostOnlyControl },
          });
          const next = await this.bridge.createWatchParty({ nickname, hostOnlyControl });
          this.watchPartyState = next;
        } finally {
          this.partyBusy = false;
          if (this.isOpen && this.activeTab === 'party') this.renderTab();
        }
      });

      this.bodyEl.querySelector('[data-wp-join]')?.addEventListener('click', async () => {
        if (this.partyBusy) return;
        const code = codeInput?.value.trim() || '';
        if (!code) return;
        this.partyBusy = true;
        this.renderTab();
        try {
          const nickname = nickInput?.value.trim() || this.settings.watchParty.nickname;
          await this.saveSettingsPatch({
            watchParty: { ...this.settings.watchParty, nickname },
          });
          this.partyJoinDraftCode = '';
          const next = await this.bridge.joinWatchParty({ code, nickname });
          this.watchPartyState = next;
        } finally {
          this.partyBusy = false;
          if (this.isOpen && this.activeTab === 'party') this.renderTab();
        }
      });
      return;
    }

    const membersHtml = wp.members
      .map(
        (m) => `
        <div class="divider-row row">
          <span class="setting-label" style="min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(m.nickname)}">${escapeHtml(m.nickname)}${m.clientId === wp.clientId ? ' (You)' : ''}</span>
          <span class="se-status ${m.isHost ? 'ok' : 'muted'}" style="flex-shrink:0;">${m.isHost ? 'Host' : 'Guest'}</span>
        </div>
      `,
      )
      .join('');

    const chatHtml =
      wp.chat.length === 0
        ? `<div class="empty">No messages yet.</div>`
        : wp.chat
            .slice(-25)
            .map((m) =>
              m.system
                ? `<div class="chat-msg sys">${escapeHtml(m.text)}</div>`
                : `<div class="chat-msg"><strong>${escapeHtml(m.nickname)}</strong> ${escapeHtml(m.text)}</div>`,
            )
            .join('');

    const remoteSig = wp.remotePlayback
      ? `${wp.remotePlayback.imdbId}:${wp.remotePlayback.videoId || ''}:${wp.remotePlayback.title || ''}`
      : '';

    this.bodyEl.innerHTML = `
      <div data-wp-active-view data-wp-room="${escapeHtml(wp.roomCode || '')}" data-wp-remote="${escapeHtml(remoteSig)}" style="display:flex; flex-direction:column; gap:16px;">
        <div class="section">
          <div class="section-head">
            <h3 class="section-title">Active Room</h3>
            <span class="se-status ${wp.status === 'connected' ? 'ok' : 'warn'} se-tabular" data-wp-status-pill>${wp.status === 'connected' ? `Connected${wp.latencyMs ? ` · ${wp.latencyMs}ms` : ''}` : 'Connecting...'}</span>
          </div>
          <div class="room-code">${escapeHtml(wp.roomCode || '')}</div>
          <div style="text-align:center; font-size:12px; color:var(--se-ok-text); min-height:18px; margin-bottom:10px;" data-wp-copy-feedback>${escapeHtml(this.partyCopyFeedback)}</div>
          <div class="row" style="margin-bottom:12px;">
            <button class="btn primary" style="flex:1; min-width:0;" data-wp-copy-code>${SE_ICONS.copy} <span class="btn-truncate">Copy Code</span></button>
            <button class="btn" style="flex:1; min-width:0;" data-wp-copy-link><span class="btn-truncate">Copy Invite Link</span></button>
          </div>
          ${
            wp.isHost
              ? `<div class="setting-row">
                  <div>
                    <div class="setting-label">Host-Only Control</div>
                    <div class="setting-hint" data-wp-policy-hint>${wp.hostOnlyControl ? 'Only Host controls playback' : 'Shared control: anyone can pause or seek'}</div>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-wp-toggle-host-only ${wp.hostOnlyControl ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>`
              : `<div class="section-meta" style="margin-bottom:10px;" data-wp-policy-hint>${wp.hostOnlyControl ? 'Host-only control is active.' : 'Shared control is active.'}</div>`
          }
          ${
            wp.remotePlayback
              ? `<button class="btn primary" style="width:100%; margin-top:8px;" data-wp-open-remote title="${escapeHtml(wp.remotePlayback.title || wp.remotePlayback.imdbId)}">
                  <span class="btn-truncate">Watch With Party (${escapeHtml(wp.remotePlayback.title || wp.remotePlayback.imdbId)})</span>
                </button>`
              : ''
          }
          <button class="btn danger" style="width:100%; margin-top:10px;" data-wp-leave>Leave Party</button>
        </div>

        <div class="section">
          <div class="section-head">
            <h3 class="section-title" data-wp-members-count>Members (${wp.members.length})</h3>
          </div>
          <div class="divider-list" data-wp-members-list>${membersHtml}</div>
        </div>

        <div class="section">
          <div class="section-head">
            <h3 class="section-title">Encrypted Chat</h3>
          </div>
          <div class="chat-scroll" data-wp-chat-scroll>${chatHtml}</div>
          <form style="display:flex; gap:8px;" data-wp-chat-form>
            <input class="input" type="text" placeholder="Write a message..." maxlength="240" data-wp-chat-input aria-label="Party chat message" />
            <button class="btn primary" type="submit">Send</button>
          </form>
        </div>
      </div>
    `;

    const setCopyFeedback = (msg: string) => {
      this.partyCopyFeedback = msg;
      const fb = this.bodyEl.querySelector<HTMLElement>('[data-wp-copy-feedback]');
      if (fb) fb.textContent = msg;
      window.setTimeout(() => {
        if (this.partyCopyFeedback === msg) {
          this.partyCopyFeedback = '';
          const curFb = this.bodyEl.querySelector<HTMLElement>('[data-wp-copy-feedback]');
          if (curFb) curFb.textContent = '';
        }
      }, 2200);
    };

    this.bodyEl.querySelector('[data-wp-copy-code]')?.addEventListener('click', async () => {
      if (wp.roomCode) {
        await navigator.clipboard.writeText(wp.roomCode).catch(() => {});
        setCopyFeedback(`Copied code ${wp.roomCode}`);
      }
    });
    this.bodyEl.querySelector('[data-wp-copy-link]')?.addEventListener('click', async () => {
      if (wp.inviteLink) {
        await navigator.clipboard.writeText(wp.inviteLink).catch(() => {});
        setCopyFeedback('Copied invite link');
      }
    });
    this.bodyEl.querySelector<HTMLInputElement>('[data-wp-toggle-host-only]')?.addEventListener('change', async (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      this.watchPartyState = await this.bridge.setWatchPartyHostOnly(checked);
      if (this.isOpen && this.activeTab === 'party' && !this.updateWatchPartyLiveInPlace()) {
        this.renderTab();
      }
    });
    this.bodyEl.querySelector('[data-wp-open-remote]')?.addEventListener('click', () => {
      const rp = this.watchPartyState.remotePlayback;
      if (!rp) return;
      this.close();
      if (this.onJoinRemotePlayback) {
        this.onJoinRemotePlayback();
        return;
      }
      const hash =
        rp.type === 'series' && rp.videoId && rp.videoId.includes(':')
          ? `#/detail/series/${encodeURIComponent(rp.imdbId)}/${encodeURIComponent(rp.videoId)}`
          : `#/detail/${encodeURIComponent(rp.type)}/${encodeURIComponent(rp.imdbId)}`;
      window.location.hash = hash;
    });
    this.bodyEl.querySelector('[data-wp-leave]')?.addEventListener('click', async () => {
      if (this.partyBusy) return;
      this.partyBusy = true;
      try {
        this.watchPartyState = await this.bridge.leaveWatchParty();
      } finally {
        this.partyBusy = false;
        if (this.isOpen && this.activeTab === 'party') this.renderTab();
      }
    });
    const chatForm = this.bodyEl.querySelector<HTMLFormElement>('[data-wp-chat-form]');
    chatForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = this.bodyEl.querySelector<HTMLInputElement>('[data-wp-chat-input]');
      const text = input?.value.trim() ?? '';
      if (!text) return;
      if (input) input.value = '';
      void this.bridge.sendWatchPartyChat(text);
    });
    const scrollEl = this.bodyEl.querySelector<HTMLElement>('[data-wp-chat-scroll]');
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
  }

  private formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${bytes} B`;
  }

  private renderDownloadsTab(): void {
    const dl = this.downloadsState;
    const activeCount = dl.items.filter((i) => i.status === 'downloading' || i.status === 'queued').length;

    const itemsHtml =
      dl.items.length === 0
        ? `<div class="empty">No offline downloads yet. Choose Offline on any Recommended Stream to save a video locally.</div>`
        : `<div class="divider-list">${dl.items
            .map((item) => {
              const pct =
                item.totalBytes > 0
                  ? Math.min(100, Math.round((item.bytesDownloaded / item.totalBytes) * 100))
                  : item.status === 'completed'
                    ? 100
                    : 0;
              const speedStr =
                item.status === 'downloading' && item.speedBytesPerSec > 0
                  ? `${this.formatBytes(item.speedBytesPerSec)}/s`
                  : '';
              const etaStr =
                item.status === 'downloading' && item.etaSeconds
                  ? `${Math.floor(item.etaSeconds / 60)}m ${item.etaSeconds % 60}s left`
                  : '';
              const statusCls =
                item.status === 'completed'
                  ? 'ok'
                  : item.status === 'downloading'
                    ? 'warn'
                    : item.status === 'error'
                      ? 'err'
                      : 'muted';
              const isPlayingOffline = this.activeOfflineFilePath === item.filePath;
              const statsLine = [
                `${this.formatBytes(item.bytesDownloaded)}${item.totalBytes > 0 ? ` / ${this.formatBytes(item.totalBytes)} (${pct}%)` : ''}`,
                speedStr,
                etaStr,
                item.subtitlePaths.length > 0 ? `${item.subtitlePaths.length} sub saved` : '',
              ]
                .filter(Boolean)
                .join(' · ');

              return `
                <div class="divider-row">
                  <div class="row">
                    <div class="lib-name" style="min-width:0; flex:1;" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
                    <span class="se-status ${statusCls}" style="flex-shrink:0;">${escapeHtml(item.status)}</span>
                  </div>
                  <div class="lib-sub se-tabular">${escapeHtml(statsLine)}</div>
                  ${item.error ? `<div style="font-size:11.5px; color:var(--se-err-text); margin-top:4px; overflow-wrap:anywhere;">${escapeHtml(item.error)}</div>` : ''}
                  ${
                    item.status === 'downloading' || item.status === 'paused'
                      ? `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>`
                      : ''
                  }
                  <div class="row-wrap" style="margin-top:9px;">
                    ${
                      item.status === 'completed'
                        ? isPlayingOffline
                          ? `<button class="btn compact" data-dl-stop-offline="1">Stop Offline</button>`
                          : `<button class="btn compact primary" data-dl-play="${escapeHtml(item.id)}">${SE_ICONS.play} Play Offline</button>`
                        : ''
                    }
                    ${
                      item.status === 'downloading' || item.status === 'queued'
                        ? `<button class="btn compact" data-dl-pause="${escapeHtml(item.id)}">Pause</button>`
                        : ''
                    }
                    ${
                      item.status === 'paused' || item.status === 'error'
                        ? `<button class="btn compact primary" data-dl-resume="${escapeHtml(item.id)}">Resume</button>`
                        : ''
                    }
                    ${
                      item.status === 'downloading' || item.status === 'queued' || item.status === 'paused'
                        ? `<button class="btn compact danger" data-dl-cancel="${escapeHtml(item.id)}">Cancel</button>`
                        : `<button class="btn compact danger" data-dl-delete="${escapeHtml(item.id)}">Delete</button>`
                    }
                  </div>
                </div>
              `;
            })
            .join('')}</div>`;

    this.bodyEl.innerHTML = `
      <div class="section">
        <div class="section-head">
          <h3 class="section-title se-tabular">Offline Downloads (${dl.items.length}${activeCount > 0 ? ` · ${activeCount} active` : ''})</h3>
          <div class="row-wrap">
            <button class="btn compact" data-dl-choose-dir>Folder</button>
            <button class="btn compact" data-dl-open-folder>Open</button>
          </div>
        </div>
        <div class="section-meta se-mono" style="margin-bottom:14px; font-size:11px; word-break:break-all;">${escapeHtml(dl.directory || 'Default Videos folder')}</div>
        ${
          this.offlinePlayError
            ? `<div style="margin-bottom:12px; padding:9px 11px; border-radius:var(--se-radius-sm); background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.34); color:var(--se-err-text); font-size:12px;">${escapeHtml(this.offlinePlayError)}</div>`
            : ''
        }
        ${itemsHtml}
      </div>
    `;

    this.bodyEl.querySelector('[data-dl-open-folder]')?.addEventListener('click', () => {
      void this.bridge.openDownloadsFolder();
    });
    this.bodyEl.querySelector('[data-dl-choose-dir]')?.addEventListener('click', () => {
      void this.bridge.chooseDownloadDirectory();
    });
    this.bodyEl.querySelector('[data-dl-stop-offline]')?.addEventListener('click', () => {
      this.activeOfflineFilePath = null;
      this.offlinePlayError = '';
      if (this.onStopOfflineItem) {
        this.onStopOfflineItem();
      } else {
        void this.bridge.mpvStopLocalFile();
      }
      this.updateFabSubtlety(this.tracker.getSnapshot());
      this.renderTab();
    });

    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-dl-play]'))) {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.dlPlay;
        const item = this.downloadsState.items.find((i) => i.id === id);
        if (!item) return;
        this.offlinePlayError = '';
        const res = this.onPlayOfflineItem
          ? await this.onPlayOfflineItem(item)
          : await this.bridge.mpvPlayLocalFile(item.filePath, item.subtitlePaths);
        if (res.ok) {
          this.activeOfflineFilePath = item.filePath;
          this.close();
          this.updateFabSubtlety(this.tracker.getSnapshot());
        } else {
          this.offlinePlayError = res.error || 'Could not start offline playback.';
          this.renderTab();
        }
      });
    }
    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-dl-pause]'))) {
      btn.addEventListener('click', () => {
        if (btn.dataset.dlPause) void this.bridge.pauseDownload(btn.dataset.dlPause);
      });
    }
    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-dl-resume]'))) {
      btn.addEventListener('click', () => {
        if (btn.dataset.dlResume) void this.bridge.resumeDownload(btn.dataset.dlResume);
      });
    }
    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-dl-cancel]'))) {
      btn.addEventListener('click', () => {
        if (btn.dataset.dlCancel) void this.bridge.cancelDownload(btn.dataset.dlCancel);
      });
    }
    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-dl-delete]'))) {
      btn.addEventListener('click', () => {
        if (btn.dataset.dlDelete) void this.bridge.removeDownload(btn.dataset.dlDelete, true);
      });
    }
  }

  private renderSkipTab(): void {
    const s = this.settings.skip;
    const sec = this.settingsSection;
    const show = (id: Exclude<SettingsSection, 'all'>) => sec === 'all' || sec === id;

    const rowsHtml = SEGMENT_ORDER.map(
      (type) => `
        <tr>
          <td>${escapeHtml(SEGMENT_LABELS[type])}</td>
          <td>
            <label class="switch">
              <input type="checkbox" data-seg-show="${type}" ${s.types[type] ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </td>
          <td>
            <label class="switch">
              <input type="checkbox" data-seg-auto="${type}" ${s.autoSkip[type] ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </td>
        </tr>
      `,
    ).join('');

    this.bodyEl.innerHTML = `
      <div class="segmented" role="tablist" aria-label="Settings category">
        ${SETTINGS_SECTIONS.map(
          (item) =>
            `<button class="seg-btn ${sec === item.id ? 'active' : ''}" data-settings-sec="${item.id}" type="button">${item.label}</button>`,
        ).join('')}
      </div>

      ${
        show('skip')
          ? `
        <div class="section">
          <div class="section-head"><h3 class="section-title">Skip Overlay</h3></div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Enable Skip Overlay</div>
              <div class="setting-hint">Queries IntroDB and AniSkip for segment timestamps</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-skip-master ${s.enabled ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>

          <div class="setting-row">
            <div>
              <div class="setting-label">Skip Hotkey</div>
              <div class="setting-hint">Press while the Skip button is visible</div>
            </div>
            <button class="btn compact primary se-mono" data-action="bind-hotkey">
              ${this.capturingHotkey ? 'Press a key...' : escapeHtml(s.hotkey)}
            </button>
          </div>

          <div class="setting-row">
            <div>
              <div class="setting-label">Auto-Skip Countdown: <span class="se-mono" data-auto-delay-label>${s.autoSkipDelaySec}s</span></div>
              <div class="setting-hint">Delay before auto-skipping (0s skips immediately)</div>
            </div>
            <input class="slider-input" type="range" min="0" max="10" step="1" value="${s.autoSkipDelaySec}" data-auto-delay />
          </div>

          <div class="setting-row">
            <div>
              <div class="setting-label">Show Undo Toast</div>
              <div class="setting-hint">Allows jumping back if a release is offset</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-undo-toast ${s.showUndoToast ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
        </div>

        <div class="section">
          <div class="section-head"><h3 class="section-title">Segment Rules</h3></div>
          <table class="seg-table">
            <thead>
              <tr>
                <th>Segment</th>
                <th>Show Button</th>
                <th>Auto-Skip</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      `
          : ''
      }

      ${
        show('player')
          ? `
        <div class="section">
          <div class="section-head"><h3 class="section-title">Player Engine &amp; Up Next</h3></div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Native libmpv Player</div>
              <div class="setting-hint">Direct MKV playback with HEVC 10-bit, ASS, chapters, and instant seek</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-use-libmpv ${this.settings.player.useLibmpv ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          ${
            this.mpvStatus && this.mpvStatus.available && this.mpvStatus.enabled !== this.settings.player.useLibmpv
              ? `<div class="setting-row">
                  <div class="setting-hint" style="color:var(--se-warn-text);">Restart required to switch player engine</div>
                  <button class="btn compact primary" data-action="relaunch-app">Relaunch Now</button>
                </div>`
              : ''
          }
          <div class="setting-row">
            <div>
              <div class="setting-label">Preload Next Episode</div>
              <div class="setting-hint">Warms up the next episode stream during the outro or final 90s</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-preload-next ${this.settings.player.preloadNextEpisode ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Auto-Play Next Episode</div>
              <div class="setting-hint">Starts a 10-second countdown on the Up Next card</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-autoplay-next ${this.settings.player.autoPlayNextEpisode ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
        </div>

        <div class="section">
          <div class="section-head"><h3 class="section-title">Anime4K GPU Upscaling</h3></div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Shader Preset</div>
              <div class="setting-hint">Real-time GLSL shaders on libmpv (Ctrl+Shift+U)</div>
            </div>
            <select class="select" data-anime-upscale-preset>
              <option value="off" ${this.settings.player.animeUpscalePreset === 'off' ? 'selected' : ''}>Off</option>
              <option value="mode_a" ${this.settings.player.animeUpscalePreset === 'mode_a' ? 'selected' : ''}>Mode A (Fast)</option>
              <option value="mode_aa" ${this.settings.player.animeUpscalePreset === 'mode_aa' ? 'selected' : ''}>Mode A+A (Quality)</option>
              <option value="mode_b" ${this.settings.player.animeUpscalePreset === 'mode_b' ? 'selected' : ''}>Mode B (Soft/Deblur)</option>
              <option value="mode_ca" ${this.settings.player.animeUpscalePreset === 'mode_ca' ? 'selected' : ''}>Mode C+A (Denoise)</option>
            </select>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Auto-Enable for Anime Only</div>
              <div class="setting-hint">Turns Anime4K on for anime and off for live-action</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-anime-upscale-auto ${this.settings.player.animeUpscaleAutoForAnime ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
        </div>
      `
          : ''
      }

      ${
        show('streams')
          ? `
        <div class="section">
          <div class="section-head"><h3 class="section-title">Recommended Stream Picker</h3></div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Show Recommended Stream Card</div>
              <div class="setting-hint">Ranks streams by embedded subtitles, cached debrid, seeders, and resolution</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-picker-enabled ${this.settings.streamPicker.enabled ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Preferred Embedded Subtitle</div>
              <div class="setting-hint">Prioritizes streams containing this subtitle language</div>
            </div>
            <select class="select" data-picker-lang>
              ${SUPPORTED_SUB_LANGUAGES.map(
                (l) =>
                  `<option value="${escapeHtml(l.code)}" ${this.settings.streamPicker.preferredSubLang === l.code ? 'selected' : ''}>${escapeHtml(l.label)}</option>`,
              ).join('')}
            </select>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Prefer Cached Debrid</div>
              <div class="setting-hint">Boosts instant cached debrid streams for immediate startup</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-picker-debrid ${this.settings.streamPicker.preferCachedDebrid ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Stop After Verified Matches</div>
              <div class="setting-hint">Checks hinted streams 1-by-1 and stops as soon as this many verified matches are found</div>
            </div>
            <select class="select" data-picker-stop-after>
              <option value="1" ${this.settings.streamPicker.stopAfterVerifiedCount === 1 ? 'selected' : ''}>1 match (Fastest)</option>
              <option value="2" ${this.settings.streamPicker.stopAfterVerifiedCount === 2 ? 'selected' : ''}>2 matches</option>
              <option value="3" ${this.settings.streamPicker.stopAfterVerifiedCount === 3 ? 'selected' : ''}>3 matches</option>
            </select>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Hint-First Probing on Cached TorBox</div>
              <div class="setting-hint">Checks hinted [TB+] streams 1-by-1 with early-stop &amp; error breaker; uncached &amp; unhinted links are never touched</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-picker-torbox-hints ${this.settings.streamPicker.probeCachedTorBox ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Max Sequential Lookups: <span class="se-mono" data-probe-lookups-label>${this.settings.streamPicker.maxProbeLookups === 0 ? 'Off' : this.settings.streamPicker.maxProbeLookups}</span></div>
              <div class="setting-hint">Upper cap (0–30) if early-stop has not matched yet; cached TorBox is always tightly capped</div>
            </div>
            <input class="slider-input" type="range" min="0" max="30" step="5" value="${this.settings.streamPicker.maxProbeLookups}" data-probe-lookups-slider />
          </div>
        </div>
      `
          : ''
      }

      ${
        show('subtitles')
          ? `
        <div class="section">
          <div class="section-head"><h3 class="section-title">Subtitles &amp; Smart Assist</h3></div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Subtitle Style Preset</div>
              <div class="setting-hint">Includes bundled Cairo and Tajawal Arabic typography</div>
            </div>
            <select class="select" data-sub-style-preset>
              ${SUBTITLE_PRESET_LIST.map(
                (p) =>
                  `<option value="${escapeHtml(p.id)}" ${this.settings.subtitles.stylePreset === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`,
              ).join('')}
            </select>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Auto-Verify Top 10 External Subtitles</div>
              <div class="setting-hint">Deduplicates, repairs CP1256 encoding and FPS drift, and picks the best synced track</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-sub-auto-verify ${this.settings.subtitles.autoVerifyExternalBatch ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Smart Auto-Pick Best Subtitle</div>
              <div class="setting-hint">Selects preferred-language track on play (press V to cycle)</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-sub-smart-pick ${this.settings.subtitles.smartAutoPick ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Fix Overlapping &amp; Positioned Cues</div>
              <div class="setting-hint">Prevents cue collisions, preserves positioning, and improves RTL punctuation</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-sub-fix ${this.settings.subtitles.fixOverlapsAndPosition ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">ASS Subtitle Size: <span class="se-mono" data-ass-size-label>${this.settings.subtitles.assFontSizePercent}%</span></div>
              <div class="setting-hint">Live-scales ASS/SSA text</div>
            </div>
            <div class="row-wrap">
              <input class="slider-input" style="width:92px;" type="range" min="50" max="250" step="5" value="${this.settings.subtitles.assFontSizePercent}" data-ass-size-slider />
              <button class="btn compact se-mono" data-action="reset-ass-size" title="Reset to 100%">100%</button>
            </div>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Auto-Sync External Subtitles on Load</div>
              <div class="setting-hint">Aligns newly loaded subtitles using embedded tracks or speech</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-sub-autosync ${this.settings.subtitles.autoSyncExternalOnLoad ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
        </div>
      `
          : ''
      }

      ${
        show('home')
          ? `
        <div class="section">
          <div class="section-head"><h3 class="section-title">Home &amp; Discovery</h3></div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Watchlist Row on Home</div>
              <div class="setting-hint">Displays your Watchlist directly beneath Continue Watching</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-home-watchlist ${this.settings.home.showWatchlistRow ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">Recommended For You Row</div>
              <div class="setting-hint">Personalized suggestions from AniList and Cinemeta</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-home-recs ${this.settings.home.showRecommendedRow ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="setting-row">
            <div>
              <div class="setting-label">More Like This on Title Pages</div>
              <div class="setting-hint">Shows similar movies, series, and anime on every detail view</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-home-morelikethis ${this.settings.home.showMoreLikeThis ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
        </div>
      `
          : ''
      }
    `;

    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-settings-sec]'))) {
      btn.addEventListener('click', () => {
        this.settingsSection = btn.dataset.settingsSec as SettingsSection;
        this.renderTab(true);
      });
    }

    this.bodyEl.querySelector<HTMLInputElement>('[data-skip-master]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({ skip: { ...this.settings.skip, enabled: checked } });
    });

    this.bodyEl.querySelector('[data-action="bind-hotkey"]')?.addEventListener('click', () => {
      this.capturingHotkey = true;
      this.renderTab();
    });

    const autoDelayInput = this.bodyEl.querySelector<HTMLInputElement>('[data-auto-delay]');
    autoDelayInput?.addEventListener('input', () => {
      const lbl = this.bodyEl.querySelector<HTMLElement>('[data-auto-delay-label]');
      if (lbl) lbl.textContent = `${autoDelayInput.value}s`;
    });
    autoDelayInput?.addEventListener('change', () => {
      const val = Number(autoDelayInput.value);
      void this.saveSettingsPatch({ skip: { ...this.settings.skip, autoSkipDelaySec: val } });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-undo-toast]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({ skip: { ...this.settings.skip, showUndoToast: checked } });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-use-libmpv]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({ player: { ...this.settings.player, useLibmpv: checked } });
    });

    this.bodyEl.querySelector('[data-action="relaunch-app"]')?.addEventListener('click', () => {
      void this.bridge.relaunchApp();
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-preload-next]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        player: { ...this.settings.player, preloadNextEpisode: checked },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-autoplay-next]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        player: { ...this.settings.player, autoPlayNextEpisode: checked },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-picker-enabled]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        streamPicker: { ...this.settings.streamPicker, enabled: checked },
      });
    });

    this.bodyEl.querySelector<HTMLSelectElement>('[data-picker-lang]')?.addEventListener('change', (e) => {
      const value = (e.target as HTMLSelectElement).value;
      void this.saveSettingsPatch({
        streamPicker: { ...this.settings.streamPicker, preferredSubLang: value },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-picker-debrid]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        streamPicker: { ...this.settings.streamPicker, preferCachedDebrid: checked },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-sub-fix]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, fixOverlapsAndPosition: checked },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-sub-autosync]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, autoSyncExternalOnLoad: checked },
      });
    });

    this.bodyEl.querySelector<HTMLSelectElement>('[data-sub-style-preset]')?.addEventListener('change', (e) => {
      const stylePreset = (e.target as HTMLSelectElement).value as SubtitleStylePresetId;
      void this.bridge.mpvSetSubtitleStylePreset(stylePreset);
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, stylePreset },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-sub-smart-pick]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, smartAutoPick: checked },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-sub-auto-verify]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, autoVerifyExternalBatch: checked },
      });
    });

    this.bodyEl.querySelector<HTMLSelectElement>('[data-anime-upscale-preset]')?.addEventListener('change', (e) => {
      const animeUpscalePreset = (e.target as HTMLSelectElement).value as AnimeUpscalePreset;
      void this.bridge.mpvSetAnimeUpscale(animeUpscalePreset);
      void this.saveSettingsPatch({
        player: { ...this.settings.player, animeUpscalePreset },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-anime-upscale-auto]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        player: { ...this.settings.player, animeUpscaleAutoForAnime: checked },
      });
    });

    this.bodyEl.querySelector<HTMLSelectElement>('[data-picker-stop-after]')?.addEventListener('change', (e) => {
      const stopAfterVerifiedCount = Number((e.target as HTMLSelectElement).value);
      void this.saveSettingsPatch({
        streamPicker: { ...this.settings.streamPicker, stopAfterVerifiedCount },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-picker-torbox-hints]')?.addEventListener('change', (e) => {
      const probeCachedTorBox = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        streamPicker: { ...this.settings.streamPicker, probeCachedTorBox },
      });
    });

    const probeSlider = this.bodyEl.querySelector<HTMLInputElement>('[data-probe-lookups-slider]');
    probeSlider?.addEventListener('input', () => {
      const lbl = this.bodyEl.querySelector<HTMLElement>('[data-probe-lookups-label]');
      if (lbl) lbl.textContent = probeSlider.value === '0' ? 'Off' : probeSlider.value;
    });
    probeSlider?.addEventListener('change', () => {
      const maxProbeLookups = Number(probeSlider.value);
      void this.saveSettingsPatch({
        streamPicker: { ...this.settings.streamPicker, maxProbeLookups },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-home-watchlist]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        home: { ...this.settings.home, showWatchlistRow: checked },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-home-recs]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        home: { ...this.settings.home, showRecommendedRow: checked },
      });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-home-morelikethis]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        home: { ...this.settings.home, showMoreLikeThis: checked },
      });
    });

    const assSlider = this.bodyEl.querySelector<HTMLInputElement>('[data-ass-size-slider]');
    assSlider?.addEventListener('input', () => {
      const val = Number(assSlider.value);
      const lbl = this.bodyEl.querySelector<HTMLElement>('[data-ass-size-label]');
      if (lbl) lbl.textContent = `${val}%`;
    });
    assSlider?.addEventListener('change', () => {
      const val = Number(assSlider.value);
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, assFontSizePercent: val },
      });
    });

    this.bodyEl.querySelector('[data-action="reset-ass-size"]')?.addEventListener('click', () => {
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, assFontSizePercent: 100 },
      });
    });

    for (const input of Array.from(this.bodyEl.querySelectorAll<HTMLInputElement>('[data-seg-show]'))) {
      input.addEventListener('change', () => {
        const type = input.dataset.segShow as SegmentType;
        void this.saveSettingsPatch({
          skip: {
            ...this.settings.skip,
            types: { ...this.settings.skip.types, [type]: input.checked },
          },
        });
      });
    }

    for (const input of Array.from(this.bodyEl.querySelectorAll<HTMLInputElement>('[data-seg-auto]'))) {
      input.addEventListener('change', () => {
        const type = input.dataset.segAuto as SegmentType;
        void this.saveSettingsPatch({
          skip: {
            ...this.settings.skip,
            autoSkip: { ...this.settings.skip.autoSkip, [type]: input.checked },
          },
        });
      });
    }
  }

  private renderExtensionsTab(kind: ExtensionKind): void {
    const items: ExtensionMetadata[] =
      kind === 'plugin' ? (this.extensions?.plugins ?? []) : (this.extensions?.themes ?? []);
    const dirLabel = kind === 'plugin' ? this.extensions?.pluginsDir : this.extensions?.themesDir;
    const isPlugin = kind === 'plugin';

    const noticeHtml = isPlugin
      ? `<div class="notice"><strong>Opt-in security:</strong> Local <code>.js</code> plugins start disabled by default. Inspect code via <strong>View Source</strong> before enabling.</div>`
      : `<div class="notice"><strong>Live CSS themes:</strong> Drop any <code>.css</code> file into your Themes folder to hot-reload styles without restarting.</div>`;

    const listHtml =
      items.length === 0
        ? `<div class="empty">No local ${isPlugin ? '.js plugins' : '.css themes'} found yet.</div>`
        : `<div class="section"><div class="divider-list">${items
            .map((item) => {
              let statusText = item.enabled ? 'Active' : 'Disabled';
              let statusCls = item.enabled ? 'ok' : 'muted';
              if (isPlugin) {
                const rt = this.pluginRuntime.getStatus(item.id);
                if (rt.error) {
                  statusText = 'Error';
                  statusCls = 'err';
                } else if (item.enabled && rt.active) {
                  statusText = 'Active';
                  statusCls = 'ok';
                } else {
                  statusText = 'Disabled';
                  statusCls = 'muted';
                }
              }

              return `
                <div class="divider-row">
                  <div class="row" style="align-items:flex-start;">
                    <div style="min-width:0; flex:1;">
                      <div class="setting-label">${escapeHtml(item.name)}</div>
                      <div class="section-meta se-tabular" style="margin-top:2px;">
                        ${escapeHtml(item.id)} · v${escapeHtml(item.version)} · ${escapeHtml(item.author)} · <span class="se-status ${statusCls}">${statusText}</span>
                      </div>
                    </div>
                    <label class="switch">
                      <input type="checkbox" data-ext-toggle="${escapeHtml(item.id)}" ${item.enabled ? 'checked' : ''} />
                      <span class="slider"></span>
                    </label>
                  </div>
                  <div class="setting-hint" style="margin-top:6px;">${escapeHtml(item.description)}</div>
                  <div class="row" style="justify-content:flex-end; margin-top:8px;">
                    <button class="btn compact" data-ext-source="${escapeHtml(item.id)}">View Source</button>
                  </div>
                </div>
              `;
            })
            .join('')}</div></div>`;

    this.bodyEl.innerHTML = `
      ${noticeHtml}
      <div class="row-wrap">
        <button class="btn primary" data-action="open-folder">Open ${isPlugin ? 'Plugins' : 'Themes'} Folder</button>
        <button class="btn" data-action="refresh-ext">${SE_ICONS.refresh} Refresh</button>
      </div>
      ${dirLabel ? `<div class="section-meta se-mono" style="font-size:11px; word-break:break-all;">${escapeHtml(dirLabel)}</div>` : ''}
      ${listHtml}
    `;

    this.bodyEl.querySelector('[data-action="open-folder"]')?.addEventListener('click', () => {
      void this.bridge.openExtensionsFolder(kind);
    });
    this.bodyEl.querySelector('[data-action="refresh-ext"]')?.addEventListener('click', () => {
      void this.refreshExtensions();
    });

    for (const input of Array.from(this.bodyEl.querySelectorAll<HTMLInputElement>('[data-ext-toggle]'))) {
      input.addEventListener('change', () => {
        const id = input.dataset.extToggle!;
        void this.bridge.toggleExtension(kind, id, input.checked).then((updated) => {
          this.extensions = updated;
          const expectedTab = kind === 'plugin' ? 'plugins' : 'themes';
          if (this.isOpen && this.activeTab === expectedTab) this.renderTab();
        });
      });
    }

    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-ext-source]'))) {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.extSource!;
        try {
          const source = await this.bridge.readExtensionSource(kind, id);
          this.modalSourceText = source;
          this.modalTitleEl.textContent = `${id} (${kind})`;
          this.modalCodeEl.textContent = source;
          this.modalEl.classList.add('open');
        } catch (err) {
          this.modalSourceText = '';
          this.modalTitleEl.textContent = `Error reading ${id}`;
          this.modalCodeEl.textContent = err instanceof Error ? err.message : String(err);
          this.modalEl.classList.add('open');
        }
      });
    }
  }

  private renderDebugTab(preserveLogScroll = false): void {
    const prevLogScroll = preserveLogScroll
      ? (this.bodyEl.querySelector<HTMLDivElement>('.debug-log-box')?.scrollTop ?? 0)
      : 0;
    const snap = this.debugSnapshot;

    if (!snap) {
      this.bodyEl.innerHTML = `
        <div class="section">
          <div class="section-head"><h3 class="section-title">Playback Diagnostics</h3></div>
          <div class="empty">Loading live playback diagnostics...</div>
        </div>
      `;
      void this.refreshDebugSnapshot();
      return;
    }

    const mpv = snap.mpvStatus;
    const srv = snap.serverStatus;
    const mpvDot = mpv.initialized ? 'ok' : mpv.enabled ? 'err' : 'warn';
    const mpvLabel = mpv.initialized
      ? `Active v${mpv.mpvVersion ?? '?'}`
      : mpv.enabled
        ? 'Init Failed'
        : 'Disabled';
    const mpvSub = mpv.initialized
      ? `hwdec=${snap.mpvProps['hwdec-current'] ?? mpv.hwdec ?? 'n/a'} vo=${snap.mpvProps['vo-configured'] ?? 'n/a'}`
      : (mpv.error ?? (mpv.available ? 'HTML5 fallback' : 'libmpv DLL not found'));

    const proxyDot = snap.bypassLocalProxy ? 'warn' : snap.proxyPort > 0 ? 'ok' : 'err';
    const proxyLabel = snap.bypassLocalProxy
      ? 'Bypassed (Direct)'
      : snap.proxyPort > 0
        ? `127.0.0.1:${snap.proxyPort}`
        : 'Offline';
    const proxySub = snap.bypassLocalProxy
      ? 'Raw URLs go straight to libmpv'
      : `mode=${mpv.streamMode ?? 'idle'}${mpv.lastLoadMs !== undefined ? ` (${mpv.lastLoadMs}ms)` : ''}`;

    const srvDot = srv?.online ? 'ok' : 'err';
    const srvLabel = srv?.online ? 'Online' : 'Offline';
    const srvSub = srv?.online
      ? `${srv.managedByApp ? 'managed' : 'external'} · profile=${srv.transcodeProfile ?? 'default'}`
      : (srv?.error ?? '127.0.0.1:11470 unreachable');

    const errorCount = snap.entries.filter((e) => e.level === 'error').length;
    const warnCount = snap.entries.filter((e) => e.level === 'warn').length;
    const modeLabel = mpv.initialized ? 'Native libmpv' : 'HTML5 Fallback';
    const modeDot = mpv.initialized ? 'ok' : 'warn';
    const modeSub = `v${snap.appVersion} · ${errorCount} err / ${warnCount} warn`;

    const filtered = snap.entries
      .filter((e) => {
        if (this.debugFilter === 'all') return true;
        if (this.debugFilter === 'error') return e.level === 'error' || e.level === 'warn';
        return e.source === this.debugFilter;
      })
      .slice()
      .reverse();

    const formatClock = (ts: number): string => {
      const d = new Date(ts);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      const ms = String(d.getMilliseconds()).padStart(3, '0');
      return `${hh}:${mm}:${ss}.${ms}`;
    };

    const filterItems: Array<{ id: DebugFilter; label: string }> = [
      { id: 'all', label: `All (${snap.entries.length})` },
      { id: 'error', label: `Issues (${errorCount + warnCount})` },
      { id: 'mpv', label: 'MPV' },
      { id: 'shell', label: 'Shell' },
      { id: 'proxy', label: 'Proxy' },
      { id: 'server', label: 'Server' },
      { id: 'renderer', label: 'Web' },
    ];

    const logRowsHtml =
      filtered.length === 0
        ? `<div class="empty">No matching log events yet. Start a movie or show to capture live playback events.</div>`
        : filtered
            .map(
              (entry) => `
              <div class="debug-row level-${escapeHtml(entry.level)}">
                <div class="debug-row-head">
                  <span class="debug-ts">${formatClock(entry.ts)}</span>
                  <span class="debug-src src-${escapeHtml(entry.source)}">${escapeHtml(entry.source)}</span>
                  <span class="debug-msg">${escapeHtml(entry.message)}</span>
                </div>
                ${entry.details ? `<div class="debug-details">${escapeHtml(entry.details)}</div>` : ''}
              </div>
            `,
            )
            .join('');

    this.bodyEl.innerHTML = `
      <div class="notice">
        Try playing a movie or show, then click <strong>Copy Debug Report</strong> and paste it to diagnose the exact cause. Shortcut: <code>Ctrl+Shift+D</code>. API keys and Debrid tokens are automatically redacted.
      </div>

      <div class="row-wrap">
        <button class="btn primary" type="button" data-dbg-copy ${this.debugBusy ? 'disabled' : ''}>
          ${SE_ICONS.copy} ${this.debugCopyFeedback ? escapeHtml(this.debugCopyFeedback) : 'Copy Debug Report'}
        </button>
        <button class="btn" type="button" data-dbg-health ${this.debugBusy ? 'disabled' : ''}>
          ${this.debugBusy ? 'Checking...' : 'Run Health Check'}
        </button>
        <button class="btn compact" type="button" data-dbg-open-file>Open Log File</button>
        <button class="btn compact" type="button" data-dbg-clear>Clear</button>
      </div>

      <div class="debug-grid">
        <div class="debug-stat">
          <div class="debug-stat-label">libmpv Engine</div>
          <div class="debug-stat-val"><span class="debug-dot ${mpvDot}"></span>${escapeHtml(mpvLabel)}</div>
          <div class="debug-stat-sub" title="${escapeHtml(mpvSub)}">${escapeHtml(mpvSub)}</div>
        </div>
        <div class="debug-stat">
          <div class="debug-stat-label">Local Stream Proxy</div>
          <div class="debug-stat-val"><span class="debug-dot ${proxyDot}"></span>${escapeHtml(proxyLabel)}</div>
          <div class="debug-stat-sub" title="${escapeHtml(proxySub)}">${escapeHtml(proxySub)}</div>
        </div>
        <div class="debug-stat">
          <div class="debug-stat-label">Streaming Server</div>
          <div class="debug-stat-val"><span class="debug-dot ${srvDot}"></span>${escapeHtml(srvLabel)}</div>
          <div class="debug-stat-sub" title="${escapeHtml(srvSub)}">${escapeHtml(srvSub)}</div>
        </div>
        <div class="debug-stat">
          <div class="debug-stat-label">Player Window</div>
          <div class="debug-stat-val"><span class="debug-dot ${modeDot}"></span>${escapeHtml(modeLabel)}</div>
          <div class="debug-stat-sub">${escapeHtml(modeSub)}</div>
        </div>
      </div>

      <div class="section">
        <div class="section-head"><h3 class="section-title">Diagnostic Switches</h3></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Bypass Local Stream Proxy (Direct Mode)</div>
            <div class="setting-hint">Sends raw stream URLs directly to libmpv to test whether the local proxy is causing playback errors</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-dbg-bypass ${snap.bypassLocalProxy ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Verbose libmpv &amp; FFmpeg Logs</div>
            <div class="setting-hint">Captures detailed demuxer, HTTP, and decoder messages from libmpv</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-dbg-verbose ${snap.verboseMpvLogs ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Live Event Log</h3>
          <span class="section-meta">Auto-updating · newest first</span>
        </div>
        <div class="debug-filters">
          ${filterItems
            .map(
              (f) =>
                `<button class="debug-filter-btn ${this.debugFilter === f.id ? 'active' : ''}" type="button" data-dbg-filter="${f.id}">${escapeHtml(f.label)}</button>`,
            )
            .join('')}
        </div>
        <div class="debug-log-box">${logRowsHtml}</div>
      </div>
    `;

    const logBox = this.bodyEl.querySelector<HTMLDivElement>('.debug-log-box');
    if (logBox && preserveLogScroll) {
      logBox.scrollTop = prevLogScroll;
    }

    this.bodyEl.querySelector('[data-dbg-copy]')?.addEventListener('click', async () => {
      try {
        const latest = await this.bridge.getDebugSnapshot();
        this.debugSnapshot = latest;
        const report = formatDiagnosticReport(latest);
        await navigator.clipboard.writeText(report);
        this.debugCopyFeedback = 'Copied Report ✓';
        this.renderDebugTab(true);
        window.setTimeout(() => {
          this.debugCopyFeedback = '';
          if (this.isOpen && this.activeTab === 'debug') this.renderDebugTab(true);
        }, 2200);
      } catch {
        this.debugCopyFeedback = 'Copy Failed';
        this.renderDebugTab(true);
      }
    });

    this.bodyEl.querySelector('[data-dbg-health]')?.addEventListener('click', async () => {
      if (this.debugBusy) return;
      this.debugBusy = true;
      this.renderDebugTab(true);
      try {
        this.debugSnapshot = await this.bridge.runDebugHealthCheck();
      } finally {
        this.debugBusy = false;
        if (this.isOpen && this.activeTab === 'debug') this.renderDebugTab(false);
      }
    });

    this.bodyEl.querySelector('[data-dbg-open-file]')?.addEventListener('click', () => {
      void this.bridge.openDebugLogFile();
    });

    this.bodyEl.querySelector('[data-dbg-clear]')?.addEventListener('click', async () => {
      await this.bridge.clearDebugLogs();
      await this.refreshDebugSnapshot();
    });

    this.bodyEl
      .querySelector<HTMLInputElement>('[data-dbg-bypass]')
      ?.addEventListener('change', async (e) => {
        const checked = (e.currentTarget as HTMLInputElement).checked;
        this.debugSnapshot = await this.bridge.setDebugOptions({ bypassLocalProxy: checked });
        if (this.isOpen && this.activeTab === 'debug') this.renderDebugTab(true);
      });

    this.bodyEl
      .querySelector<HTMLInputElement>('[data-dbg-verbose]')
      ?.addEventListener('change', async (e) => {
        const checked = (e.currentTarget as HTMLInputElement).checked;
        this.debugSnapshot = await this.bridge.setDebugOptions({ verboseMpvLogs: checked });
        if (this.isOpen && this.activeTab === 'debug') this.renderDebugTab(true);
      });

    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-dbg-filter]'))) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.dbgFilter as DebugFilter | undefined;
        if (!next) return;
        this.debugFilter = next;
        this.renderDebugTab(false);
      });
    }
  }
}
