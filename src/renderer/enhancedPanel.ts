import { formatTimestamp, SEGMENT_LABELS } from '../shared/skipLogic';
import { SUPPORTED_SUB_LANGUAGES } from '../shared/streamScorer';
import { SUBTITLE_PRESET_LIST } from '../shared/subtitlePresets';
import type {
  AnimeUpscalePreset,
  AppSettings,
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

type PanelTab = 'now' | 'downloads' | 'party' | 'library' | 'skip' | 'plugins' | 'themes';
type LibrarySubTab = 'watching' | 'watchlist' | 'watched' | 'addons';

const SEGMENT_ORDER: SegmentType[] = ['intro', 'recap', 'outro', 'post_credits'];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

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

  private isOpen = false;
  private activeTab: PanelTab = 'now';
  private librarySubTab: LibrarySubTab = 'watching';
  private librarySearch = '';
  private librarySyncing = false;
  private capturingHotkey = false;

  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly fabBtn: HTMLButtonElement;
  private readonly backdrop: HTMLDivElement;
  private readonly drawer: HTMLDivElement;
  private readonly bodyEl: HTMLDivElement;
  private readonly modalEl: HTMLDivElement;
  private readonly modalTitleEl: HTMLDivElement;
  private readonly modalCodeEl: HTMLPreElement;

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
        :host {
          all: initial;
          font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif;
          color: #f4f4f8;
        }
        * { box-sizing: border-box; }
        .fab {
          position: fixed;
          top: 21px;
          right: 146px;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 7px 12px;
          border-radius: 999px;
          border: 1px solid rgba(167, 139, 250, 0.42);
          background: rgba(16, 14, 26, 0.92);
          color: #ede9fe;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0.03em;
          cursor: pointer;
          pointer-events: auto;
          box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4);
          transition: background 150ms ease, transform 120ms ease;
        }
        .fab.hidden-for-video {
          display: none;
        }
        .fab:hover {
          background: rgba(123, 91, 245, 0.94);
          transform: translateY(-1px);
        }
        .fab-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #a78bfa;
        }
        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(5, 4, 10, 0.56);
          display: none;
          pointer-events: none;
        }
        .backdrop.open {
          display: block;
          pointer-events: auto;
        }
        .drawer {
          position: fixed;
          top: 0;
          right: 0;
          width: 440px;
          max-width: 94vw;
          height: 100vh;
          background: rgba(15, 14, 23, 0.98);
          border-left: 1px solid rgba(255, 255, 255, 0.1);
          display: none;
          flex-direction: column;
          pointer-events: none;
          box-shadow: -16px 0 48px rgba(0, 0, 0, 0.65);
        }
        .drawer.open {
          display: flex;
          pointer-events: auto;
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 16px 18px 12px;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        }
        .title-group h2 {
          margin: 0;
          font-size: 16px;
          font-weight: 700;
          color: #ffffff;
        }
        .title-group span {
          font-size: 11px;
          color: rgba(255, 255, 255, 0.52);
        }
        .close-btn {
          width: 30px;
          height: 30px;
          border-radius: 8px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.05);
          color: #e2e0f0;
          font-size: 18px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
        }
        .close-btn:hover { background: rgba(255, 255, 255, 0.14); }
        .tabs {
          display: grid;
          grid-template-columns: repeat(6, 1fr);
          gap: 3px;
          padding: 10px 10px;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        }
        .subtabs {
          display: flex;
          gap: 6px;
          flex-wrap: wrap;
        }
        .subtab-btn {
          padding: 5px 10px;
          border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.05);
          color: rgba(255, 255, 255, 0.72);
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
        }
        .subtab-btn.active {
          background: rgba(123, 91, 245, 0.32);
          border-color: rgba(167, 139, 250, 0.55);
          color: #f5f3ff;
        }
        .search-input {
          width: 100%;
          padding: 8px 11px;
          border-radius: 9px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.05);
          color: #fff;
          font-size: 12px;
          outline: none;
        }
        .search-input:focus {
          border-color: rgba(167, 139, 250, 0.6);
        }
        .lib-item {
          display: flex;
          align-items: center;
          gap: 11px;
          padding: 9px 10px;
          border-radius: 10px;
          background: rgba(255, 255, 255, 0.035);
          border: 1px solid rgba(255, 255, 255, 0.07);
          cursor: pointer;
          transition: background 140ms ease, border-color 140ms ease;
        }
        .lib-item:hover {
          background: rgba(123, 91, 245, 0.16);
          border-color: rgba(167, 139, 250, 0.4);
        }
        .lib-poster {
          width: 36px;
          height: 52px;
          border-radius: 6px;
          object-fit: cover;
          background: rgba(255, 255, 255, 0.08);
          flex-shrink: 0;
        }
        .lib-info {
          min-width: 0;
          flex: 1;
        }
        .lib-name {
          font-size: 13px;
          font-weight: 600;
          color: #fff;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .lib-sub {
          font-size: 11px;
          color: rgba(255, 255, 255, 0.58);
          margin-top: 2px;
        }
        .tab-btn {
          padding: 7px 6px;
          border-radius: 8px;
          border: 1px solid transparent;
          background: transparent;
          color: rgba(255, 255, 255, 0.62);
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          transition: background 140ms ease, color 140ms ease;
        }
        .tab-btn:hover {
          background: rgba(255, 255, 255, 0.06);
          color: #fff;
        }
        .tab-btn.active {
          background: rgba(123, 91, 245, 0.25);
          border-color: rgba(167, 139, 250, 0.45);
          color: #ede9fe;
        }
        .body {
          flex: 1;
          overflow-y: auto;
          padding: 16px;
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .card {
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 12px;
          padding: 13px 14px;
        }
        .card-title {
          font-size: 11px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.07em;
          color: rgba(255, 255, 255, 0.5);
          margin-bottom: 8px;
          display: flex;
          align-items: center;
          justify-content: space-between;
        }
        .row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 3px 9px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 600;
        }
        .pill.ok {
          background: rgba(34, 197, 94, 0.16);
          color: #86efac;
          border: 1px solid rgba(34, 197, 94, 0.35);
        }
        .pill.warn {
          background: rgba(245, 158, 11, 0.16);
          color: #fcd34d;
          border: 1px solid rgba(245, 158, 11, 0.35);
        }
        .pill.err {
          background: rgba(239, 68, 68, 0.18);
          color: #fca5a5;
          border: 1px solid rgba(239, 68, 68, 0.35);
        }
        .pill.muted {
          background: rgba(255, 255, 255, 0.07);
          color: rgba(255, 255, 255, 0.65);
          border: 1px solid rgba(255, 255, 255, 0.12);
        }
        .btn {
          padding: 6px 11px;
          border-radius: 8px;
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.07);
          color: #f4f4f8;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          transition: background 140ms ease;
        }
        .btn:hover { background: rgba(255, 255, 255, 0.16); }
        .btn.primary {
          background: rgba(123, 91, 245, 0.35);
          border-color: rgba(167, 139, 250, 0.55);
          color: #f5f3ff;
        }
        .btn.primary:hover { background: rgba(123, 91, 245, 0.55); }
        .media-title {
          font-size: 15px;
          font-weight: 700;
          color: #fff;
          margin-bottom: 4px;
        }
        .media-sub {
          font-size: 12px;
          color: rgba(255, 255, 255, 0.62);
          margin-bottom: 10px;
        }
        .time-readout {
          font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
          font-size: 14px;
          font-weight: 700;
          color: #c4b5fd;
        }
        .progress-track {
          margin-top: 8px;
          height: 5px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.1);
          overflow: hidden;
        }
        .progress-fill {
          height: 100%;
          background: linear-gradient(90deg, #8b5cf6, #38bdf8);
        }
        .seg-item {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 8px 10px;
          border-radius: 8px;
          background: rgba(255, 255, 255, 0.03);
          border: 1px solid rgba(255, 255, 255, 0.07);
          margin-top: 6px;
        }
        .seg-item.active {
          border-color: rgba(167, 139, 250, 0.65);
          background: rgba(123, 91, 245, 0.18);
        }
        .seg-name {
          font-size: 13px;
          font-weight: 600;
        }
        .seg-time {
          font-size: 11px;
          color: rgba(255, 255, 255, 0.62);
          font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        }
        .switch {
          position: relative;
          display: inline-block;
          width: 38px;
          height: 21px;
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
          background: rgba(255, 255, 255, 0.16);
          cursor: pointer;
          transition: background 150ms ease;
        }
        .slider::before {
          content: '';
          position: absolute;
          width: 15px;
          height: 15px;
          left: 3px;
          top: 3px;
          border-radius: 50%;
          background: #fff;
          transition: transform 150ms ease;
        }
        .switch input:checked + .slider {
          background: #7c5bf5;
        }
        .switch input:checked + .slider::before {
          transform: translateX(17px);
        }
        .setting-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 9px 0;
          border-bottom: 1px solid rgba(255, 255, 255, 0.06);
          gap: 12px;
        }
        .setting-row:last-child { border-bottom: none; }
        .setting-label { font-size: 13px; font-weight: 600; }
        .setting-hint { font-size: 11px; color: rgba(255, 255, 255, 0.55); margin-top: 2px; }
        .seg-table {
          width: 100%;
          border-collapse: collapse;
          font-size: 12px;
        }
        .seg-table th {
          text-align: left;
          font-size: 11px;
          color: rgba(255, 255, 255, 0.5);
          padding-bottom: 8px;
          font-weight: 600;
        }
        .seg-table td {
          padding: 7px 0;
          border-top: 1px solid rgba(255, 255, 255, 0.06);
        }
        .seg-table th:not(:first-child),
        .seg-table td:not(:first-child) {
          text-align: center;
        }
        .ext-card {
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 11px;
          padding: 12px;
          display: flex;
          flex-direction: column;
          gap: 7px;
        }
        .ext-desc {
          font-size: 12px;
          color: rgba(255, 255, 255, 0.66);
          line-height: 1.4;
        }
        .ext-meta {
          font-size: 11px;
          color: rgba(255, 255, 255, 0.45);
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .notice {
          font-size: 12px;
          line-height: 1.45;
          padding: 10px 12px;
          border-radius: 10px;
          background: rgba(123, 91, 245, 0.12);
          border: 1px solid rgba(167, 139, 250, 0.28);
          color: #ddd6fe;
        }
        .empty {
          font-size: 12px;
          color: rgba(255, 255, 255, 0.52);
          text-align: center;
          padding: 18px 8px;
        }
        .modal {
          position: fixed;
          inset: 0;
          background: rgba(5, 4, 10, 0.72);
          display: none;
          align-items: center;
          justify-content: center;
          padding: 24px;
          pointer-events: auto;
          z-index: 20;
        }
        .modal.open { display: flex; }
        .modal-card {
          width: 720px;
          max-width: 92vw;
          max-height: 82vh;
          background: #12111d;
          border: 1px solid rgba(255, 255, 255, 0.14);
          border-radius: 14px;
          display: flex;
          flex-direction: column;
          overflow: hidden;
          box-shadow: 0 24px 64px rgba(0, 0, 0, 0.75);
        }
        .modal-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 12px 16px;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
          font-size: 13px;
          font-weight: 700;
        }
        .modal-code {
          margin: 0;
          padding: 14px 16px;
          overflow: auto;
          font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
          font-size: 12px;
          line-height: 1.5;
          color: #e4e4f7;
          background: #0b0a12;
          white-space: pre;
        }
      </style>

      <button class="fab" type="button" title="Stremio Enhanced (Ctrl+Shift+E)">
        <span class="fab-dot"></span>
        <span>Enhanced</span>
      </button>

      <div class="backdrop"></div>

      <aside class="drawer" role="dialog" aria-label="Stremio Enhanced Settings">
        <div class="header">
          <div class="title-group">
            <h2>Stremio Enhanced</h2>
            <span>Custom Local Edition · Ctrl+Shift+E</span>
          </div>
          <button class="close-btn" type="button" title="Close">&times;</button>
        </div>

        <div class="tabs">
          <button class="tab-btn active" data-tab="now" type="button">Now</button>
          <button class="tab-btn" data-tab="downloads" type="button">Offline</button>
          <button class="tab-btn" data-tab="party" type="button">Party</button>
          <button class="tab-btn" data-tab="library" type="button">Library</button>
          <button class="tab-btn" data-tab="skip" type="button">Settings</button>
          <button class="tab-btn" data-tab="plugins" type="button">Plugins</button>
          <button class="tab-btn" data-tab="themes" type="button">Themes</button>
        </div>

        <div class="body"></div>
      </aside>

      <div class="modal">
        <div class="modal-card">
          <div class="modal-header">
            <div class="modal-title">Source Preview</div>
            <button class="close-btn modal-close" type="button">&times;</button>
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

    this.fabBtn.addEventListener('click', () => this.toggle());
    this.backdrop.addEventListener('click', () => this.close());
    this.shadow.querySelector('.drawer .close-btn')!.addEventListener('click', () => this.close());
    this.shadow.querySelector('.modal-close')!.addEventListener('click', () => {
      this.modalEl.classList.remove('open');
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

    for (const tabBtn of Array.from(this.shadow.querySelectorAll<HTMLButtonElement>('.tab-btn'))) {
      tabBtn.addEventListener('click', () => {
        const nextTab = tabBtn.dataset.tab as PanelTab;
        if (!nextTab) return;
        this.activeTab = nextTab;
        this.capturingHotkey = false;
        this.updateTabButtons();
        this.renderTab();
      });
    }
  }

  mount(): void {
    this.attachToViewport();
    document.addEventListener('fullscreenchange', () => this.attachToViewport());
    window.addEventListener('keydown', this.handleGlobalKeyDown, true);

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
    void this.bridge.getDownloads().then((d) => {
      this.downloadsState = d;
      if (this.isOpen && this.activeTab === 'downloads') this.renderTab();
    }).catch(() => {});
    this.bridge.onDownloadsChanged((d) => {
      this.downloadsState = d;
      if (this.isOpen && this.activeTab === 'downloads') this.renderTab();
    });
  }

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
      this.renderTab();
    }
  }

  setUpdateStatus(status: UpdateStatus): void {
    this.updateStatus = status;
    if (this.isOpen && this.activeTab === 'now') {
      this.renderTab();
    }
  }

  private partyBusy = false;

  setWatchPartyState(state: WatchPartyState): void {
    this.watchPartyState = state;
    if (this.isOpen && this.activeTab === 'party') {
      // Preserve in-progress chat/code/nickname inputs by updating dynamic Watch Party sections in place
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
      this.renderTab();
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

    // In HTML5 mode, subtitleFixer captures external subtitle text;
    // we also pass the active external subtitle URL straight from Stremio's useVideo() state
    // so Main Process can fetch/convert it reliably even for extensionless addon URLs.
    const subtitleText = this.subtitleFixer?.getCapturedSubtitleText() ?? '';
    const subtitleUrl = this.subtitleFixer?.getActiveExternalSubtitleUrl() ?? undefined;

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
      this.lastSubSyncResult = res;
      if (res.ok) {
        if (res.retimedVttUrl) {
          const loaded = await this.bridge.mpvLoadRetimedSub(res.retimedVttUrl, 'Enhanced Synced');
          if (loaded.ok) {
            this.subtitleFixer?.disableExternalStremioSubtitle();
          }
        } else {
          void this.bridge.mpvClearRetimedSub();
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

  open(): void {
    this.isOpen = true;
    this.backdrop.classList.add('open');
    this.drawer.classList.add('open');
    void this.refreshExtensions();
    void this.refreshServerStatus();
    this.renderTab();
  }

  close(): void {
    this.isOpen = false;
    this.capturingHotkey = false;
    this.backdrop.classList.remove('open');
    this.drawer.classList.remove('open');
    this.modalEl.classList.remove('open');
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
    // Completely hide the pill during active video playback so Chromium keeps DirectComposition hardware video overlays active
    if (snapshot.isPlayerRoute && !snapshot.paused && !this.isOpen) {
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
      btn.classList.toggle('active', btn.dataset.tab === this.activeTab);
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

  private renderTab(): void {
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
    }
  }

  private renderLibraryTab(): void {
    const lib = this.library;
    const sourceMap: Record<StremioLibrarySnapshot['source'], { label: string; cls: string }> = {
      cloud: { label: 'Synced (Stremio Cloud)', cls: 'ok' },
      'local-stremio': { label: 'Local Stremio Cache', cls: 'ok' },
      'web-session': { label: 'Web Session Cache', cls: 'warn' },
      none: { label: 'Not Synced', cls: 'warn' },
    };
    const badge = sourceMap[lib.source];
    const userLabel = lib.user?.email || lib.user?.fullname || 'Guest / Local Session';
    const syncedTime = lib.syncedAt ? new Date(lib.syncedAt).toLocaleTimeString() : 'Never';
    const q = this.librarySearch.trim().toLowerCase();

    const renderMediaRows = (items: StremioLibraryItem[], showProgress: boolean): string => {
      const filtered = q
        ? items.filter(
            (i) =>
              i.name.toLowerCase().includes(q) ||
              i.id.toLowerCase().includes(q) ||
              i.type.toLowerCase().includes(q),
          )
        : items;

      if (filtered.length === 0) {
        return `<div class="empty">${q ? 'No matches for your search.' : 'No items in this list yet.'}</div>`;
      }

      return filtered
        .slice(0, 60)
        .map((item) => {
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
          const skipBadgesHtml =
            item.skipSegments && item.skipSegments.length > 0
              ? `<div style="display:flex; gap:4px; flex-wrap:wrap; margin-top:4px;">${item.skipSegments
                  .map(
                    (s) =>
                      `<span class="pill muted" style="font-size:10px; padding:1px 6px;">${escapeHtml(SEGMENT_LABELS[s.type])} ${formatTimestamp(s.startSec)}–${formatTimestamp(s.endSec)}</span>`,
                  )
                  .join('')}</div>`
              : '';
          const posterHtml = item.poster
            ? `<img class="lib-poster" src="${escapeHtml(item.poster)}" alt="" loading="lazy" />`
            : `<div class="lib-poster"></div>`;
          const barHtml =
            item.state.progressPercent > 0
              ? `<div class="progress-track" style="margin-top:5px; height:3px;"><div class="progress-fill" style="width:${item.state.progressPercent}%"></div></div>`
              : '';

          return `
            <div class="lib-item" data-open-type="${escapeHtml(item.type)}" data-open-id="${escapeHtml(item.id)}">
              ${posterHtml}
              <div class="lib-info">
                <div class="lib-name">${escapeHtml(item.name)}</div>
                <div class="lib-sub">${escapeHtml(subLine)}</div>
                ${barHtml}
                ${skipBadgesHtml}
              </div>
            </div>
          `;
        })
        .join('');
    };

    let contentHtml = '';
    if (this.librarySubTab === 'watching') {
      contentHtml = renderMediaRows(lib.watching, true);
    } else if (this.librarySubTab === 'watchlist') {
      contentHtml = renderMediaRows(lib.watchlist, false);
    } else if (this.librarySubTab === 'watched') {
      contentHtml = renderMediaRows(lib.watched, false);
    } else {
      const addons = q
        ? lib.addons.filter(
            (a) =>
              a.name.toLowerCase().includes(q) ||
              a.id.toLowerCase().includes(q) ||
              a.types.some((t) => t.toLowerCase().includes(q)),
          )
        : lib.addons;
      contentHtml =
        addons.length === 0
          ? `<div class="empty">No addons synced yet.</div>`
          : addons
              .map(
                (a) => `
                  <div class="ext-card">
                    <div class="row">
                      <div style="font-size:13px; font-weight:700;">${escapeHtml(a.name)}</div>
                      <span class="pill muted">v${escapeHtml(a.version)}</span>
                    </div>
                    ${a.description ? `<div class="ext-desc">${escapeHtml(a.description.slice(0, 140))}</div>` : ''}
                    <div class="ext-meta">${escapeHtml(a.types.join(' · ') || a.id)}</div>
                  </div>
                `,
              )
              .join('');
    }

    this.bodyEl.innerHTML = `
      <div class="card">
        <div class="card-title">
          <span>Stremio Account Sync</span>
          <span class="pill ${badge.cls}">${escapeHtml(badge.label)}</span>
        </div>
        <div style="font-size:12px; color:rgba(255,255,255,0.78); margin-bottom:4px;">${escapeHtml(userLabel)}</div>
        <div style="font-size:11px; color:rgba(255,255,255,0.48); margin-bottom:10px;">
          Last synced: ${escapeHtml(syncedTime)} · ${lib.totalItems} items · ${lib.addons.length} addons
          ${lib.hydratedFromLocal ? ' · Auto-imported from local Stremio' : ''}
        </div>
        ${lib.error ? `<div class="notice" style="margin-bottom:10px;">${escapeHtml(lib.error)}</div>` : ''}
        <div class="row">
          <button class="btn primary" data-action="sync-library" ${this.librarySyncing ? 'disabled' : ''}>
            ${this.librarySyncing ? 'Syncing...' : 'Sync Now'}
          </button>
          <button class="btn" data-action="reimport-local" title="Re-import profile, addons, settings, and library from official local Stremio Desktop">
            Import Local Stremio
          </button>
        </div>
      </div>

      <div class="subtabs">
        <button class="subtab-btn ${this.librarySubTab === 'watching' ? 'active' : ''}" data-subtab="watching" type="button">
          Watching (${lib.watching.length})
        </button>
        <button class="subtab-btn ${this.librarySubTab === 'watchlist' ? 'active' : ''}" data-subtab="watchlist" type="button">
          Watchlist (${lib.watchlist.length})
        </button>
        <button class="subtab-btn ${this.librarySubTab === 'watched' ? 'active' : ''}" data-subtab="watched" type="button">
          Watched (${lib.watched.length})
        </button>
        <button class="subtab-btn ${this.librarySubTab === 'addons' ? 'active' : ''}" data-subtab="addons" type="button">
          Addons (${lib.addons.length})
        </button>
      </div>

      <input class="search-input" type="search" placeholder="Filter ${this.librarySubTab}..." value="${escapeHtml(this.librarySearch)}" data-lib-search />

      <div style="display:flex; flex-direction:column; gap:7px;" data-lib-list>
        ${contentHtml}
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

    const listEl = this.bodyEl.querySelector<HTMLElement>('[data-lib-list]');
    listEl?.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-open-id]');
      if (!row) return;
      const type = row.dataset.openType || 'movie';
      const id = row.dataset.openId;
      if (!id) return;
      window.location.hash = `#/detail/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
      this.close();
    });

    const searchInput = this.bodyEl.querySelector<HTMLInputElement>('[data-lib-search]');
    searchInput?.addEventListener('input', () => {
      this.librarySearch = searchInput.value;
      if (!listEl) return;
      const nextQ = this.librarySearch.trim().toLowerCase();
      const filterItems = (items: StremioLibraryItem[]) =>
        nextQ
          ? items.filter(
              (i) =>
                i.name.toLowerCase().includes(nextQ) ||
                i.id.toLowerCase().includes(nextQ) ||
                i.type.toLowerCase().includes(nextQ),
            )
          : items;

      if (this.librarySubTab === 'addons') {
        const addons = nextQ
          ? lib.addons.filter(
              (a) =>
                a.name.toLowerCase().includes(nextQ) ||
                a.id.toLowerCase().includes(nextQ) ||
                a.types.some((t) => t.toLowerCase().includes(nextQ)),
            )
          : lib.addons;
        listEl.innerHTML =
          addons.length === 0
            ? `<div class="empty">No addons match your search.</div>`
            : addons
                .map(
                  (a) => `
                  <div class="ext-card">
                    <div class="row">
                      <div style="font-size:13px; font-weight:700;">${escapeHtml(a.name)}</div>
                      <span class="pill muted">v${escapeHtml(a.version)}</span>
                    </div>
                    ${a.description ? `<div class="ext-desc">${escapeHtml(a.description.slice(0, 140))}</div>` : ''}
                    <div class="ext-meta">${escapeHtml(a.types.join(' · ') || a.id)}</div>
                  </div>
                `,
                )
                .join('');
      } else {
        const list =
          this.librarySubTab === 'watching'
            ? lib.watching
            : this.librarySubTab === 'watchlist'
              ? lib.watchlist
              : lib.watched;
        const filtered = filterItems(list);
        if (filtered.length === 0) {
          listEl.innerHTML = `<div class="empty">${nextQ ? 'No matches for your search.' : 'No items in this list yet.'}</div>`;
        } else {
          // Reuse renderMediaRows logic by temporarily swapping q via re-filtering
          listEl.innerHTML = filtered
            .slice(0, 60)
            .map((item) => {
              const ep =
                item.state.season !== undefined && item.state.episode !== undefined
                  ? `S${String(item.state.season).padStart(2, '0')}E${String(item.state.episode).padStart(2, '0')}`
                  : '';
              const showProgress = this.librarySubTab === 'watching';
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
              const posterHtml = item.poster
                ? `<img class="lib-poster" src="${escapeHtml(item.poster)}" alt="" loading="lazy" />`
                : `<div class="lib-poster"></div>`;
              const barHtml =
                item.state.progressPercent > 0
                  ? `<div class="progress-track" style="margin-top:5px; height:3px;"><div class="progress-fill" style="width:${item.state.progressPercent}%"></div></div>`
                  : '';
              return `
                <div class="lib-item" data-open-type="${escapeHtml(item.type)}" data-open-id="${escapeHtml(item.id)}">
                  ${posterHtml}
                  <div class="lib-info">
                    <div class="lib-name">${escapeHtml(item.name)}</div>
                    <div class="lib-sub">${escapeHtml(subLine)}</div>
                    ${barHtml}
                  </div>
                </div>
              `;
            })
            .join('');
        }
      }
    });
  }

  private renderNowPlayingTab(): void {
    const snap = this.tracker.getSnapshot();
    const srv = this.serverStatus;
    const srvClass = srv?.online ? 'ok' : 'warn';
    const srvDetails = [
      srv?.managedByApp ? 'Auto-Started' : null,
      srv?.keyframeSeekFixActive ? 'Best Quality & Speed Boost' : null,
      srv?.transcodeProfile ? `GPU: ${srv.transcodeProfile}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const srvLabel = srv
      ? srv.online
        ? `Connected (127.0.0.1:11470${srvDetails ? ` · ${srvDetails}` : ''})`
        : `Offline${srv.error ? ` (${srv.error})` : ''}`
      : 'Checking...';

    const pct = snap.duration > 0 ? Math.min(100, (snap.currentTime / snap.duration) * 100) : 0;

    let mediaHtml = `<div class="empty">Not currently in the Stremio player. Start watching a movie or series to see live &lt;1s tracking and intro timestamps.</div>`;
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
          ${epTag ? `${escapeHtml(epTag)}${m.episodeTitle ? ` · ${escapeHtml(m.episodeTitle)}` : ''} · ` : ''}
          ID: <code>${escapeHtml(idText)}</code>
        </div>
        <div class="row">
          <span class="time-readout" data-live-time>${formatTimestamp(snap.currentTime)} / ${formatTimestamp(snap.duration)}</span>
          <span class="pill ${snap.paused ? 'muted' : 'ok'}" data-live-state>${snap.paused ? 'Paused' : 'Playing'}</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" data-live-bar style="width: ${pct.toFixed(2)}%"></div>
        </div>
      `;
    }

    const sources = this.tracker.getLastSourcesQueried();
    let segmentsHtml = `<div class="empty">No skip segments loaded for this video${sources.length ? ` (queried: ${escapeHtml(sources.join(', '))})` : ''}.</div>`;
    if (snap.segments.length > 0) {
      segmentsHtml = snap.segments
        .map((seg) => {
          const isActive =
            snap.activeSegment?.type === seg.type && snap.activeSegment?.startSec === seg.startSec;
          const conf = seg.confidence !== undefined ? ` · ${Math.round(seg.confidence * 100)}%` : '';
          return `
            <div class="seg-item ${isActive ? 'active' : ''}">
              <div>
                <div class="seg-name">${escapeHtml(SEGMENT_LABELS[seg.type])}</div>
                <div class="seg-time">${formatTimestamp(seg.startSec)} → ${formatTimestamp(seg.endSec)} · ${escapeHtml(seg.source)}${conf}</div>
              </div>
              <div style="display:flex; gap:6px;">
                <button class="btn" data-jump-sec="${seg.startSec}" title="Jump to start">Start</button>
                <button class="btn primary" data-jump-sec="${seg.endSec}" title="Skip to end">End</button>
              </div>
            </div>
          `;
        })
        .join('');
    }

    const u = this.updateStatus;
    let updatePillClass = 'muted';
    let updatePillText = `v${u.currentVersion}`;
    let updateActionText = 'Check Updates';
    let updateActionId = 'check-updates';
    let updateActionDisabled = false;

    if (u.phase === 'checking') {
      updatePillText = 'Checking GitHub...';
      updateActionDisabled = true;
    } else if (u.phase === 'available') {
      updatePillClass = 'ok';
      updatePillText = `v${u.availableVersion} available`;
      updateActionText = 'Update & Relaunch';
      updateActionId = 'install-update';
    } else if (u.phase === 'downloading') {
      updatePillClass = 'ok';
      updatePillText = `Downloading ${u.downloadPercent ?? 0}%`;
      updateActionDisabled = true;
    } else if (u.phase === 'downloaded') {
      updatePillClass = 'ok';
      updatePillText = `v${u.availableVersion} ready`;
      updateActionText = 'Relaunch Now';
      updateActionId = 'relaunch-update';
    } else if (u.phase === 'up-to-date') {
      updatePillClass = 'ok';
      updatePillText = `v${u.currentVersion} · Up to date`;
    } else if (u.phase === 'unsupported') {
      updatePillClass = 'muted';
      updatePillText = `v${u.currentVersion} · Dev mode`;
    } else if (u.phase === 'error') {
      updatePillClass = 'warn';
      updatePillText = u.error ? u.error.slice(0, 48) : 'Check failed';
    }

    const mpv = this.mpvStatus;
    const mpvClass = mpv?.initialized ? 'ok' : mpv?.available ? 'muted' : 'warn';
    const modeLabel =
      mpv?.streamMode === 'direct-proxy'
        ? ' · Direct Fast-Proxy'
        : mpv?.streamMode === 'direct'
          ? ' · Direct'
          : mpv?.streamMode === 'local-torrent'
            ? ' · Local Torrent'
            : mpv?.streamMode === 'hlsv2'
              ? ' · HLSv2'
              : '';
    const loadTiming =
      typeof mpv?.lastLoadMs === 'number' && mpv.lastLoadMs > 0
        ? ` · Start: ${(mpv.lastLoadMs / 1000).toFixed(1)}s`
        : '';
    const mpvLabel = mpv
      ? mpv.initialized
        ? `Native libmpv (${mpv.mpvVersion ? mpv.mpvVersion.replace(/^mpv\s+/i, '').split('-')[0] : 'active'}${mpv.hwdec ? ` · ${mpv.hwdec}` : ''}${modeLabel}${loadTiming})`
        : mpv.available
          ? 'Web HTML5 Player (libmpv available)'
          : 'Web HTML5 Player (libmpv-2.dll not found)'
      : 'Detecting player engine...';

    this.bodyEl.innerHTML = `
      <div class="card">
        <div class="card-title">
          <span>Local Streaming Server</span>
          <button class="btn" data-action="probe-server">Recheck</button>
        </div>
        <div style="display:flex; flex-direction:column; gap:6px; align-items:flex-start;">
          <span class="pill ${srvClass}">${escapeHtml(srvLabel)}</span>
          <span class="pill ${mpvClass}">${escapeHtml(mpvLabel)}</span>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>App Updates (GitHub)</span>
          <button class="btn ${updateActionId !== 'check-updates' ? 'primary' : ''}" data-action="${updateActionId}" ${updateActionDisabled ? 'disabled' : ''}>
            ${escapeHtml(updateActionText)}
          </button>
        </div>
        <span class="pill ${updatePillClass}">${escapeHtml(updatePillText)}</span>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Live Playback (&lt;250ms)</span>
        </div>
        ${mediaHtml}
      </div>

      <div class="card">
        <div class="card-title">
          <span>Auto-Sync Subtitles</span>
          <button class="btn primary" data-action="auto-sync-subs" ${this.subSyncRunning ? 'disabled' : ''}>
            ${this.subSyncRunning ? 'Syncing...' : 'Auto-Sync'}
          </button>
        </div>
        <div style="font-size:11.5px; color:rgba(255,255,255,0.68); margin-bottom:8px;">
          ${
            this.lastSubSyncResult
              ? escapeHtml(this.lastSubSyncResult.message)
              : 'Aligns external subtitles (SubSource / SubDL / OpenSubtitles) using embedded tracks or audio speech.'
          }
        </div>
        <div class="row" style="flex-wrap:wrap; gap:5px;">
          <button class="btn" data-sub-nudge="-0.5">-0.5s</button>
          <button class="btn" data-sub-nudge="-0.1">-0.1s</button>
          <button class="btn" data-sub-reset>Reset (${(this.subtitleFixer?.getExternalSubtitleDelaySec() ?? 0).toFixed(2)}s)</button>
          <button class="btn" data-sub-nudge="0.1">+0.1s</button>
          <button class="btn" data-sub-nudge="0.5">+0.5s</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Skip Segments</span>
          <button class="btn" data-action="refetch-segments">Refetch</button>
        </div>
        ${segmentsHtml}
      </div>
    `;

    this.bodyEl.querySelector('[data-action="auto-sync-subs"]')?.addEventListener('click', () => {
      void this.runAutoSyncSubtitles();
    });
    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-sub-nudge]'))) {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.subNudge || 0);
        const cur = this.subtitleFixer?.getExternalSubtitleDelaySec() ?? 0;
        const next = Math.round((cur + delta) * 100) / 100;
        const appliedViaStremio = this.subtitleFixer?.setExternalSubtitleDelaySec(next);
        if (!appliedViaStremio) {
          void this.bridge.mpvSetSubDelay(next);
        }
        this.renderTab();
      });
    }
    this.bodyEl.querySelector('[data-sub-reset]')?.addEventListener('click', () => {
      const appliedViaStremio = this.subtitleFixer?.setExternalSubtitleDelaySec(0);
      if (!appliedViaStremio) {
        void this.bridge.mpvSetSubDelay(0);
      }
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
    stateEl.className = `pill ${snap.paused ? 'muted' : 'ok'}`;
    const pct = snap.duration > 0 ? Math.min(100, (snap.currentTime / snap.duration) * 100) : 0;
    barEl.style.width = `${pct.toFixed(2)}%`;
  }

  private updateWatchPartyLiveInPlace(): boolean {
    const wp = this.watchPartyState;
    const isActive = wp.status === 'connected' || wp.status === 'connecting';
    const activeContainer = this.bodyEl.querySelector<HTMLElement>('[data-wp-active-view]');
    if (!isActive || !activeContainer) return false;
    if (activeContainer.dataset.wpRoom !== (wp.roomCode || '')) return false;

    const statusPill = activeContainer.querySelector<HTMLElement>('[data-wp-status-pill]');
    if (statusPill) {
      statusPill.className = `pill ${wp.status === 'connected' ? 'ok' : 'warn'}`;
      statusPill.textContent =
        wp.status === 'connected'
          ? `Live${wp.latencyMs ? ` · ${wp.latencyMs}ms` : ''}`
          : 'Connecting...';
    }

    const membersCount = activeContainer.querySelector<HTMLElement>('[data-wp-members-count]');
    if (membersCount) membersCount.textContent = `Members (${wp.members.length})`;

    const membersList = activeContainer.querySelector<HTMLElement>('[data-wp-members-list]');
    if (membersList) {
      membersList.innerHTML = wp.members
        .map(
          (m) => `
          <div class="row" style="padding:5px 0; border-bottom:1px solid rgba(255,255,255,0.06);">
            <span style="font-size:12.5px; font-weight:600;">${escapeHtml(m.nickname)}${m.clientId === wp.clientId ? ' (You)' : ''}</span>
            <span class="pill ${m.isHost ? 'ok' : 'muted'}">${m.isHost ? 'Host' : 'Guest'}</span>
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
                  ? `<div style="font-size:11px; color:#fde68a; font-style:italic; padding:2px 0;">${escapeHtml(m.text)}</div>`
                  : `<div style="font-size:12px; color:#e5e7eb; padding:3px 0;"><b style="color:#c4b5fd;">${escapeHtml(m.nickname)}:</b> ${escapeHtml(m.text)}</div>`,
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
          : 'Shared Control: anyone can pause/seek'
        : wp.hostOnlyControl
          ? 'Host-Only Control active (synced to Host).'
          : 'Shared Control active (anyone can pause/seek).';
    }

    return true;
  }

  private renderWatchPartyTab(): void {
    const wp = this.watchPartyState;
    const isActive = wp.status === 'connected' || wp.status === 'connecting';

    if (!isActive) {
      this.bodyEl.innerHTML = `
        <div class="card">
          <div class="card-title">
            <span>Start a Watch Party</span>
            <span class="pill ok">E2EE · Zero Setup</span>
          </div>
          <div style="font-size:12px; color:rgba(255,255,255,0.68); margin-bottom:10px; line-height:1.45;">
            Generates a short 6-character code &amp; 1-click invite link. Syncs play, pause, seek, and episode without sharing your Debrid/TorBox keys.
          </div>
          <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:10px;">
            <input class="search-input" type="text" placeholder="Your nickname" value="${escapeHtml(this.settings.watchParty.nickname)}" data-wp-nick />
            <div class="setting-row" style="padding:4px 0;">
              <div>
                <div class="setting-label">Host-Only Control</div>
                <div class="setting-hint">Only you can pause/seek (you can toggle Shared Control live)</div>
              </div>
              <label class="switch">
                <input type="checkbox" data-wp-host-only ${this.settings.watchParty.hostOnlyControl ? 'checked' : ''} />
                <span class="slider"></span>
              </label>
            </div>
          </div>
          ${wp.error ? `<div class="notice" style="margin-bottom:10px;">${escapeHtml(wp.error)}</div>` : ''}
          <button class="btn primary" style="width:100%;" data-wp-create ${this.partyBusy ? 'disabled' : ''}>${this.partyBusy ? 'Connecting...' : 'Start Watch Party'}</button>
        </div>

        <div class="card">
          <div class="card-title"><span>Join a Friend's Party</span></div>
          <div style="display:flex; gap:8px;">
            <input class="search-input" type="text" placeholder="Enter code (e.g. K7M-4NP) or link" value="${escapeHtml(this.partyJoinDraftCode)}" data-wp-join-code />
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
        <div class="row" style="padding:5px 0; border-bottom:1px solid rgba(255,255,255,0.06);">
          <span style="font-size:12.5px; font-weight:600;">${escapeHtml(m.nickname)}${m.clientId === wp.clientId ? ' (You)' : ''}</span>
          <span class="pill ${m.isHost ? 'ok' : 'muted'}">${m.isHost ? 'Host' : 'Guest'}</span>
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
                ? `<div style="font-size:11px; color:#fde68a; font-style:italic; padding:2px 0;">${escapeHtml(m.text)}</div>`
                : `<div style="font-size:12px; color:#e5e7eb; padding:3px 0;"><b style="color:#c4b5fd;">${escapeHtml(m.nickname)}:</b> ${escapeHtml(m.text)}</div>`,
            )
            .join('');

    this.bodyEl.innerHTML = `
      <div data-wp-active-view data-wp-room="${escapeHtml(wp.roomCode || '')}" style="display:flex; flex-direction:column; gap:12px;">
        <div class="card">
          <div class="card-title">
            <span>Active Watch Party</span>
            <span class="pill ${wp.status === 'connected' ? 'ok' : 'warn'}" data-wp-status-pill>${wp.status === 'connected' ? `Live${wp.latencyMs ? ` · ${wp.latencyMs}ms` : ''}` : 'Connecting...'}</span>
          </div>
          <div style="font-size:24px; font-weight:800; letter-spacing:0.14em; text-align:center; color:#fde68a; padding:8px 0; user-select:text;">
            ${escapeHtml(wp.roomCode || '')}
          </div>
          <div style="text-align:center; font-size:11px; color:#86efac; margin-bottom:6px; min-height:14px;" data-wp-copy-feedback>${escapeHtml(this.partyCopyFeedback)}</div>
          <div class="row" style="margin-bottom:10px;">
            <button class="btn primary" style="flex:1;" data-wp-copy-code>Copy Code</button>
            <button class="btn" style="flex:1;" data-wp-copy-link>Copy Invite Link</button>
          </div>
          ${
            wp.isHost
              ? `<div class="setting-row" style="padding:6px 0;">
                  <div>
                    <div class="setting-label">Host-Only Control</div>
                    <div class="setting-hint" data-wp-policy-hint>${wp.hostOnlyControl ? 'Only Host controls playback' : 'Shared Control: anyone can pause/seek'}</div>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-wp-toggle-host-only ${wp.hostOnlyControl ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>`
              : `<div class="notice" style="margin-bottom:8px;" data-wp-policy-hint>${wp.hostOnlyControl ? 'Host-Only Control active (synced to Host).' : 'Shared Control active (anyone can pause/seek).'}</div>`
          }
          ${
            wp.remotePlayback
              ? `<button class="btn" style="width:100%; margin-bottom:8px;" data-wp-open-remote>
                  Open Host's Episode (${escapeHtml(wp.remotePlayback.title || wp.remotePlayback.imdbId)})
                </button>`
              : ''
          }
          <button class="btn" style="width:100%; border-color:rgba(248,113,113,0.4); color:#fca5a5;" data-wp-leave>Leave Party</button>
        </div>

        <div class="card">
          <div class="card-title"><span data-wp-members-count>Members (${wp.members.length})</span></div>
          <div data-wp-members-list>${membersHtml}</div>
        </div>

        <div class="card">
          <div class="card-title"><span>Party Chat (Encrypted)</span></div>
          <div style="max-height:180px; overflow-y:auto; margin-bottom:8px;" data-wp-chat-scroll>
            ${chatHtml}
          </div>
          <form style="display:flex; gap:6px;" data-wp-chat-form>
            <input class="search-input" type="text" placeholder="Say something..." maxlength="240" data-wp-chat-input />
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
        setCopyFeedback('Copied 1-click invite link');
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
      const hash =
        rp.type === 'series' && rp.videoId && rp.videoId.includes(':')
          ? `#/detail/series/${encodeURIComponent(rp.imdbId)}/${encodeURIComponent(rp.videoId)}`
          : `#/detail/${encodeURIComponent(rp.type)}/${encodeURIComponent(rp.imdbId)}`;
      window.location.hash = hash;
      this.close();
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
        ? `<div class="empty">No offline downloads yet. Click <b>↓ Offline</b> on any Recommended Stream to download it for offline playback.</div>`
        : dl.items
            .map((item) => {
              const pct =
                item.totalBytes > 0
                  ? Math.min(100, Math.round((item.bytesDownloaded / item.totalBytes) * 100))
                  : item.status === 'completed'
                    ? 100
                    : 0;
              const speedStr =
                item.status === 'downloading' && item.speedBytesPerSec > 0
                  ? ` · ${this.formatBytes(item.speedBytesPerSec)}/s`
                  : '';
              const etaStr =
                item.status === 'downloading' && item.etaSeconds
                  ? ` · ${Math.floor(item.etaSeconds / 60)}m ${item.etaSeconds % 60}s left`
                  : '';
              const statusPillClass =
                item.status === 'completed'
                  ? 'ok'
                  : item.status === 'downloading'
                    ? 'warn'
                    : item.status === 'error'
                      ? 'err'
                      : 'muted';
              const isPlayingOffline = this.activeOfflineFilePath === item.filePath;
              return `
                <div class="ext-card" style="margin-top:8px;">
                  <div class="row">
                    <div style="font-size:13px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px;" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
                    <span class="pill ${statusPillClass}">${escapeHtml(item.status)}</span>
                  </div>
                  <div class="ext-meta" style="margin-top:4px;">
                    ${this.formatBytes(item.bytesDownloaded)}${item.totalBytes > 0 ? ` / ${this.formatBytes(item.totalBytes)} (${pct}%)` : ''}${speedStr}${etaStr}
                    ${item.subtitlePaths.length > 0 ? ` · ${item.subtitlePaths.length} sub saved` : ''}
                  </div>
                  ${item.error ? `<div style="font-size:11px;color:#fca5a5;margin-top:3px;">${escapeHtml(item.error)}</div>` : ''}
                  ${
                    item.status === 'downloading' || item.status === 'paused'
                      ? `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>`
                      : ''
                  }
                  <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;">
                    ${
                      item.status === 'completed'
                        ? isPlayingOffline
                          ? `<button class="btn" data-dl-stop-offline="1">■ Stop Offline</button>`
                          : `<button class="btn primary" data-dl-play="${escapeHtml(item.id)}">▶ Play Offline</button>`
                        : ''
                    }
                    ${
                      item.status === 'downloading' || item.status === 'queued'
                        ? `<button class="btn" data-dl-pause="${escapeHtml(item.id)}">Pause</button>`
                        : ''
                    }
                    ${
                      item.status === 'paused' || item.status === 'error'
                        ? `<button class="btn primary" data-dl-resume="${escapeHtml(item.id)}">Resume</button>`
                        : ''
                    }
                    ${
                      item.status === 'downloading' || item.status === 'queued' || item.status === 'paused'
                        ? `<button class="btn" data-dl-cancel="${escapeHtml(item.id)}">Cancel</button>`
                        : `<button class="btn" data-dl-delete="${escapeHtml(item.id)}">Delete</button>`
                    }
                  </div>
                </div>
              `;
            })
            .join('');

    this.bodyEl.innerHTML = `
      <div class="card">
        <div class="card-title">
          <span>Offline Downloads (${dl.items.length}${activeCount > 0 ? ` · ${activeCount} active` : ''})</span>
          <div style="display:flex;gap:6px;">
            <button class="btn" data-dl-choose-dir>Folder</button>
            <button class="btn" data-dl-open-folder>Open</button>
          </div>
        </div>
        <div class="setting-hint" style="margin-bottom:8px;word-break:break-all;">${escapeHtml(dl.directory || 'Default Videos folder')}</div>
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
      void this.bridge.mpvStopLocalFile();
      this.renderTab();
    });

    for (const btn of Array.from(this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-dl-play]'))) {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.dlPlay;
        const item = this.downloadsState.items.find((i) => i.id === id);
        if (!item) return;
        const res = await this.bridge.mpvPlayLocalFile(item.filePath, item.subtitlePaths);
        if (res.ok) {
          this.activeOfflineFilePath = item.filePath;
          this.close();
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
      <div class="card">
        <div class="setting-row">
          <div>
            <div class="setting-label">Enable Skip Overlay</div>
            <div class="setting-hint">Uses IntroDB + AniSkip (fetched in Main Process)</div>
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
          <button class="btn primary" data-action="bind-hotkey">
            ${this.capturingHotkey ? 'Press a key...' : escapeHtml(s.hotkey)}
          </button>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Auto-Skip Countdown: ${s.autoSkipDelaySec}s</div>
            <div class="setting-hint">Delay before auto-skipping (0s = immediate)</div>
          </div>
          <input type="range" min="0" max="10" step="1" value="${s.autoSkipDelaySec}" data-auto-delay style="width:110px; accent-color:#7c5bf5;" />
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Show Undo Toast</div>
            <div class="setting-hint">Lets you jump back if a torrent release is offset</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-undo-toast ${s.showUndoToast ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>Player Engine &amp; Next Episode</span></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Native libmpv Player</div>
            <div class="setting-hint">Streams raw MKVs directly via Stremio's libmpv-2.dll (native HEVC 10-bit, Dolby/DTS, ASS, MKV chapters, instant seek)</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-use-libmpv ${this.settings.player.useLibmpv ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
        ${
          this.mpvStatus && this.mpvStatus.available && this.mpvStatus.enabled !== this.settings.player.useLibmpv
            ? `<div class="setting-row">
                <div class="setting-hint" style="color:#fde68a;">Restart required to switch player engine</div>
                <button class="btn primary" data-action="relaunch-app">Relaunch Now</button>
              </div>`
            : ''
        }

        <div class="setting-row">
          <div>
            <div class="setting-label">Preload Next Episode</div>
            <div class="setting-hint">Warms up the next episode's stream into your 5 GB cache during the outro / final 90s</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-preload-next ${this.settings.player.preloadNextEpisode ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Auto-Play Next Episode</div>
            <div class="setting-hint">10-second countdown on the Up Next card during the outro</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-autoplay-next ${this.settings.player.autoPlayNextEpisode ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>Recommended Stream Picker</span></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Show Recommended Stream Card</div>
            <div class="setting-hint">Ranks streams by embedded subtitles, cached debrid, seeders, and quality</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-picker-enabled ${this.settings.streamPicker.enabled ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Preferred Embedded Subtitle</div>
            <div class="setting-hint">Prioritizes streams with embedded subtitles in this language first</div>
          </div>
          <select data-picker-lang style="background:#1c1a2e; color:#f4f4f8; border:1px solid rgba(255,255,255,0.16); border-radius:7px; padding:5px 8px; font-size:12px;">
            ${SUPPORTED_SUB_LANGUAGES.map(
              (l) =>
                `<option value="${escapeHtml(l.code)}" ${this.settings.streamPicker.preferredSubLang === l.code ? 'selected' : ''}>${escapeHtml(l.label)}</option>`,
            ).join('')}
          </select>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Prefer Cached Debrid Streams</div>
            <div class="setting-hint">Boosts instant [RD+]/[AD+]/[TB+]/⚡ streams for near-instant startup</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-picker-debrid ${this.settings.streamPicker.preferCachedDebrid ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Fast Stream Lookups: <span data-probe-lookups-label>${this.settings.streamPicker.maxProbeLookups}</span></div>
            <div class="setting-hint">Pure-Node EBML header probes per title (5–20, no ffprobe spawn)</div>
          </div>
          <input type="range" min="5" max="20" step="1" value="${this.settings.streamPicker.maxProbeLookups}" data-probe-lookups-slider style="width:110px; accent-color:#7c5bf5;" />
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>Anime Upscaling (Anime4K GPU)</span></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Upscaling Shader Preset</div>
            <div class="setting-hint">Real-time GLSL shaders on libmpv gpu-next (Hotkey: Ctrl+Shift+U)</div>
          </div>
          <select data-anime-upscale-preset style="background:#1c1a2e; color:#f4f4f8; border:1px solid rgba(255,255,255,0.16); border-radius:7px; padding:5px 8px; font-size:12px;">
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
            <div class="setting-hint">Automatically activates Anime4K on anime and turns it off for live-action</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-anime-upscale-auto ${this.settings.player.animeUpscaleAutoForAnime ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>Subtitles &amp; Smart Assist</span></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Subtitle Style Preset</div>
            <div class="setting-hint">Bundled Cairo &amp; Tajawal Arabic fonts (also inside Stremio's Subtitles menu)</div>
          </div>
          <select data-sub-style-preset style="background:#1c1a2e; color:#f4f4f8; border:1px solid rgba(255,255,255,0.16); border-radius:7px; padding:5px 8px; font-size:12px;">
            ${SUBTITLE_PRESET_LIST.map(
              (p) =>
                `<option value="${escapeHtml(p.id)}" ${this.settings.subtitles.stylePreset === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`,
            ).join('')}
          </select>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Auto-Verify Top 10 External Subtitles</div>
            <div class="setting-hint">Batch-checks, deduplicates, fixes CP1256 &amp; FPS drift, and picks the best synced Arabic track automatically</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-sub-auto-verify ${this.settings.subtitles.autoVerifyExternalBatch ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Smart Auto-Pick Best Subtitle</div>
            <div class="setting-hint">Auto-selects the best preferred-language track on play; press V to cycle next</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-sub-smart-pick ${this.settings.subtitles.smartAutoPick ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Fix Overlapping &amp; Positioned Subtitles</div>
            <div class="setting-hint">Prevents overlapping cues, preserves top/custom positions, fixes Arabic/RTL punctuation, and enables Windows Arabic fonts for ASS</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-sub-fix ${this.settings.subtitles.fixOverlapsAndPosition ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">ASS Subtitle Size: <span data-ass-size-label>${this.settings.subtitles.assFontSizePercent}%</span></div>
            <div class="setting-hint">Live-scales ASS/SSA text (also works via Stremio's Size − / + menu)</div>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <input type="range" min="50" max="250" step="5" value="${this.settings.subtitles.assFontSizePercent}" data-ass-size-slider style="width:96px; accent-color:#7c5bf5;" />
            <button class="btn" data-action="reset-ass-size" title="Reset to 100%">100%</button>
          </div>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">Auto-Sync External Subtitles on Load</div>
            <div class="setting-hint">Automatically aligns newly loaded external subtitles using embedded tracks or audio speech</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-sub-autosync ${this.settings.subtitles.autoSyncExternalOnLoad ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>Home Screen &amp; Recommendations</span></div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Watchlist Bar Under "Continue Watching"</div>
            <div class="setting-hint">Shows your Stremio Watchlist directly below Continue Watching on the Home screen</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-home-watchlist ${this.settings.home.showWatchlistRow ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">"Recommended For You" Row on Home</div>
            <div class="setting-hint">Personalized suggestions from AniList &amp; Cinemeta based on your library</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-home-recs ${this.settings.home.showRecommendedRow ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-label">"More Like This" on Details Pages</div>
            <div class="setting-hint">Shows similar movies, series, and anime on every title page</div>
          </div>
          <label class="switch">
            <input type="checkbox" data-home-morelikethis ${this.settings.home.showMoreLikeThis ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="card">
        <div class="card-title"><span>Segment Rules</span></div>
        <table class="seg-table">
          <thead>
            <tr>
              <th>Segment</th>
              <th>Show Button</th>
              <th>Auto-Skip</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    `;

    this.bodyEl.querySelector<HTMLInputElement>('[data-skip-master]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({ skip: { ...this.settings.skip, enabled: checked } });
    });

    this.bodyEl.querySelector('[data-action="bind-hotkey"]')?.addEventListener('click', () => {
      this.capturingHotkey = true;
      this.renderTab();
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-auto-delay]')?.addEventListener('change', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      void this.saveSettingsPatch({ skip: { ...this.settings.skip, autoSkipDelaySec: val } });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-undo-toast]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({ skip: { ...this.settings.skip, showUndoToast: checked } });
    });

    this.bodyEl.querySelector<HTMLInputElement>('[data-use-libmpv]')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void this.saveSettingsPatch({
        player: { ...this.settings.player, useLibmpv: checked },
      });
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

    const probeSlider = this.bodyEl.querySelector<HTMLInputElement>('[data-probe-lookups-slider]');
    probeSlider?.addEventListener('input', () => {
      const lbl = this.bodyEl.querySelector<HTMLElement>('[data-probe-lookups-label]');
      if (lbl) lbl.textContent = probeSlider.value;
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
      ? `<div class="notice"><strong>Opt-in security:</strong> Local <code>.js</code> plugins start disabled by default. Use <strong>View Source</strong> to inspect code before enabling. Plugins can access <code>window.stremioEnhanced.playback</code>.</div>`
      : `<div class="notice"><strong>Live CSS themes:</strong> Drop any <code>.css</code> file into your Themes folder. Edits hot-reload automatically without restarting.</div>`;

    const listHtml =
      items.length === 0
        ? `<div class="empty">No local ${isPlugin ? '.js plugins' : '.css themes'} found yet.</div>`
        : items
            .map((item) => {
              let statusBadge = '';
              if (isPlugin) {
                const rt = this.pluginRuntime.getStatus(item.id);
                if (rt.error) {
                  statusBadge = `<span class="pill err" title="${escapeHtml(rt.error)}">Error</span>`;
                } else if (item.enabled && rt.active) {
                  statusBadge = `<span class="pill ok">Active</span>`;
                } else {
                  statusBadge = `<span class="pill muted">Disabled</span>`;
                }
              }

              return `
                <div class="ext-card">
                  <div class="row">
                    <div>
                      <div style="font-size:13px; font-weight:700;">${escapeHtml(item.name)}</div>
                      <div class="ext-meta">
                        <span>${escapeHtml(item.id)}</span>
                        <span>v${escapeHtml(item.version)}</span>
                        <span>by ${escapeHtml(item.author)}</span>
                        ${statusBadge}
                      </div>
                    </div>
                    <label class="switch">
                      <input type="checkbox" data-ext-toggle="${escapeHtml(item.id)}" ${item.enabled ? 'checked' : ''} />
                      <span class="slider"></span>
                    </label>
                  </div>
                  <div class="ext-desc">${escapeHtml(item.description)}</div>
                  <div class="row" style="justify-content:flex-end;">
                    <button class="btn" data-ext-source="${escapeHtml(item.id)}">View Source</button>
                  </div>
                </div>
              `;
            })
            .join('');

    this.bodyEl.innerHTML = `
      ${noticeHtml}
      <div class="row">
        <button class="btn primary" data-action="open-folder">Open ${isPlugin ? 'Plugins' : 'Themes'} Folder</button>
        <button class="btn" data-action="refresh-ext">Refresh</button>
      </div>
      ${dirLabel ? `<div style="font-size:11px; color:rgba(255,255,255,0.42); word-break:break-all;">${escapeHtml(dirLabel)}</div>` : ''}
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
          this.modalTitleEl.textContent = `${id} (${kind})`;
          this.modalCodeEl.textContent = source;
          this.modalEl.classList.add('open');
        } catch (err) {
          this.modalTitleEl.textContent = `Error reading ${id}`;
          this.modalCodeEl.textContent = err instanceof Error ? err.message : String(err);
          this.modalEl.classList.add('open');
        }
      });
    }
  }
}
