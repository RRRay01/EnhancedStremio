import { formatDiagnosticReport } from '../shared/debugFormat';
import {
  buildOfflineLibraryViewModel,
  type OfflineFilterMode,
} from '../shared/offlineGrouping';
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
  StremioLibrarySnapshot,
  SubtitleStylePresetId,
  SubtitleSyncResult,
  UpdateStatus,
  WatchPartyState,
} from '../shared/types';
import {
  renderOfflineLibraryView,
  updateOfflineLibraryContentOnly,
} from './offlineLibraryView';
import type { PlaybackTracker } from './playbackTracker';
import type { PluginRuntime } from './pluginRuntime';
import { SidebarNavInjector, type SidebarViewId } from './sidebarNav';
import type { SubtitleFixer } from './subtitleFixer';
import {
  ensureStudioFontsLoaded,
  escapeHtml,
  SE_ICONS,
  setOverlaySlotVar,
  UI_BASE_CSS,
} from './uiTheme';
import { renderWatchPartyView, updateWatchPartyViewInPlace } from './watchPartyView';

type ActiveView = SidebarViewId | 'quick';
type LegacyPanelTab =
  | 'now'
  | 'downloads'
  | 'party'
  | 'library'
  | 'skip'
  | 'plugins'
  | 'themes'
  | 'debug'
  | 'offline'
  | 'settings'
  | 'quick';
type SettingsCategory =
  | 'player'
  | 'skip'
  | 'subtitles'
  | 'streams'
  | 'home'
  | 'extensions'
  | 'diagnostics';
type DebugFilter = 'all' | 'error' | DebugLogSource;

const SEGMENT_ORDER: SegmentType[] = ['intro', 'recap', 'outro', 'post_credits'];

const SETTINGS_NAV_PRIMARY: Array<{
  id: SettingsCategory;
  label: string;
  icon: keyof typeof SE_ICONS;
}> = [
  { id: 'player', label: 'Player & Anime4K', icon: 'play' },
  { id: 'skip', label: 'Skip Intro', icon: 'skipForward' },
  { id: 'subtitles', label: 'Subtitles', icon: 'subtitles' },
  { id: 'streams', label: 'Stream Picker', icon: 'zap' },
  { id: 'home', label: 'Home & Account', icon: 'home' },
  { id: 'extensions', label: 'Extensions', icon: 'puzzle' },
];

const SETTINGS_NAV_SECONDARY: Array<{
  id: SettingsCategory;
  label: string;
  icon: keyof typeof SE_ICONS;
}> = [{ id: 'diagnostics', label: 'Diagnostics', icon: 'terminal' }];

export class EnhancedPanel {
  private readonly bridge: EnhancedBridgeAPI;
  private readonly tracker: PlaybackTracker;
  private readonly pluginRuntime: PluginRuntime;
  private readonly subtitleFixer?: SubtitleFixer;
  private readonly sidebarNav: SidebarNavInjector;

  private settings: AppSettings;
  private library: StremioLibrarySnapshot;
  private updateStatus: UpdateStatus;
  private watchPartyState: WatchPartyState;
  private extensions: ExtensionListResponse | null = null;
  private serverStatus: StreamingServerStatus | null = null;
  private mpvStatus: MpvRuntimeStatus | null = null;

  private subSyncRunning = false;
  private lastSubSyncResult: SubtitleSyncResult | null = null;
  private embeddedNudgeDelaySec = 0;
  private lastNudgeMediaKey = '';

  private downloadsState: DownloadListResponse = { directory: '', items: [] };
  private activeOfflineFilePath: string | null = null;
  private offlineSearch = '';
  private offlineFilter: OfflineFilterMode = 'all';
  private offlinePlayError = '';
  private onPlayOfflineItem:
    | ((item: DownloadItem) => Promise<{ ok: boolean; error?: string }>)
    | null = null;
  private onStopOfflineItem: (() => void) | null = null;

  private partyJoinDraftCode = '';
  private partyCopyFeedback = '';
  private partyBusy = false;
  private onJoinRemotePlayback: (() => void) | null = null;

  private debugSnapshot: DebugDiagnosticsSnapshot | null = null;
  private debugFilter: DebugFilter = 'all';
  private debugCopyFeedback = '';
  private debugBusy = false;
  private debugPollTimer: number | null = null;

  private isOpen = false;
  private activeView: ActiveView = 'settings';
  private settingsCategory: SettingsCategory = 'player';
  private extensionSubKind: ExtensionKind = 'plugin';
  private librarySyncing = false;
  private capturingHotkey = false;
  private modalSourceText = '';
  private sidebarMounted = false;

  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly playerTriggerBtn: HTMLButtonElement;
  private readonly fallbackTriggerBtn: HTMLButtonElement;
  private readonly workspaceEl: HTMLDivElement;
  private readonly workspaceBodyEl: HTMLDivElement;
  private readonly backdropEl: HTMLDivElement;
  private readonly quickDrawerEl: HTMLElement;
  private readonly quickBodyEl: HTMLDivElement;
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

    this.sidebarNav = new SidebarNavInjector({
      onSelectView: (view) => {
        if (this.isOpen && this.activeView === view) {
          this.close();
        } else {
          this.openView(view);
        }
      },
      onNativeRouteClicked: () => {
        if (this.isOpen && this.activeView !== 'quick') {
          this.close();
        }
      },
      onSidebarMetricsChanged: ({ mounted }) => {
        this.sidebarMounted = mounted;
        this.syncWorkspacePosition();
        this.updateTriggerVisibility(this.tracker.getSnapshot());
      },
    });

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

