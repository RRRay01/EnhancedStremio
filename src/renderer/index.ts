import { EnhancedPanel } from './enhancedPanel';
import { NextEpisodeCard } from './nextEpisodeCard';
import { PlaybackTracker } from './playbackTracker';
import { PluginRuntime } from './pluginRuntime';
import { SkipOverlay } from './skipOverlay';
import { StreamPickerUI } from './streamPicker';
import { SubtitleFixer } from './subtitleFixer';
import { UpdateBanner } from './updateBanner';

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

  const [initialSettings, initialLibrary, assFallbackFont, initialUpdateStatus] = await Promise.all([
    bridge.getSettings(),
    bridge.getLibrarySnapshot(),
    bridge.getAssFallbackFont().catch(() => null),
    bridge.getUpdateStatus().catch(() => ({ phase: 'idle' as const, currentVersion: '1.0.0' })),
  ]);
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
  );
  const updateBanner = new UpdateBanner(bridge, tracker, initialUpdateStatus);
  const streamPicker = new StreamPickerUI(bridge, initialSettings);
  const nextEpisodeCard = new NextEpisodeCard(bridge, initialSettings);
  panelRef = panel;

  const onPlaybackTick = () => {
    nextEpisodeCard.onPlaybackUpdate(tracker.getSnapshot());
  };
  tracker.on('timeupdate', onPlaybackTick);
  tracker.on('state', onPlaybackTick);
  tracker.on('segment', onPlaybackTick);

  const mountUI = () => {
    tracker.start();
    skipOverlay.mount();
    panel.mount();
    updateBanner.mount();
    void bridge.notifyRuntimeReady();
  };

  if (document.body) {
    mountUI();
  } else {
    document.addEventListener('DOMContentLoaded', mountUI, { once: true });
  }

  bridge.onSettingsChanged((nextSettings) => {
    subtitleFixer.updateSettings(nextSettings);
    tracker.updateSettings(nextSettings);
    skipOverlay.updateSettings(nextSettings);
    panel.updateSettings(nextSettings);
    streamPicker.updateSettings(nextSettings);
    nextEpisodeCard.updateSettings(nextSettings);
  });

  bridge.onExtensionsChanged((list) => {
    panel.setExtensions(list);
  });

  bridge.onLibraryChanged((snapshot) => {
    pluginRuntime.updateLibrarySnapshot(snapshot);
    panel.setLibrary(snapshot);
  });

  bridge.onUpdateStatusChanged((status) => {
    panel.setUpdateStatus(status);
    updateBanner.setStatus(status);
  });
}

void bootstrap();
