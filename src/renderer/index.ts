import {
  buildMediaEpisodeKey,
  shouldSkipAutoSyncForActiveTrack,
} from '../shared/subtitleDelayPolicy';
import { DebugCollector } from './debugCollector';
import { EnhancedPanel } from './enhancedPanel';
import { HomeBoardRows } from './homeBoardRows';
import { MoreLikeThisRow } from './moreLikeThisRow';
import { NextEpisodeCard } from './nextEpisodeCard';
import { OfflinePlayerOverlay } from './offlinePlayerOverlay';
import { PlaybackTracker } from './playbackTracker';
import { PlayerIntentPrewarmer } from './playerIntentPrewarmer';
import { PluginRuntime } from './pluginRuntime';
import { SkipOverlay } from './skipOverlay';
import { StreamPickerUI } from './streamPicker';
import { SubtitleAssist } from './subtitleAssist';
import { SubtitleFixer } from './subtitleFixer';
import { UpdateBanner } from './updateBanner';
import { WatchPartyUI } from './watchPartyUI';

declare global {
  interface Window {
    __seRuntimeBootstrapped?: boolean;
  }
}

async function bootstrap(): Promise<void> {
  if (window.__seRuntimeBootstrapped) return;
  const bridge = window.__stremioEnhancedIPC;
  if (!bridge) {
    console.warn('[StremioEnhanced] Preload bridge unavailable; skipping runtime mount.');
    return;
  }

  window.__seRuntimeBootstrapped = true;
  const bootT0 = performance.now();

  const debugCollector = new DebugCollector(bridge);
  debugCollector.install();

  let initialSettings;
  let initialLibrary;
  let assFallbackFont;
  let initialUpdateStatus;
  let initialWatchParty;
  try {
    [
      initialSettings,
      initialLibrary,
      assFallbackFont,
      initialUpdateStatus,
      initialWatchParty,
    ] = await Promise.all([
      bridge.getSettings(),
      bridge.getLibrarySnapshot(),
      bridge.getAssFallbackFont().catch(() => null),
      bridge.getUpdateStatus().catch(() => ({ phase: 'idle' as const, currentVersion: '1.0.0' })),
      bridge.getWatchPartyState().catch(() => ({
        status: 'idle' as const,
        isHost: false,
        hostOnlyControl: true,
        clientId: '',
        nickname: 'Viewer',
        members: [],
        remotePlayback: null,
        chat: [],
      })),
    ]);
  } catch (err) {
    window.__seRuntimeBootstrapped = false;
    console.error('[StremioEnhanced] Startup IPC bootstrap failed:', err);
    return;
  }

  let currentSettings = initialSettings;
  const subtitleFixer = new SubtitleFixer(initialSettings, assFallbackFont, bridge);
  subtitleFixer.install();

  const tracker = new PlaybackTracker(bridge, initialSettings);

  let panelRef: EnhancedPanel | null = null;
  const skipOverlay = new SkipOverlay(tracker, initialSettings, () => panelRef?.isPanelOpen() ?? false);
  const pluginRuntime = new PluginRuntime(bridge, tracker, skipOverlay, initialLibrary);
  const panel = new EnhancedPanel(
    bridge,
    tracker,
    pluginRuntime,
    initialSettings,
    initialLibrary,
    initialUpdateStatus,
    subtitleFixer,
    initialWatchParty,
  );
  const updateBanner = new UpdateBanner(bridge, tracker, initialUpdateStatus);
  const streamPicker = new StreamPickerUI(bridge, initialSettings);
  const nextEpisodeCard = new NextEpisodeCard(bridge, initialSettings);
  const homeBoardRows = new HomeBoardRows(bridge, initialSettings, initialLibrary);
  const playerIntentPrewarmer = new PlayerIntentPrewarmer(bridge);
  const moreLikeThisRow = new MoreLikeThisRow(bridge, initialSettings);
  const watchPartyUI = new WatchPartyUI(bridge, tracker, initialWatchParty, () => {
    panel.openWatchPartyTab();
  });
  panel.setOnJoinRemotePlayback(() => {
    void watchPartyUI.joinRemotePlayback();
  });
  const offlinePlayerOverlay = new OfflinePlayerOverlay(bridge, {
    isPanelOpen: () => panelRef?.isPanelOpen() ?? false,
    onOpenSettings: () => panel.open(),
    onStateChanged: (activeFilePath) => {
      panel.setActiveOfflineFilePath(activeFilePath);
    },
  });
  panel.setOfflinePlaybackHandlers({
    onPlay: (item) => offlinePlayerOverlay.playItem(item),
    onStop: () => offlinePlayerOverlay.stop(true),
  });
  const subtitleAssist = new SubtitleAssist(bridge, tracker, subtitleFixer, initialSettings);
  panelRef = panel;

  const triggerAutoSyncWithStatus = async (): Promise<{ ok: boolean; label: string }> => {
    const res = await panel.runAutoSyncSubtitles();
    if (res.ok) {
      const sign = res.offsetSec >= 0 ? '+' : '';
      return {
        ok: true,
        label:
          Math.abs(res.offsetSec) < 0.05
            ? 'Already in sync ✓'
            : `Synced ${sign}${res.offsetSec.toFixed(2)}s ✓`,
      };
    }
    return { ok: false, label: res.message || 'Auto-sync failed' };
  };

  subtitleAssist.setOnRunAutoSync(async () => {
    const res = await triggerAutoSyncWithStatus();
    watchPartyUI.showToast(res.label);
  });

  subtitleFixer.setSubtitleMenuCallbacks({
    onRequestAutoSync: triggerAutoSyncWithStatus,
    onRequestCycleNextSub: () => subtitleAssist.cycleNextSubtitle(),
    onToggleTop5Picker: () => subtitleAssist.toggleVerifiedPicker(),
    onToggleTapToSync: () => subtitleAssist.triggerTapToSync(),
    onSubtitleMenuRendered: (menuRoot) => subtitleAssist.annotateNativeSubtitleVariants(menuRoot),
  });

  subtitleFixer.setOnExternalSubtitleCaptured(() => {
    const activeKind = subtitleFixer.getActiveSelectedSubtitleInfo()?.kind ?? 'none';
    if (
      currentSettings.subtitles.autoSyncExternalOnLoad &&
      tracker.getSnapshot().isPlayerRoute &&
      !shouldSkipAutoSyncForActiveTrack(activeKind)
    ) {
      void panel.runAutoSyncSubtitles().then((res) => {
        if (res.ok) {
          watchPartyUI.showToast(res.message);
        }
      });
    }
  });

  const onPlaybackTick = (snap: import('../shared/types').PlaybackSnapshot) => {
    nextEpisodeCard.onPlaybackUpdate(snap);
    watchPartyUI.onPlaybackUpdate(snap);
  };
  tracker.on('timeupdate', onPlaybackTick);
  tracker.on('state', onPlaybackTick);
  tracker.on('segment', onPlaybackTick);

  let lastMediaKey = '';
  tracker.on('media', (snap) => {
    const nextKey = buildMediaEpisodeKey(snap.media);
    if (nextKey !== lastMediaKey) {
      lastMediaKey = nextKey;
      subtitleFixer.resetForNewMedia();
      void bridge.mpvSetSubDelay(0);
    }
  });

  const mountUI = () => {
    tracker.start();
    skipOverlay.mount();
    panel.mount();
    updateBanner.mount();
    homeBoardRows.mount();
    playerIntentPrewarmer.mount();
    moreLikeThisRow.mount();
    watchPartyUI.mount();
    offlinePlayerOverlay.mount();
    subtitleAssist.mount();
    void bridge.notifyRuntimeReady();
    bridge.logRendererDiagnostic(
      'info',
      `[PERF] Renderer bootstrap & UI mount finished in ${Math.round(performance.now() - bootT0)}ms`,
    );
  };

  if (document.body) {
    mountUI();
  } else {
    document.addEventListener('DOMContentLoaded', mountUI, { once: true });
  }

  bridge.onSettingsChanged((nextSettings) => {
    currentSettings = nextSettings;
    subtitleFixer.updateSettings(nextSettings);
    tracker.updateSettings(nextSettings);
    skipOverlay.updateSettings(nextSettings);
    panel.updateSettings(nextSettings);
    streamPicker.updateSettings(nextSettings);
    nextEpisodeCard.updateSettings(nextSettings);
    homeBoardRows.updateSettings(nextSettings);
    moreLikeThisRow.updateSettings(nextSettings);
    subtitleAssist.updateSettings(nextSettings);
  });

  bridge.onExtensionsChanged((list) => {
    panel.setExtensions(list);
  });

  bridge.onLibraryChanged((snapshot) => {
    pluginRuntime.updateLibrarySnapshot(snapshot);
    panel.setLibrary(snapshot);
    homeBoardRows.setLibrary(snapshot);
  });

  bridge.onUpdateStatusChanged((status) => {
    panel.setUpdateStatus(status);
    updateBanner.setStatus(status);
  });

  bridge.onWatchPartyChanged((state) => {
    panel.setWatchPartyState(state);
    watchPartyUI.setState(state);
  });

  bridge.onWatchPartyAction((action) => {
    void watchPartyUI.handleRemoteAction(action);
  });

  bridge.onWatchPartyInvite((code) => {
    panel.openWatchPartyTab(code);
    watchPartyUI.showToast(`Watch Party invite received: ${code}`);
  });
}

void bootstrap();