        /* ── Player-only Quick Controls trigger (paused in #/player only) ── */
        .player-trigger {
          position: fixed;
          top: 16px;
          right: 20px;
          height: 36px;
          display: none;
          align-items: center;
          gap: 7px;
          padding: 0 13px;
          border-radius: var(--se-radius-md);
          border: 1px solid var(--se-border-strong);
          background: rgba(18, 22, 31, 0.9);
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
        .player-trigger.visible {
          display: inline-flex;
        }
        .player-trigger:hover {
          background: var(--se-bg-elevated);
          border-color: var(--se-accent-border);
          transform: translateY(-1px);
        }
        .player-trigger svg {
          color: var(--se-accent);
          flex-shrink: 0;
        }

        /* ── Fallback narrow-screen trigger (only if Stremio sidebar is absent) ── */
        .fallback-trigger {
          position: fixed;
          bottom: 18px;
          left: 16px;
          height: 36px;
          display: none;
          align-items: center;
          gap: 7px;
          padding: 0 13px;
          border-radius: var(--se-radius-md);
          border: 1px solid var(--se-border-strong);
          background: rgba(18, 22, 31, 0.94);
          color: var(--se-text);
          font-size: 12.5px;
          font-weight: 600;
          white-space: nowrap;
          cursor: pointer;
          pointer-events: auto;
          box-shadow: var(--se-shadow-md);
          backdrop-filter: blur(12px);
          transition: background 150ms var(--se-ease), border-color 150ms var(--se-ease);
        }
        .fallback-trigger.visible {
          display: inline-flex;
        }
        .fallback-trigger:hover {
          background: var(--se-bg-elevated);
          border-color: var(--se-accent-border);
        }
        .fallback-trigger svg {
          color: var(--se-accent);
          flex-shrink: 0;
        }

        /* ── Full-Page Workspace (Offline Library, Watch Party, Enhanced Settings) ── */
        .workspace-page {
          position: fixed;
          top: 0;
          right: 0;
          bottom: 0;
          left: var(--se-sidebar-width, 0px);
          background: var(--se-bg-canvas);
          border-left: 1px solid var(--se-border);
          display: flex;
          flex-direction: column;
          opacity: 0;
          pointer-events: none;
          transform: translateY(6px);
          transition: opacity 170ms var(--se-ease), transform 170ms var(--se-ease);
        }
        .workspace-page.full-bleed {
          left: 0;
          border-left: none;
        }
        .workspace-page.open {
          opacity: 1;
          pointer-events: auto;
          transform: translateY(0);
        }
        .workspace-close {
          position: absolute;
          top: 18px;
          right: 20px;
          z-index: 6;
        }
        .workspace-body {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          overflow-x: hidden;
        }

        /* ── Full-Page Shell (Offline & Watch Party) ── */
        .page-shell {
          max-width: 1180px;
          margin: 0 auto;
          padding: 28px 68px 56px 36px;
        }
        .page-head {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 14px 20px;
          margin-bottom: 22px;
          padding-bottom: 18px;
          border-bottom: 1px solid var(--se-border);
        }
        .page-head-main {
          min-width: 0;
          flex: 1;
        }
        .page-title {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 24px;
          font-weight: 700;
          letter-spacing: -0.02em;
          color: var(--se-text);
          line-height: 1.2;
        }
        .page-meta {
          margin-top: 6px;
          font-size: 13px;
          color: var(--se-text-muted);
          line-height: 1.45;
        }

        /* ── Offline Library Styles ── */
        .off-toolbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 12px 16px;
          margin-bottom: 12px;
        }
        .off-search-wrap {
          position: relative;
          width: 300px;
          max-width: 100%;
          flex: 0 1 300px;
        }
        .off-search-icon {
          position: absolute;
          left: 11px;
          top: 50%;
          transform: translateY(-50%);
          color: var(--se-text-subtle);
          display: inline-flex;
          pointer-events: none;
        }
        .off-search-input {
          padding-left: 34px !important;
          height: 36px;
        }
        .off-dir-line {
          font-size: 11.5px;
          color: var(--se-text-subtle);
          margin-bottom: 20px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .off-error-banner {
          margin-bottom: 18px;
          padding: 12px 14px;
          border-radius: var(--se-radius-md);
          background: rgba(239, 68, 68, 0.12);
          border: 1px solid rgba(239, 68, 68, 0.34);
          color: var(--se-err-text);
          font-size: 12.5px;
          line-height: 1.45;
        }
        .off-content {
          display: flex;
          flex-direction: column;
          gap: 28px;
        }
        .off-block {
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        .off-block-head {
          display: flex;
          align-items: baseline;
          justify-content: space-between;
          gap: 12px;
        }
        .off-block-title {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 16px;
          font-weight: 700;
          letter-spacing: -0.01em;
          color: var(--se-text);
        }
        .off-block-meta {
          font-size: 12px;
          color: var(--se-text-muted);
        }
        .off-series-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(390px, 1fr));
          gap: 16px;
        }
        .off-series-card {
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-lg);
          padding: 16px;
          display: flex;
          flex-direction: column;
          gap: 14px;
          min-width: 0;
        }
        .off-series-top {
          display: flex;
          align-items: center;
          gap: 14px;
          min-width: 0;
        }
        .off-series-top .off-poster-wrap {
          width: 56px;
          height: 82px;
          flex-shrink: 0;
          border-radius: var(--se-radius-sm);
        }
        .off-series-top .off-poster-fallback span {
          display: none;
        }
        .off-series-meta {
          min-width: 0;
          flex: 1;
        }
        .off-ep-list {
          display: flex;
          flex-direction: column;
          border-top: 1px solid var(--se-border);
        }
        .off-ep-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 10px 4px;
          border-bottom: 1px solid var(--se-border);
          min-width: 0;
          transition: background 120ms var(--se-ease);
        }
        .off-ep-row:last-child {
          border-bottom: none;
          padding-bottom: 2px;
        }
        .off-ep-row.playing {
          background: var(--se-accent-soft);
          border-radius: var(--se-radius-sm);
          padding-left: 8px;
          padding-right: 8px;
        }
        .off-ep-info {
          min-width: 0;
          flex: 1;
          display: flex;
          align-items: baseline;
          gap: 9px;
          overflow: hidden;
        }
        .off-ep-code {
          font-size: 11.5px;
          font-weight: 700;
          color: var(--se-accent-hover);
          flex-shrink: 0;
        }
        .off-ep-name {
          font-size: 13px;
          font-weight: 500;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          min-width: 0;
          flex: 1;
        }
        .off-ep-size {
          font-size: 11.5px;
          color: var(--se-text-muted);
          white-space: nowrap;
          flex-shrink: 0;
        }
        .off-ep-actions {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }
        .off-movie-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
          gap: 16px;
        }
        .off-movie-card {
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-lg);
          overflow: hidden;
          display: flex;
          flex-direction: column;
          min-width: 0;
          transition: border-color 150ms var(--se-ease), transform 150ms var(--se-ease);
        }
        .off-movie-card:hover {
          border-color: var(--se-border-strong);
          transform: translateY(-2px);
        }
        .off-movie-card.playing {
          border-color: var(--se-accent-border);
        }
        .off-movie-card .off-poster-wrap {
          width: 100%;
          aspect-ratio: 3 / 4;
        }
        .off-poster-wrap {
          position: relative;
          background: var(--se-bg-elevated);
          overflow: hidden;
        }
        .off-poster-img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }
        .off-poster-fallback {
          width: 100%;
          height: 100%;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 10px;
          padding: 16px;
          text-align: center;
          color: var(--se-text-muted);
          background: linear-gradient(155deg, rgba(245, 158, 11, 0.08) 0%, rgba(24, 29, 41, 0.96) 100%);
        }
        .off-poster-fallback span {
          font-family: var(--se-font-display);
          font-size: 13px;
          font-weight: 600;
          color: var(--se-text-secondary);
          line-height: 1.3;
          overflow-wrap: break-word;
        }
        .off-movie-body {
          padding: 13px 14px 14px;
          display: flex;
          flex-direction: column;
          gap: 6px;
          flex: 1;
        }
        .off-card-title {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 14px;
          font-weight: 700;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .off-card-sub {
          font-size: 12px;
          color: var(--se-text-muted);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .off-card-actions {
          display: flex;
          align-items: center;
          gap: 7px;
          margin-top: auto;
          padding-top: 8px;
        }
        .off-empty-state {
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-lg);
          padding: 56px 24px;
          text-align: center;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 10px;
        }
        .off-empty-icon {
          width: 44px;
          height: 44px;
          border-radius: var(--se-radius-md);
          background: var(--se-accent-soft);
          border: 1px solid var(--se-accent-border);
          color: var(--se-accent);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          margin-bottom: 4px;
        }
        .off-empty-title {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 17px;
          font-weight: 700;
          color: var(--se-text);
        }
        .off-empty-copy {
          margin: 0;
          max-width: 460px;
          font-size: 13px;
          line-height: 1.55;
          color: var(--se-text-muted);
        }

        /* ── Watch Party Full-Page Two-Column Styles ── */
        .wp-two-col {
          display: grid;
          grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr);
          gap: 20px;
          align-items: start;
        }
        .wp-card {
          display: flex;
          flex-direction: column;
        }
        .wp-field {
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .wp-chat-panel {
          display: flex;
          flex-direction: column;
          min-height: 440px;
        }
        .wp-chat-scroll-tall {
          flex: 1;
          min-height: 310px;
          max-height: 520px;
        }

        /* ── Enhanced Settings Full-Page Two-Column Layout ── */
        .settings-layout {
          display: grid;
          grid-template-columns: 236px minmax(0, 1fr);
          min-height: 100%;
        }
        .settings-rail {
          position: sticky;
          top: 0;
          height: 100vh;
          border-right: 1px solid var(--se-border);
          background: rgba(18, 22, 31, 0.52);
          padding: 24px 14px 20px;
          display: flex;
          flex-direction: column;
          gap: 4px;
          overflow-y: auto;
        }
        .settings-rail-head {
          padding: 0 10px 16px;
          margin-bottom: 6px;
          border-bottom: 1px solid var(--se-border);
        }
        .settings-rail-title {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 16px;
          font-weight: 700;
          letter-spacing: -0.01em;
          color: var(--se-text);
        }
        .settings-rail-sub {
          margin-top: 3px;
          font-size: 11.5px;
          color: var(--se-text-muted);
        }
        .settings-nav-btn {
          width: 100%;
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 9px 11px;
          border-radius: var(--se-radius-sm);
          border: 1px solid transparent;
          background: transparent;
          color: var(--se-text-secondary);
          font-size: 13px;
          font-weight: 600;
          text-align: left;
          cursor: pointer;
          transition: background 130ms var(--se-ease), color 130ms var(--se-ease), border-color 130ms var(--se-ease);
        }
        .settings-nav-btn svg {
          color: var(--se-text-muted);
          flex-shrink: 0;
          transition: color 130ms var(--se-ease);
        }
        .settings-nav-btn:hover {
          background: var(--se-bg-hover);
          color: var(--se-text);
        }
        .settings-nav-btn.active {
          background: var(--se-accent-soft);
          border-color: var(--se-accent-border);
          color: var(--se-text);
        }
        .settings-nav-btn.active svg {
          color: var(--se-accent);
        }
        .settings-rail-spacer {
          flex: 1;
          min-height: 16px;
        }
        .settings-rail-sep {
          height: 1px;
          background: var(--se-border);
          margin: 8px 6px;
        }
        .settings-main {
          min-width: 0;
          padding: 28px 68px 56px 40px;
        }
        .settings-main-inner {
          max-width: 780px;
          display: flex;
          flex-direction: column;
          gap: 18px;
        }
        .settings-cat-head {
          margin-bottom: 4px;
        }
        .settings-cat-title {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 21px;
          font-weight: 700;
          letter-spacing: -0.02em;
          color: var(--se-text);
        }
        .settings-cat-desc {
          margin: 5px 0 0;
          font-size: 13px;
          color: var(--se-text-muted);
          line-height: 1.45;
        }

        /* ── Player-Only Quick Controls Slide-Over Drawer ── */
        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(5, 7, 11, 0.56);
          backdrop-filter: blur(2px);
          opacity: 0;
          pointer-events: none;
          transition: opacity 180ms var(--se-ease);
        }
        .backdrop.open {
          opacity: 1;
          pointer-events: auto;
        }
        .quick-drawer {
          position: fixed;
          top: 0;
          right: 0;
          width: 404px;
          max-width: 94vw;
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
        .quick-drawer.open {
          opacity: 1;
          transform: translateX(0);
          pointer-events: auto;
        }
        .quick-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 16px 18px 14px;
          border-bottom: 1px solid var(--se-border);
          flex-shrink: 0;
        }
        .quick-title {
          margin: 0;
          font-family: var(--se-font-display);
          font-size: 15.5px;
          font-weight: 700;
          color: var(--se-text);
        }
        .quick-sub {
          margin-top: 2px;
          font-size: 11.5px;
          color: var(--se-text-muted);
        }
        .quick-body {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          overflow-x: hidden;
          padding: 16px 18px 20px;
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        .quick-body > * {
          flex-shrink: 0;
        }
        .quick-footer {
          padding: 12px 18px;
          border-top: 1px solid var(--se-border);
          background: var(--se-bg-surface);
          display: flex;
          align-items: center;
          gap: 8px;
          flex-shrink: 0;
        }

        /* ── Shared Surface, Controls, Inputs & Tables ── */
        .icon-close {
          width: 34px;
          height: 34px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border);
          background: rgba(18, 22, 31, 0.85);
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

        .section {
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-lg);
          padding: 18px;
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
          font-size: 14px;
          font-weight: 700;
          color: var(--se-text);
          margin: 0;
          min-width: 0;
          overflow-wrap: break-word;
        }
        .section-meta {
          font-size: 12.5px;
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
          height: 34px;
          max-width: 100%;
          padding: 0 13px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text);
          font-size: 12.5px;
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
          height: 29px;
          padding: 0 10px;
          font-size: 11.5px;
        }
        .btn.icon-only {
          width: 29px;
          padding: 0;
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
          height: 29px;
          padding: 0 12px;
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
          height: 33px;
          max-width: 210px;
          min-width: 0;
          flex-shrink: 0;
          padding: 0 10px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-canvas);
          color: var(--se-text);
          font-size: 12.5px;
          font-weight: 500;
          text-overflow: ellipsis;
          cursor: pointer;
        }

        .slider-input {
          width: 124px;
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
          padding: 9px 0;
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
          font-size: 12.5px;
          line-height: 1.4;
          color: var(--se-text-muted);
          white-space: nowrap;
          flex-shrink: 0;
        }
        .kv-val {
          flex: 1;
          min-width: 0;
          font-size: 12.5px;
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
          padding: 12px 0;
          border-top: 1px solid var(--se-border);
          gap: 16px;
          min-width: 0;
        }
        .setting-row > div:first-child {
          min-width: 0;
          flex: 1;
        }
        .setting-row:first-of-type { border-top: none; padding-top: 2px; }
        .setting-row:last-child { padding-bottom: 0; }
        .setting-label {
          font-size: 13.5px;
          font-weight: 600;
          color: var(--se-text);
          overflow-wrap: break-word;
          word-break: break-word;
        }
        .setting-hint {
          font-size: 12.5px;
          color: var(--se-text-muted);
          margin-top: 3px;
          line-height: 1.45;
          overflow-wrap: break-word;
          word-break: break-word;
        }

        .seg-table {
          width: 100%;
          border-collapse: collapse;
          font-size: 13px;
        }
        .seg-table th {
          text-align: left;
          font-size: 12px;
          color: var(--se-text-muted);
          padding-bottom: 10px;
          font-weight: 600;
        }
        .seg-table td {
          padding: 10px 0;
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
          font-size: clamp(15px, 1.8vw, 20px);
          font-weight: 700;
          letter-spacing: 0.08em;
          text-align: center;
          color: var(--se-accent-hover);
          padding: 10px 4px 4px;
          overflow-wrap: anywhere;
          user-select: all;
        }
        .nudge-row {
          display: grid;
          grid-template-columns: repeat(2, auto) 1fr repeat(2, auto);
          gap: 6px;
          align-items: center;
        }
        .nudge-row .btn {
          padding: 0 8px;
          font-size: 11.5px;
        }

        .chat-scroll {
          max-height: 220px;
          overflow-y: auto;
          margin-bottom: 12px;
          display: flex;
          flex-direction: column;
          gap: 7px;
        }
        .chat-scroll > * {
          flex-shrink: 0;
        }
        .chat-msg {
          font-size: 13px;
          line-height: 1.45;
          color: var(--se-text-secondary);
          word-break: break-word;
        }
        .chat-msg strong {
          color: var(--se-text);
          font-weight: 600;
        }
        .chat-msg.sys {
          font-size: 12px;
          color: var(--se-warn-text);
        }

        .empty {
          font-size: 13px;
          color: var(--se-text-muted);
          text-align: center;
          padding: 22px 12px;
          line-height: 1.5;
        }

        /* ── Source Preview Modal ── */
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
          width: 760px;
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

        /* ── Diagnostics Styles ── */
        .debug-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
        }
        .debug-stat {
          background: var(--se-bg-surface);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-md);
          padding: 12px 14px;
          min-width: 0;
        }
        .debug-stat-label {
          font-size: 11px;
          color: var(--se-text-muted);
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .debug-stat-val {
          margin-top: 5px;
          font-size: 13px;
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
          margin-top: 3px;
          font-size: 11.5px;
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
          padding: 5px 9px;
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
          max-height: 420px;
          overflow-y: auto;
          background: var(--se-bg-canvas);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-md);
          font-family: var(--se-font-mono);
          font-size: 11.5px;
          line-height: 1.48;
        }
        .debug-row {
          padding: 8px 11px;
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

        /* ── Responsive Adjustments ── */
        @media (max-width: 920px) {
          .wp-two-col {
            grid-template-columns: 1fr;
          }
          .settings-layout {
            grid-template-columns: 1fr;
          }
          .settings-rail {
            position: static;
            height: auto;
            border-right: none;
            border-bottom: 1px solid var(--se-border);
            flex-direction: row;
            flex-wrap: wrap;
            padding: 14px 56px 14px 18px;
          }
          .settings-rail-head,
          .settings-rail-spacer,
          .settings-rail-sep {
            display: none;
          }
          .settings-nav-btn {
            width: auto;
          }
          .settings-main {
            padding: 22px 24px 48px;
          }
          .page-shell {
            padding: 24px 24px 48px;
          }
          .off-series-grid {
            grid-template-columns: 1fr;
          }
        }
      </style>

      <button class="player-trigger" type="button" title="Quick Controls (Ctrl+Shift+E)" aria-label="Open Quick Controls">
        ${SE_ICONS.sliders}
        <span>Quick Controls</span>
      </button>

      <button class="fallback-trigger" type="button" title="Stremio Enhanced (Ctrl+Shift+E)" aria-label="Open Stremio Enhanced">
        ${SE_ICONS.sliders}
        <span>Enhanced</span>
      </button>

      <div class="workspace-page" role="region" aria-label="Stremio Enhanced Workspace">
        <button class="icon-close workspace-close" type="button" title="Close (Esc)" aria-label="Close Enhanced View">
          ${SE_ICONS.close}
        </button>
        <div class="workspace-body"></div>
      </div>

      <div class="backdrop"></div>

      <aside class="quick-drawer" role="dialog" aria-modal="true" aria-label="Player Quick Controls">
        <div class="quick-header">
          <div>
            <h2 class="quick-title">Quick Controls</h2>
            <div class="quick-sub">Live playback, subtitle sync &amp; Anime4K · Ctrl+Shift+E</div>
          </div>
          <button class="icon-close quick-close" type="button" title="Close (Esc)" aria-label="Close Quick Controls">${SE_ICONS.close}</button>
        </div>
        <div class="quick-body"></div>
        <div class="quick-footer">
          <button class="btn compact" style="flex:1;" type="button" data-quick-open="party">${SE_ICONS.users} Watch Party</button>
          <button class="btn compact primary" style="flex:1;" type="button" data-quick-open="settings">${SE_ICONS.sliders} Full Settings</button>
        </div>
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

    this.playerTriggerBtn = this.shadow.querySelector('.player-trigger')!;
    this.fallbackTriggerBtn = this.shadow.querySelector('.fallback-trigger')!;
    this.workspaceEl = this.shadow.querySelector('.workspace-page')!;
    this.workspaceBodyEl = this.shadow.querySelector('.workspace-body')!;
    this.backdropEl = this.shadow.querySelector('.backdrop')!;
    this.quickDrawerEl = this.shadow.querySelector('.quick-drawer')!;
    this.quickBodyEl = this.shadow.querySelector('.quick-body')!;
    this.modalEl = this.shadow.querySelector('.modal')!;
    this.modalTitleEl = this.shadow.querySelector('.modal-title')!;
    this.modalCodeEl = this.shadow.querySelector('.modal-code')!;
    this.modalCopyBtn = this.shadow.querySelector('.modal-copy')!;

    this.playerTriggerBtn.addEventListener('click', () => this.openView('quick'));
    this.fallbackTriggerBtn.addEventListener('click', () => this.openView('settings'));
    this.shadow.querySelector('.workspace-close')!.addEventListener('click', () => this.close());
    this.backdropEl.addEventListener('click', () => this.close());
    this.shadow.querySelector('.quick-close')!.addEventListener('click', () => this.close());

    for (const btn of Array.from(
      this.shadow.querySelectorAll<HTMLButtonElement>('[data-quick-open]'),
    )) {
      btn.addEventListener('click', () => {
        const target = btn.dataset.quickOpen as SidebarViewId | undefined;
        if (target) this.openView(target);
      });
    }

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

    // Prevent Stremio Web's global keyboard listeners from hijacking form inputs inside our views
    const stopInputKeyBubble = (el: HTMLElement) => {
      el.addEventListener('keydown', (e) => {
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
      el.addEventListener('keyup', (e) => {
        const target = e.target;
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement
        ) {
          if (e.key !== 'Escape') e.stopPropagation();
        }
      });
      el.addEventListener('keypress', (e) => {
        const target = e.target;
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement
        ) {
          e.stopPropagation();
        }
      });
    };
    stopInputKeyBubble(this.workspaceEl);
    stopInputKeyBubble(this.quickDrawerEl);
  }

  mount(): void {
    this.attachToViewport();
    this.sidebarNav.mount();
    this.sidebarNav.setWatchPartyInfo(
      this.watchPartyState.status,
      this.watchPartyState.members.length,
    );

    document.addEventListener('fullscreenchange', () => this.attachToViewport());
    window.addEventListener('keydown', this.handleGlobalKeyDown, true);
    window.addEventListener('se:toggle-panel', this.handleExternalToggle);
    window.addEventListener('se:open-panel-tab', this.handleExternalOpenTab);
    window.addEventListener('hashchange', this.handleHashChange);

    this.tracker.on('timeupdate', (snapshot) => {
      this.updateTriggerVisibility(snapshot);
      if (this.isOpen && this.activeView === 'quick') {
        this.updateLiveQuickMetrics(snapshot);
      }
    });

    this.tracker.on('state', (snapshot) => {
      this.syncWorkspacePosition();
      this.updateTriggerVisibility(snapshot);
      if (this.isOpen && this.activeView === 'quick') {
        this.renderActiveView();
      }
    });

    this.pluginRuntime.onStatusChange(() => {
      if (
        this.isOpen &&
        this.activeView === 'settings' &&
        this.settingsCategory === 'extensions'
      ) {
        this.renderActiveView();
      }
    });

    void this.refreshExtensions();
    void this.refreshServerStatus();
    void this.bridge
      .getDownloads()
      .then((d) => {
        this.downloadsState = d;
        this.syncDownloadBadge();
        if (this.isOpen && this.activeView === 'offline') this.renderActiveView();
      })
      .catch(() => {});
    this.bridge.onDownloadsChanged((d) => {
      this.downloadsState = d;
      this.syncDownloadBadge();
      if (this.isOpen && this.activeView === 'offline') {
        const activeSearch = this.shadow.activeElement?.hasAttribute('data-off-search');
        if (activeSearch) {
          updateOfflineLibraryContentOnly(this.workspaceBodyEl, this.getOfflineViewState());
        } else {
          this.renderActiveView();
        }
      }
    });

    this.updateTriggerVisibility(this.tracker.getSnapshot());
  }

  private readonly handleHashChange = () => {
    this.syncWorkspacePosition();
    this.updateTriggerVisibility(this.tracker.getSnapshot());
    if (this.isOpen && this.activeView !== 'quick') {
      this.close();
    }
  };

  private readonly handleExternalToggle = () => {
    this.toggle();
  };

  private readonly handleExternalOpenTab = (e: Event) => {
    const detail = (e as CustomEvent<{ tab?: LegacyPanelTab }>).detail;
    const requested = detail?.tab;
    if (!requested) {
      this.open();
      return;
    }
    switch (requested) {
      case 'downloads':
      case 'offline':
        this.openView('offline');
        return;
      case 'party':
        this.openView('party');
        return;
      case 'now':
      case 'quick':
        this.openView('quick');
        return;
      case 'library':
        this.settingsCategory = 'home';
        this.openView('settings');
        return;
      case 'skip':
        this.settingsCategory = 'skip';
        this.openView('settings');
        return;
      case 'plugins':
        this.settingsCategory = 'extensions';
        this.extensionSubKind = 'plugin';
        this.openView('settings');
        return;
      case 'themes':
        this.settingsCategory = 'extensions';
        this.extensionSubKind = 'theme';
        this.openView('settings');
        return;
      case 'debug':
        this.openDebugTab();
        return;
      case 'settings':
      default:
        this.openView('settings');
    }
  };

  isPanelOpen(): boolean {
    return this.isOpen;
  }

  updateSettings(next: AppSettings): void {
    this.settings = next;
    if (this.isOpen && (this.activeView === 'settings' || this.activeView === 'quick')) {
      this.renderActiveView();
    }
  }

  setExtensions(list: ExtensionListResponse): void {
    this.extensions = list;
    if (
      this.isOpen &&
      this.activeView === 'settings' &&
      this.settingsCategory === 'extensions'
    ) {
      this.renderActiveView();
    }
  }

  setLibrary(snapshot: StremioLibrarySnapshot): void {
    this.library = snapshot;
    this.librarySyncing = false;
    if (this.isOpen && this.activeView === 'settings' && this.settingsCategory === 'home') {
      this.renderActiveView();
    }
  }

  setUpdateStatus(status: UpdateStatus): void {
    this.updateStatus = status;
    if (this.isOpen && this.activeView === 'settings' && this.settingsCategory === 'player') {
      this.renderActiveView();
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
    this.syncWorkspacePosition();
    this.updateTriggerVisibility(this.tracker.getSnapshot());
    if (this.isOpen && this.activeView === 'offline') {
      this.renderActiveView();
    }
  }

  setWatchPartyState(state: WatchPartyState): void {
    this.watchPartyState = state;
    this.sidebarNav.setWatchPartyInfo(state.status, state.members.length);
    if (this.isOpen && this.activeView === 'party') {
      if (!updateWatchPartyViewInPlace(this.workspaceBodyEl, state)) {
        this.renderActiveView();
      }
    }
  }

  openWatchPartyTab(prefillCode?: string): void {
    if (prefillCode) {
      this.partyJoinDraftCode = prefillCode;
    }
    this.openView('party');
  }

  openDebugTab(): void {
    this.settingsCategory = 'diagnostics';
    this.openView('settings');
  }

  openView(view: ActiveView): void {
    const viewChanged = this.activeView !== view || !this.isOpen;
    this.activeView = view;
    this.isOpen = true;
    this.capturingHotkey = false;

    const isFullPage = view !== 'quick';
    this.syncWorkspacePosition();
    this.workspaceEl.classList.toggle('open', isFullPage);
    this.backdropEl.classList.toggle('open', !isFullPage);
    this.quickDrawerEl.classList.toggle('open', !isFullPage);

    this.sidebarNav.setActiveView(isFullPage ? view : null);
    setOverlaySlotVar('--se-drawer-open', '1');
    this.updateTriggerVisibility(this.tracker.getSnapshot());

    if (view === 'settings') {
      void this.refreshExtensions();
      void this.refreshServerStatus();
    } else if (view === 'quick') {
      void this.refreshServerStatus();
    }
    this.syncDebugPolling();
    if (view === 'settings' && this.settingsCategory === 'diagnostics') {
      void this.refreshDebugSnapshot();
    }
    this.renderActiveView(viewChanged);
  }

  open(): void {
    const snap = this.tracker.getSnapshot();
    if (snap.isPlayerRoute && !this.activeOfflineFilePath) {
      this.openView('quick');
    } else {
      this.openView('settings');
    }
  }

  close(): void {
    this.isOpen = false;
    this.capturingHotkey = false;
    this.syncDebugPolling();
    this.workspaceEl.classList.remove('open');
    this.backdropEl.classList.remove('open');
    this.quickDrawerEl.classList.remove('open');
    this.modalEl.classList.remove('open');
    this.sidebarNav.setActiveView(null);
    setOverlaySlotVar('--se-drawer-open', '0');
    this.updateTriggerVisibility(this.tracker.getSnapshot());
  }

  toggle(): void {
    if (this.isOpen) {
      this.close();
    } else {
      this.open();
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
      if (this.isOpen && this.activeView === 'quick') this.renderActiveView();
      return res;
    }

    const subtitleText = this.subtitleFixer?.getCapturedSubtitleText() ?? '';
    const subtitleUrl = this.subtitleFixer?.getActiveExternalSubtitleUrl() ?? undefined;
    const mediaKeyAtStart = buildMediaEpisodeKey(this.tracker.getSnapshot().media);

    this.subSyncRunning = true;
    if (this.isOpen && this.activeView === 'quick') this.renderActiveView();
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
      if (this.isOpen && this.activeView === 'quick') this.renderActiveView();
    }
  }

  private attachToViewport(): void {
    const parent = document.fullscreenElement || document.documentElement;
    if (this.host.parentElement !== parent) {
      parent.appendChild(this.host);
    }
  }

  private syncWorkspacePosition(): void {
    const snap = this.tracker.getSnapshot();
    const shouldFullBleed =
      !this.sidebarMounted || Boolean(this.activeOfflineFilePath) || snap.isPlayerRoute;
    this.workspaceEl.classList.toggle('full-bleed', shouldFullBleed);
  }

  private syncDownloadBadge(): void {
    const vm = buildOfflineLibraryViewModel(this.downloadsState.items, '', 'all');
    this.sidebarNav.setActiveDownloadsCount(vm.activeCount);
  }

  private updateTriggerVisibility(snapshot: PlaybackSnapshot): void {
    const isWebShell = document.documentElement.hasAttribute('data-se-web-shell');
    const showPlayerTrigger =
      snapshot.isPlayerRoute &&
      snapshot.paused &&
      !this.activeOfflineFilePath &&
      !this.isOpen &&
      !isWebShell;
    this.playerTriggerBtn.classList.toggle('visible', showPlayerTrigger);

    const showFallbackTrigger =
      !this.sidebarMounted &&
      !snapshot.isPlayerRoute &&
      !this.activeOfflineFilePath &&
      !this.isOpen &&
      !isWebShell;
    this.fallbackTriggerBtn.classList.toggle('visible', showFallbackTrigger);
  }

  private readonly handleGlobalKeyDown = (event: KeyboardEvent): void => {
    if (this.capturingHotkey && this.isOpen) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        this.capturingHotkey = false;
        this.renderActiveView();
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
      if (
        this.isOpen &&
        this.activeView === 'settings' &&
        this.settingsCategory === 'diagnostics'
      ) {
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

  private async refreshExtensions(): Promise<void> {
    try {
      this.extensions = await this.bridge.listExtensions();
      if (
        this.isOpen &&
        this.activeView === 'settings' &&
        this.settingsCategory === 'extensions'
      ) {
        this.renderActiveView();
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
      if (
        this.isOpen &&
        this.activeView === 'settings' &&
        this.settingsCategory === 'player'
      ) {
        this.renderActiveView();
      }
    } catch {
      // Ignore
    }
  }

  private async saveSettingsPatch(patch: Partial<AppSettings>): Promise<void> {
    this.settings = await this.bridge.updateSettings(patch);
    if (this.isOpen && (this.activeView === 'settings' || this.activeView === 'quick')) {
      this.renderActiveView();
    }
  }

  private syncDebugPolling(): void {
    const shouldPoll =
      this.isOpen && this.activeView === 'settings' && this.settingsCategory === 'diagnostics';
    if (shouldPoll && this.debugPollTimer === null) {
      this.debugPollTimer = window.setInterval(() => {
        if (
          this.isOpen &&
          this.activeView === 'settings' &&
          this.settingsCategory === 'diagnostics' &&
          !this.debugBusy
        ) {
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
      if (
        this.isOpen &&
        this.activeView === 'settings' &&
        this.settingsCategory === 'diagnostics'
      ) {
        this.renderDiagnosticsIntoCurrentSettings(true);
      }
    } catch {
      // Ignore transient IPC errors
    }
  }

  private renderActiveView(resetScroll = false): void {
    if (this.activeView === 'quick') {
      const prev = resetScroll ? 0 : this.quickBodyEl.scrollTop;
      this.renderQuickControlsDrawer();
      this.quickBodyEl.scrollTop = prev;
      return;
    }

    const prevScroll = resetScroll ? 0 : this.workspaceBodyEl.scrollTop;
    switch (this.activeView) {
      case 'offline':
        this.renderOfflineView();
        break;
      case 'party':
        this.renderPartyView();
        break;
      case 'settings':
        this.renderSettingsView();
        break;
    }
    this.workspaceBodyEl.scrollTop = prevScroll;
  }

  private getOfflineViewState() {
    return {
      downloads: this.downloadsState,
      activeOfflineFilePath: this.activeOfflineFilePath,
      playError: this.offlinePlayError,
      searchQuery: this.offlineSearch,
      filter: this.offlineFilter,
    };
  }

  private renderOfflineView(): void {
    renderOfflineLibraryView(this.workspaceBodyEl, this.getOfflineViewState(), {
      onSearchChanged: (query) => {
        this.offlineSearch = query;
        updateOfflineLibraryContentOnly(this.workspaceBodyEl, this.getOfflineViewState());
      },
      onFilterChanged: (filter) => {
        this.offlineFilter = filter;
        this.renderActiveView(true);
      },
      onChooseDirectory: () => {
        void this.bridge.chooseDownloadDirectory().then((dir) => {
          if (!dir) return;
          this.downloadsState = { ...this.downloadsState, directory: dir };
          void this.bridge.getDownloads().then((d) => {
            this.downloadsState = d;
            this.syncDownloadBadge();
            if (this.isOpen && this.activeView === 'offline') this.renderActiveView();
          });
          if (this.isOpen && this.activeView === 'offline') this.renderActiveView();
        });
      },
      onOpenFolder: () => {
        void this.bridge.openDownloadsFolder();
      },
      onPlayItem: (itemId) => {
        const item = this.downloadsState.items.find((i) => i.id === itemId);
        if (!item) return;
        void (async () => {
          this.offlinePlayError = '';
          const res = this.onPlayOfflineItem
            ? await this.onPlayOfflineItem(item)
            : await this.bridge.mpvPlayLocalFile(item.filePath, item.subtitlePaths);
          if (res.ok) {
            this.activeOfflineFilePath = item.filePath;
            this.close();
          } else {
            this.offlinePlayError = res.error || 'Could not start offline playback.';
            if (this.isOpen && this.activeView === 'offline') this.renderActiveView();
          }
        })();
      },
      onStopOffline: () => {
        this.activeOfflineFilePath = null;
        if (this.onStopOfflineItem) {
          this.onStopOfflineItem();
        } else {
          void this.bridge.mpvStopLocalFile();
        }
        this.updateTriggerVisibility(this.tracker.getSnapshot());
        if (this.isOpen && this.activeView === 'offline') this.renderActiveView();
      },
      onPauseDownload: (id) => {
        void this.bridge.pauseDownload(id);
      },
      onResumeDownload: (id) => {
        void this.bridge.resumeDownload(id);
      },
      onCancelDownload: (id) => {
        void this.bridge.cancelDownload(id);
      },
      onDeleteDownload: (id) => {
        void this.bridge.removeDownload(id, true);
      },
    });
  }

  private renderPartyView(): void {
    const setCopyFeedback = (msg: string) => {
      this.partyCopyFeedback = msg;
      const fb = this.workspaceBodyEl.querySelector<HTMLElement>('[data-wp-copy-feedback]');
      if (fb) fb.textContent = msg;
      window.setTimeout(() => {
        if (this.partyCopyFeedback === msg) {
          this.partyCopyFeedback = '';
          const curFb = this.workspaceBodyEl.querySelector<HTMLElement>('[data-wp-copy-feedback]');
          if (curFb) curFb.textContent = '';
        }
      }, 2200);
    };

    renderWatchPartyView(
      this.workspaceBodyEl,
      {
        party: this.watchPartyState,
        defaultNickname: this.settings.watchParty.nickname,
        defaultHostOnly: this.settings.watchParty.hostOnlyControl,
        joinDraftCode: this.partyJoinDraftCode,
        copyFeedback: this.partyCopyFeedback,
        busy: this.partyBusy,
      },
      {
        onJoinDraftChanged: (code) => {
          this.partyJoinDraftCode = code;
        },
        onCreateRoom: (nickname, hostOnlyControl) => {
          if (this.partyBusy) return;
          void (async () => {
            this.partyBusy = true;
            this.renderActiveView();
            try {
              this.settings = await this.bridge.updateSettings({
                watchParty: { ...this.settings.watchParty, nickname, hostOnlyControl },
              });
              const next = await this.bridge.createWatchParty({ nickname, hostOnlyControl });
              this.watchPartyState = next;
              this.sidebarNav.setWatchPartyInfo(next.status, next.members.length);
            } finally {
              this.partyBusy = false;
              if (this.isOpen && this.activeView === 'party') this.renderActiveView();
            }
          })();
        },
        onJoinRoom: (code, nickname) => {
          if (this.partyBusy) return;
          void (async () => {
            this.partyBusy = true;
            this.renderActiveView();
            try {
              this.settings = await this.bridge.updateSettings({
                watchParty: { ...this.settings.watchParty, nickname },
              });
              this.partyJoinDraftCode = '';
              const next = await this.bridge.joinWatchParty({ code, nickname });
              this.watchPartyState = next;
              this.sidebarNav.setWatchPartyInfo(next.status, next.members.length);
            } finally {
              this.partyBusy = false;
              if (this.isOpen && this.activeView === 'party') this.renderActiveView();
            }
          })();
        },
        onCopyCode: () => {
          const code = this.watchPartyState.roomCode;
          if (!code) return;
          void navigator.clipboard.writeText(code).catch(() => {});
          setCopyFeedback(`Copied code ${code}`);
        },
        onCopyInviteLink: () => {
          const link = this.watchPartyState.inviteLink;
          if (!link) return;
          void navigator.clipboard.writeText(link).catch(() => {});
          setCopyFeedback('Copied invite link');
        },
        onToggleHostOnly: (hostOnly) => {
          void this.bridge.setWatchPartyHostOnly(hostOnly).then((next) => {
            this.watchPartyState = next;
            if (
              this.isOpen &&
              this.activeView === 'party' &&
              !updateWatchPartyViewInPlace(this.workspaceBodyEl, next)
            ) {
              this.renderActiveView();
            }
          });
        },
        onOpenRemotePlayback: () => {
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
        },
        onLeaveRoom: () => {
          if (this.partyBusy) return;
          void (async () => {
            this.partyBusy = true;
            this.renderActiveView();
            try {
              const next = await this.bridge.leaveWatchParty();
              this.watchPartyState = next;
              this.sidebarNav.setWatchPartyInfo(next.status, next.members.length);
            } finally {
              this.partyBusy = false;
              if (this.isOpen && this.activeView === 'party') this.renderActiveView();
            }
          })();
        },
        onSendChat: (text) => {
          void this.bridge.sendWatchPartyChat(text);
        },
      },
    );
  }

  /* ───────────────────────────────────────────────────────────────────────────
   * Player-Only Quick Controls Slide-Over
   * ─────────────────────────────────────────────────────────────────────────── */

  private renderQuickControlsDrawer(): void {
    const snap = this.tracker.getSnapshot();
    const pct = snap.duration > 0 ? Math.min(100, (snap.currentTime / snap.duration) * 100) : 0;

    let mediaHtml = `<div class="empty">Not currently playing. Open a movie or episode to use live playback controls.</div>`;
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
          ${[epTag, m.episodeTitle, idText]
            .filter((v): v is string => Boolean(v))
            .map(escapeHtml)
            .join(' · ')}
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
                    <button class="btn compact" type="button" data-jump-sec="${seg.startSec}" title="Jump to start">Start</button>
                    <button class="btn compact primary" type="button" data-jump-sec="${seg.endSec}" title="Skip to end">Skip</button>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }

    const currentDelay =
      this.subtitleFixer?.getActiveSelectedSubtitleInfo()?.kind === 'embedded'
        ? this.embeddedNudgeDelaySec
        : (this.subtitleFixer?.getExternalSubtitleDelaySec() ?? 0);

    this.quickBodyEl.innerHTML = `
      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Live Playback</h3>
        </div>
        ${mediaHtml}
      </div>

      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Subtitle Sync</h3>
          <button class="btn compact primary" type="button" data-action="auto-sync-subs" ${this.subSyncRunning ? 'disabled' : ''}>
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
        <div class="nudge-row">
          <button class="btn compact se-mono" type="button" data-sub-nudge="-0.5">-0.5s</button>
          <button class="btn compact se-mono" type="button" data-sub-nudge="-0.1">-0.1s</button>
          <button class="btn compact se-mono" type="button" data-sub-reset title="Reset subtitle delay">${currentDelay.toFixed(2)}s</button>
          <button class="btn compact se-mono" type="button" data-sub-nudge="0.1">+0.1s</button>
          <button class="btn compact se-mono" type="button" data-sub-nudge="0.5">+0.5s</button>
        </div>
      </div>

      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Anime4K Upscaling</h3>
          <span class="section-meta se-mono">Ctrl+Shift+U</span>
        </div>
        <div class="row">
          <span class="setting-label" style="font-size:12.5px;">Shader Preset</span>
          <select class="select" data-quick-anime-preset>
            <option value="off" ${this.settings.player.animeUpscalePreset === 'off' ? 'selected' : ''}>Off</option>
            <option value="mode_a" ${this.settings.player.animeUpscalePreset === 'mode_a' ? 'selected' : ''}>Mode A (Fast)</option>
            <option value="mode_aa" ${this.settings.player.animeUpscalePreset === 'mode_aa' ? 'selected' : ''}>Mode A+A (Quality)</option>
            <option value="mode_b" ${this.settings.player.animeUpscalePreset === 'mode_b' ? 'selected' : ''}>Mode B (Soft/Deblur)</option>
            <option value="mode_ca" ${this.settings.player.animeUpscalePreset === 'mode_ca' ? 'selected' : ''}>Mode C+A (Denoise)</option>
          </select>
        </div>
      </div>

      <div class="section">
        <div class="section-head">
          <h3 class="section-title">Skip Markers</h3>
          <button class="btn compact" type="button" data-action="refetch-segments">${SE_ICONS.refresh} Refetch</button>
        </div>
        ${segmentsHtml}
      </div>
    `;

    const liveMediaKey = buildMediaEpisodeKey(snap.media);
    if (liveMediaKey !== this.lastNudgeMediaKey) {
      this.lastNudgeMediaKey = liveMediaKey;
      this.embeddedNudgeDelaySec = 0;
    }

    this.quickBodyEl.querySelector('[data-action="auto-sync-subs"]')?.addEventListener('click', () => {
      void this.runAutoSyncSubtitles();
    });

    for (const btn of Array.from(
      this.quickBodyEl.querySelectorAll<HTMLButtonElement>('[data-sub-nudge]'),
    )) {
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
          appliedViaStremio = Boolean(
            this.subtitleFixer?.setExternalSubtitleDelaySec(action.delaySec),
          );
        }
        if (
          action.applyMpvSubDelay ||
          (action.fallbackToMpvIfExternalUnapplied && !appliedViaStremio)
        ) {
          if (activeKind === 'embedded' || hasRetimed) {
            this.embeddedNudgeDelaySec = action.delaySec;
          }
          void this.bridge.mpvSetSubDelay(action.delaySec);
        }
        this.renderActiveView();
      });
    }

    this.quickBodyEl.querySelector('[data-sub-reset]')?.addEventListener('click', () => {
      this.embeddedNudgeDelaySec = 0;
      this.subtitleFixer?.setExternalSubtitleDelaySec(0);
      void this.bridge.mpvSetSubDelay(0);
      this.lastSubSyncResult = null;
      this.renderActiveView();
    });

    this.quickBodyEl
      .querySelector<HTMLSelectElement>('[data-quick-anime-preset]')
      ?.addEventListener('change', (e) => {
        const animeUpscalePreset = (e.target as HTMLSelectElement).value as AnimeUpscalePreset;
        void this.bridge.mpvSetAnimeUpscale(animeUpscalePreset);
        void this.saveSettingsPatch({
          player: { ...this.settings.player, animeUpscalePreset },
        });
      });

    this.quickBodyEl
      .querySelector('[data-action="refetch-segments"]')
      ?.addEventListener('click', () => {
        void this.tracker.refreshSegments();
      });

    for (const btn of Array.from(
      this.quickBodyEl.querySelectorAll<HTMLButtonElement>('[data-jump-sec]'),
    )) {
      btn.addEventListener('click', () => {
        const sec = Number(btn.dataset.jumpSec);
        if (Number.isFinite(sec)) this.tracker.seek(sec);
      });
    }
  }

  private updateLiveQuickMetrics(snap: PlaybackSnapshot): void {
    const timeEl = this.quickBodyEl.querySelector<HTMLElement>('[data-live-time]');
    const stateEl = this.quickBodyEl.querySelector<HTMLElement>('[data-live-state]');
    const barEl = this.quickBodyEl.querySelector<HTMLElement>('[data-live-bar]');
    if (!timeEl || !stateEl || !barEl) return;

    timeEl.textContent = `${formatTimestamp(snap.currentTime)} / ${formatTimestamp(snap.duration)}`;
    stateEl.textContent = snap.paused ? 'Paused' : 'Playing';
    stateEl.className = `se-status ${snap.paused ? 'muted' : 'ok'}`;
    const pct = snap.duration > 0 ? Math.min(100, (snap.currentTime / snap.duration) * 100) : 0;
    barEl.style.width = `${pct.toFixed(2)}%`;
  }

  /* ───────────────────────────────────────────────────────────────────────────
   * Full-Page Two-Column Enhanced Settings
   * ─────────────────────────────────────────────────────────────────────────── */

  private renderSettingsView(): void {
    const renderNavButton = (item: {
      id: SettingsCategory;
      label: string;
      icon: keyof typeof SE_ICONS;
    }) => `
      <button
        class="settings-nav-btn ${this.settingsCategory === item.id ? 'active' : ''}"
        type="button"
        data-settings-cat="${item.id}"
        aria-current="${this.settingsCategory === item.id ? 'page' : 'false'}"
      >
        ${SE_ICONS[item.icon]}
        <span>${escapeHtml(item.label)}</span>
      </button>
    `;

    this.workspaceBodyEl.innerHTML = `
      <div class="settings-layout">
        <aside class="settings-rail" aria-label="Enhanced settings categories">
          <div class="settings-rail-head">
            <h2 class="settings-rail-title">Enhanced Settings</h2>
            <div class="settings-rail-sub se-mono">v${escapeHtml(this.updateStatus.currentVersion)} · Ctrl+Shift+E</div>
          </div>
          ${SETTINGS_NAV_PRIMARY.map(renderNavButton).join('')}
          <div class="settings-rail-spacer"></div>
          <div class="settings-rail-sep"></div>
          ${SETTINGS_NAV_SECONDARY.map(renderNavButton).join('')}
        </aside>
        <main class="settings-main">
          <div class="settings-main-inner" data-settings-pane></div>
        </main>
      </div>
    `;

    for (const btn of Array.from(
      this.workspaceBodyEl.querySelectorAll<HTMLButtonElement>('[data-settings-cat]'),
    )) {
      btn.addEventListener('click', () => {
        const nextCat = btn.dataset.settingsCat as SettingsCategory | undefined;
        if (!nextCat) return;
        this.settingsCategory = nextCat;
        this.capturingHotkey = false;
        this.syncDebugPolling();
        if (nextCat === 'diagnostics') {
          void this.refreshDebugSnapshot();
        } else if (nextCat === 'extensions') {
          void this.refreshExtensions();
        } else if (nextCat === 'player') {
          void this.refreshServerStatus();
        }
        this.renderActiveView(true);
      });
    }

    const pane = this.workspaceBodyEl.querySelector<HTMLElement>('[data-settings-pane]')!;
    switch (this.settingsCategory) {
      case 'player':
        this.renderPlayerCategory(pane);
        break;
      case 'skip':
        this.renderSkipCategory(pane);
        break;
      case 'subtitles':
        this.renderSubtitlesCategory(pane);
        break;
      case 'streams':
        this.renderStreamsCategory(pane);
        break;
      case 'home':
        this.renderHomeCategory(pane);
        break;
      case 'extensions':
        this.renderExtensionsCategory(pane);
        break;
      case 'diagnostics':
        this.renderDiagnosticsCategory(pane, false);
        break;
    }
  }

  private renderPlayerCategory(pane: HTMLElement): void {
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
      updateStatusText = u.error ? u.error.slice(0, 56) : 'Check failed';
    }

    pane.innerHTML = `
      <div class="settings-cat-head">
        <h3 class="settings-cat-title">Player &amp; Anime4K</h3>
        <p class="settings-cat-desc">Configure native libmpv playback, GPU shader upscaling, next-episode preloading, and desktop updates.</p>
      </div>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Player Engine &amp; Up Next</h4></div>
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
          this.mpvStatus &&
          this.mpvStatus.available &&
          this.mpvStatus.enabled !== this.settings.player.useLibmpv
            ? `<div class="setting-row">
                <div class="setting-hint" style="color:var(--se-warn-text);">Restart required to switch player engine</div>
                <button class="btn compact primary" type="button" data-action="relaunch-app">Relaunch Now</button>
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
      </section>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Anime4K GPU Upscaling</h4></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Shader Preset</div>
            <div class="setting-hint">Real-time GLSL shaders on libmpv (toggle anytime with Ctrl+Shift+U)</div>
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
            <div class="setting-hint">Turns Anime4K on automatically for anime and off for live-action</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-anime-upscale-auto ${this.settings.player.animeUpscaleAutoForAnime ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h4 class="section-title">Runtime &amp; Updates</h4>
          <button class="btn compact" type="button" data-action="probe-server">${SE_ICONS.refresh} Recheck</button>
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
            <span class="se-status ${updateStatusCls} se-tabular">${escapeHtml(updateStatusText)}</span>
            <button class="btn compact ${updateActionId !== 'check-updates' ? 'primary' : ''}" type="button" data-action="${updateActionId}" ${updateActionDisabled ? 'disabled' : ''}>
              ${escapeHtml(updateActionText)}
            </button>
          </div>
        </div>
      </section>
    `;

    pane.querySelector<HTMLInputElement>('[data-use-libmpv]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        player: { ...this.settings.player, useLibmpv: (e.target as HTMLInputElement).checked },
      });
    });
    pane.querySelector('[data-action="relaunch-app"]')?.addEventListener('click', () => {
      void this.bridge.relaunchApp();
    });
    pane.querySelector<HTMLInputElement>('[data-preload-next]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        player: {
          ...this.settings.player,
          preloadNextEpisode: (e.target as HTMLInputElement).checked,
        },
      });
    });
    pane.querySelector<HTMLInputElement>('[data-autoplay-next]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        player: {
          ...this.settings.player,
          autoPlayNextEpisode: (e.target as HTMLInputElement).checked,
        },
      });
    });
    pane
      .querySelector<HTMLSelectElement>('[data-anime-upscale-preset]')
      ?.addEventListener('change', (e) => {
        const animeUpscalePreset = (e.target as HTMLSelectElement).value as AnimeUpscalePreset;
        void this.bridge.mpvSetAnimeUpscale(animeUpscalePreset);
        void this.saveSettingsPatch({
          player: { ...this.settings.player, animeUpscalePreset },
        });
      });
    pane
      .querySelector<HTMLInputElement>('[data-anime-upscale-auto]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          player: {
            ...this.settings.player,
            animeUpscaleAutoForAnime: (e.target as HTMLInputElement).checked,
          },
        });
      });
    pane.querySelector('[data-action="probe-server"]')?.addEventListener('click', () => {
      void this.refreshServerStatus();
    });
    pane.querySelector('[data-action="check-updates"]')?.addEventListener('click', () => {
      void this.bridge.checkForUpdates();
    });
    pane.querySelector('[data-action="install-update"]')?.addEventListener('click', () => {
      void this.bridge.downloadAndInstallUpdate();
    });
    pane.querySelector('[data-action="relaunch-update"]')?.addEventListener('click', () => {
      void this.bridge.quitAndInstallUpdate();
    });
  }

  private renderSkipCategory(pane: HTMLElement): void {
    const s = this.settings.skip;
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

    pane.innerHTML = `
      <div class="settings-cat-head">
        <h3 class="settings-cat-title">Skip Intro &amp; Credits</h3>
        <p class="settings-cat-desc">Automatically detect intros, recaps, outros, and post-credits using IntroDB and AniSkip.</p>
      </div>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Skip Overlay</h4></div>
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
          <button class="btn compact primary se-mono" type="button" data-action="bind-hotkey">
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
      </section>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Segment Rules</h4></div>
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
      </section>
    `;

    pane.querySelector<HTMLInputElement>('[data-skip-master]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        skip: { ...this.settings.skip, enabled: (e.target as HTMLInputElement).checked },
      });
    });
    pane.querySelector('[data-action="bind-hotkey"]')?.addEventListener('click', () => {
      this.capturingHotkey = true;
      this.renderActiveView();
    });
    const autoDelayInput = pane.querySelector<HTMLInputElement>('[data-auto-delay]');
    autoDelayInput?.addEventListener('input', () => {
      const lbl = pane.querySelector<HTMLElement>('[data-auto-delay-label]');
      if (lbl) lbl.textContent = `${autoDelayInput.value}s`;
    });
    autoDelayInput?.addEventListener('change', () => {
      void this.saveSettingsPatch({
        skip: { ...this.settings.skip, autoSkipDelaySec: Number(autoDelayInput.value) },
      });
    });
    pane.querySelector<HTMLInputElement>('[data-undo-toast]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        skip: { ...this.settings.skip, showUndoToast: (e.target as HTMLInputElement).checked },
      });
    });

    for (const input of Array.from(pane.querySelectorAll<HTMLInputElement>('[data-seg-show]'))) {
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
    for (const input of Array.from(pane.querySelectorAll<HTMLInputElement>('[data-seg-auto]'))) {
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

  private renderSubtitlesCategory(pane: HTMLElement): void {
    pane.innerHTML = `
      <div class="settings-cat-head">
        <h3 class="settings-cat-title">Subtitles &amp; Smart Assist</h3>
        <p class="settings-cat-desc">Customize typography presets, automatic track selection, encoding/FPS repair, and ASS scaling.</p>
      </div>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Appearance &amp; Rendering</h4></div>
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
            <div class="setting-label">ASS Subtitle Size: <span class="se-mono" data-ass-size-label>${this.settings.subtitles.assFontSizePercent}%</span></div>
            <div class="setting-hint">Live-scales ASS/SSA text</div>
          </div>
          <div class="row-wrap">
            <input class="slider-input" style="width:104px;" type="range" min="50" max="250" step="5" value="${this.settings.subtitles.assFontSizePercent}" data-ass-size-slider />
            <button class="btn compact se-mono" type="button" data-action="reset-ass-size" title="Reset to 100%">100%</button>
          </div>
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
      </section>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Auto-Pick &amp; Sync</h4></div>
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
            <div class="setting-label">Auto-Sync External Subtitles on Load</div>
            <div class="setting-hint">Aligns newly loaded subtitles using embedded tracks or speech</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-sub-autosync ${this.settings.subtitles.autoSyncExternalOnLoad ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </section>
    `;

    pane
      .querySelector<HTMLSelectElement>('[data-sub-style-preset]')
      ?.addEventListener('change', (e) => {
        const stylePreset = (e.target as HTMLSelectElement).value as SubtitleStylePresetId;
        void this.bridge.mpvSetSubtitleStylePreset(stylePreset);
        void this.saveSettingsPatch({
          subtitles: { ...this.settings.subtitles, stylePreset },
        });
      });

    const assSlider = pane.querySelector<HTMLInputElement>('[data-ass-size-slider]');
    assSlider?.addEventListener('input', () => {
      const lbl = pane.querySelector<HTMLElement>('[data-ass-size-label]');
      if (lbl) lbl.textContent = `${assSlider.value}%`;
    });
    assSlider?.addEventListener('change', () => {
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, assFontSizePercent: Number(assSlider.value) },
      });
    });

    pane.querySelector('[data-action="reset-ass-size"]')?.addEventListener('click', () => {
      void this.saveSettingsPatch({
        subtitles: { ...this.settings.subtitles, assFontSizePercent: 100 },
      });
    });
    pane.querySelector<HTMLInputElement>('[data-sub-fix]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        subtitles: {
          ...this.settings.subtitles,
          fixOverlapsAndPosition: (e.target as HTMLInputElement).checked,
        },
      });
    });
    pane
      .querySelector<HTMLInputElement>('[data-sub-auto-verify]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          subtitles: {
            ...this.settings.subtitles,
            autoVerifyExternalBatch: (e.target as HTMLInputElement).checked,
          },
        });
      });
    pane
      .querySelector<HTMLInputElement>('[data-sub-smart-pick]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          subtitles: {
            ...this.settings.subtitles,
            smartAutoPick: (e.target as HTMLInputElement).checked,
          },
        });
      });
    pane.querySelector<HTMLInputElement>('[data-sub-autosync]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        subtitles: {
          ...this.settings.subtitles,
          autoSyncExternalOnLoad: (e.target as HTMLInputElement).checked,
        },
      });
    });
  }

  private renderStreamsCategory(pane: HTMLElement): void {
    pane.innerHTML = `
      <div class="settings-cat-head">
        <h3 class="settings-cat-title">Recommended Stream Picker</h3>
        <p class="settings-cat-desc">Rank streams automatically by embedded subtitles, cached debrid availability, seeders, and resolution.</p>
      </div>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Ranking &amp; Probing</h4></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Show Recommended Stream Card</div>
            <div class="setting-hint">Displays the top-ranked stream with one-click Play and Offline save buttons</div>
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
      </section>
    `;

    pane
      .querySelector<HTMLInputElement>('[data-picker-enabled]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          streamPicker: {
            ...this.settings.streamPicker,
            enabled: (e.target as HTMLInputElement).checked,
          },
        });
      });
    pane
      .querySelector<HTMLSelectElement>('[data-picker-lang]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          streamPicker: {
            ...this.settings.streamPicker,
            preferredSubLang: (e.target as HTMLSelectElement).value,
          },
        });
      });
    pane
      .querySelector<HTMLInputElement>('[data-picker-debrid]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          streamPicker: {
            ...this.settings.streamPicker,
            preferCachedDebrid: (e.target as HTMLInputElement).checked,
          },
        });
      });
    pane
      .querySelector<HTMLSelectElement>('[data-picker-stop-after]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          streamPicker: {
            ...this.settings.streamPicker,
            stopAfterVerifiedCount: Number((e.target as HTMLSelectElement).value),
          },
        });
      });
    pane
      .querySelector<HTMLInputElement>('[data-picker-torbox-hints]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          streamPicker: {
            ...this.settings.streamPicker,
            probeCachedTorBox: (e.target as HTMLInputElement).checked,
          },
        });
      });
    const probeSlider = pane.querySelector<HTMLInputElement>('[data-probe-lookups-slider]');
    probeSlider?.addEventListener('input', () => {
      const lbl = pane.querySelector<HTMLElement>('[data-probe-lookups-label]');
      if (lbl) lbl.textContent = probeSlider.value === '0' ? 'Off' : probeSlider.value;
    });
    probeSlider?.addEventListener('change', () => {
      void this.saveSettingsPatch({
        streamPicker: {
          ...this.settings.streamPicker,
          maxProbeLookups: Number(probeSlider.value),
        },
      });
    });
  }

  private renderHomeCategory(pane: HTMLElement): void {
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

    pane.innerHTML = `
      <div class="settings-cat-head">
        <h3 class="settings-cat-title">Home &amp; Account</h3>
        <p class="settings-cat-desc">Customize discovery rows on your Stremio Board and manage local account sync.</p>
      </div>

      <section class="section">
        <div class="section-head"><h4 class="section-title">Home &amp; Discovery</h4></div>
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
      </section>

      <section class="section">
        <div class="section-head">
          <h4 class="section-title">Account Sync &amp; Local Import</h4>
          <span class="se-status ${status.cls}">${escapeHtml(status.label)}</span>
        </div>
        <div class="section-meta" style="margin-bottom:4px; color:var(--se-text-secondary);">${escapeHtml(userLabel)}</div>
        <div class="section-meta se-tabular" style="margin-bottom:14px;">
          Last synced ${escapeHtml(syncedTime)} · ${lib.totalItems} library items · ${lib.addons.length} addons${lib.hydratedFromLocal ? ' · Imported locally' : ''}
        </div>
        ${lib.error ? `<div class="notice" style="margin-bottom:14px;">${escapeHtml(lib.error)}</div>` : ''}
        <div class="row-wrap">
          <button class="btn primary" type="button" data-action="sync-library" ${this.librarySyncing ? 'disabled' : ''}>
            ${SE_ICONS.refresh} ${this.librarySyncing ? 'Syncing...' : 'Sync Now'}
          </button>
          <button class="btn" type="button" data-action="reimport-local" title="Import profile, addons, settings, and library from local Stremio Desktop">
            Import Local Stremio
          </button>
        </div>
      </section>
    `;

    pane
      .querySelector<HTMLInputElement>('[data-home-watchlist]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          home: { ...this.settings.home, showWatchlistRow: (e.target as HTMLInputElement).checked },
        });
      });
    pane.querySelector<HTMLInputElement>('[data-home-recs]')?.addEventListener('change', (e) => {
      void this.saveSettingsPatch({
        home: { ...this.settings.home, showRecommendedRow: (e.target as HTMLInputElement).checked },
      });
    });
    pane
      .querySelector<HTMLInputElement>('[data-home-morelikethis]')
      ?.addEventListener('change', (e) => {
        void this.saveSettingsPatch({
          home: { ...this.settings.home, showMoreLikeThis: (e.target as HTMLInputElement).checked },
        });
      });

    pane.querySelector('[data-action="sync-library"]')?.addEventListener('click', async () => {
      this.librarySyncing = true;
      this.renderActiveView();
      try {
        this.library = await this.bridge.syncLibrary();
      } finally {
        this.librarySyncing = false;
        if (this.isOpen && this.activeView === 'settings' && this.settingsCategory === 'home') {
          this.renderActiveView();
        }
      }
    });
    pane.querySelector('[data-action="reimport-local"]')?.addEventListener('click', async () => {
      await this.bridge.reimportLocalStremio();
    });
  }

  private renderExtensionsCategory(pane: HTMLElement): void {
    const kind = this.extensionSubKind;
    const pluginsCount = this.extensions?.plugins.length ?? 0;
    const themesCount = this.extensions?.themes.length ?? 0;
    const items: ExtensionMetadata[] =
      kind === 'plugin' ? (this.extensions?.plugins ?? []) : (this.extensions?.themes ?? []);
    const dirLabel = kind === 'plugin' ? this.extensions?.pluginsDir : this.extensions?.themesDir;
    const isPlugin = kind === 'plugin';

    const noticeHtml = isPlugin
      ? `<div class="notice"><strong>Opt-in security:</strong> Local <code>.js</code> plugins start disabled by default. Inspect code via <strong>View Source</strong> before enabling.</div>`
      : `<div class="notice"><strong>Live CSS themes:</strong> Drop any <code>.css</code> file into your Themes folder to hot-reload styles without restarting.</div>`;

    const listHtml =
      items.length === 0
        ? `<section class="section"><div class="empty">No local ${isPlugin ? '.js plugins' : '.css themes'} found yet.</div></section>`
        : `<section class="section"><div class="divider-list">${items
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
                    <button class="btn compact" type="button" data-ext-source="${escapeHtml(item.id)}">View Source</button>
                  </div>
                </div>
              `;
            })
            .join('')}</div></section>`;

    pane.innerHTML = `
      <div class="settings-cat-head">
        <h3 class="settings-cat-title">Extensions</h3>
        <p class="settings-cat-desc">Manage local JavaScript plugins and hot-reloading CSS themes.</p>
      </div>

      <div class="row" style="flex-wrap:wrap; gap:10px;">
        <div class="segmented" role="tablist" aria-label="Extension type">
          <button class="seg-btn ${isPlugin ? 'active' : ''}" type="button" data-ext-kind="plugin">Plugins (${pluginsCount})</button>
          <button class="seg-btn ${!isPlugin ? 'active' : ''}" type="button" data-ext-kind="theme">Themes (${themesCount})</button>
        </div>
        <div class="row-wrap">
          <button class="btn primary" type="button" data-action="open-folder">${SE_ICONS.folder} Open ${isPlugin ? 'Plugins' : 'Themes'} Folder</button>
          <button class="btn" type="button" data-action="refresh-ext">${SE_ICONS.refresh} Refresh</button>
        </div>
      </div>

      ${noticeHtml}
      ${dirLabel ? `<div class="section-meta se-mono" style="font-size:11.5px; word-break:break-all;">${escapeHtml(dirLabel)}</div>` : ''}
      ${listHtml}
    `;

    for (const btn of Array.from(pane.querySelectorAll<HTMLButtonElement>('[data-ext-kind]'))) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.extKind as ExtensionKind | undefined;
        if (!next) return;
        this.extensionSubKind = next;
        this.renderActiveView(true);
      });
    }

    pane.querySelector('[data-action="open-folder"]')?.addEventListener('click', () => {
      void this.bridge.openExtensionsFolder(kind);
    });
    pane.querySelector('[data-action="refresh-ext"]')?.addEventListener('click', () => {
      void this.refreshExtensions();
    });

    for (const input of Array.from(pane.querySelectorAll<HTMLInputElement>('[data-ext-toggle]'))) {
      input.addEventListener('change', () => {
        const id = input.dataset.extToggle!;
        void this.bridge.toggleExtension(kind, id, input.checked).then((updated) => {
          this.extensions = updated;
          if (
            this.isOpen &&
            this.activeView === 'settings' &&
            this.settingsCategory === 'extensions'
          ) {
            this.renderActiveView();
          }
        });
      });
    }

    for (const btn of Array.from(pane.querySelectorAll<HTMLButtonElement>('[data-ext-source]'))) {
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

  private renderDiagnosticsIntoCurrentSettings(preserveLogScroll: boolean): void {
    const pane = this.workspaceBodyEl.querySelector<HTMLElement>('[data-settings-pane]');
    if (!pane) {
      this.renderActiveView();
      return;
    }
    this.renderDiagnosticsCategory(pane, preserveLogScroll);
  }

  private renderDiagnosticsCategory(pane: HTMLElement, preserveLogScroll: boolean): void {
    const prevLogScroll = preserveLogScroll
      ? (pane.querySelector<HTMLDivElement>('.debug-log-box')?.scrollTop ?? 0)
      : 0;
    const snap = this.debugSnapshot;

    if (!snap) {
      pane.innerHTML = `
        <div class="settings-cat-head">
          <h3 class="settings-cat-title">Diagnostics</h3>
          <p class="settings-cat-desc">Inspect live playback engine status, proxy routing, and redacted event logs.</p>
        </div>
        <section class="section">
          <div class="empty">Loading live playback diagnostics...</div>
        </section>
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

    pane.innerHTML = `
      <div class="settings-cat-head">
        <h3 class="settings-cat-title">Diagnostics</h3>
        <p class="settings-cat-desc">Shortcut: Ctrl+Shift+D · API keys and Debrid tokens are automatically redacted in reports.</p>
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

      <section class="section">
        <div class="section-head"><h4 class="section-title">Diagnostic Switches</h4></div>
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
      </section>

      <section class="section">
        <div class="section-head">
          <h4 class="section-title">Live Event Log</h4>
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
      </section>
    `;

    const logBox = pane.querySelector<HTMLDivElement>('.debug-log-box');
    if (logBox && preserveLogScroll) {
      logBox.scrollTop = prevLogScroll;
    }

    pane.querySelector('[data-dbg-copy]')?.addEventListener('click', async () => {
      try {
        const latest = await this.bridge.getDebugSnapshot();
        this.debugSnapshot = latest;
        const report = formatDiagnosticReport(latest);
        await navigator.clipboard.writeText(report);
        this.debugCopyFeedback = 'Copied Report ✓';
        this.renderDiagnosticsIntoCurrentSettings(true);
        window.setTimeout(() => {
          this.debugCopyFeedback = '';
          if (
            this.isOpen &&
            this.activeView === 'settings' &&
            this.settingsCategory === 'diagnostics'
          ) {
            this.renderDiagnosticsIntoCurrentSettings(true);
          }
        }, 2200);
      } catch {
        this.debugCopyFeedback = 'Copy Failed';
        this.renderDiagnosticsIntoCurrentSettings(true);
      }
    });

    pane.querySelector('[data-dbg-health]')?.addEventListener('click', async () => {
      if (this.debugBusy) return;
      this.debugBusy = true;
      this.renderDiagnosticsIntoCurrentSettings(true);
      try {
        this.debugSnapshot = await this.bridge.runDebugHealthCheck();
      } finally {
        this.debugBusy = false;
        if (
          this.isOpen &&
          this.activeView === 'settings' &&
          this.settingsCategory === 'diagnostics'
        ) {
          this.renderDiagnosticsIntoCurrentSettings(false);
        }
      }
    });

    pane.querySelector('[data-dbg-open-file]')?.addEventListener('click', () => {
      void this.bridge.openDebugLogFile();
    });

    pane.querySelector('[data-dbg-clear]')?.addEventListener('click', async () => {
      await this.bridge.clearDebugLogs();
      await this.refreshDebugSnapshot();
    });

    pane
      .querySelector<HTMLInputElement>('[data-dbg-bypass]')
      ?.addEventListener('change', async (e) => {
        const checked = (e.currentTarget as HTMLInputElement).checked;
        this.debugSnapshot = await this.bridge.setDebugOptions({ bypassLocalProxy: checked });
        if (
          this.isOpen &&
          this.activeView === 'settings' &&
          this.settingsCategory === 'diagnostics'
        ) {
          this.renderDiagnosticsIntoCurrentSettings(true);
        }
      });

    pane
      .querySelector<HTMLInputElement>('[data-dbg-verbose]')
      ?.addEventListener('change', async (e) => {
        const checked = (e.currentTarget as HTMLInputElement).checked;
        this.debugSnapshot = await this.bridge.setDebugOptions({ verboseMpvLogs: checked });
        if (
          this.isOpen &&
          this.activeView === 'settings' &&
          this.settingsCategory === 'diagnostics'
        ) {
          this.renderDiagnosticsIntoCurrentSettings(true);
        }
      });

    for (const btn of Array.from(pane.querySelectorAll<HTMLButtonElement>('[data-dbg-filter]'))) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.dbgFilter as DebugFilter | undefined;
        if (!next) return;
        this.debugFilter = next;
        this.renderDiagnosticsIntoCurrentSettings(false);
      });
    }
  }
}
