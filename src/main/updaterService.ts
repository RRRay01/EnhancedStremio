import { app } from 'electron';
import { autoUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater';
import type { UpdateStatus } from '../shared/types';
import { sanitizeReleaseNotes } from '../shared/updateHelpers';

export class UpdaterService {
  private readonly onStatusChange: (status: UpdateStatus) => void;
  private readonly onBeforeInstall: () => void;
  private status: UpdateStatus;
  private installOnceDownloaded = false;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private installTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  private readonly onCheckingForUpdate = () => {
    this.setStatus({
      phase: 'checking',
      currentVersion: app.getVersion(),
    });
  };

  private readonly onUpdateAvailable = (info: UpdateInfo) => {
    this.setStatus({
      phase: 'available',
      currentVersion: app.getVersion(),
      availableVersion: info.version,
      releaseNotes: sanitizeReleaseNotes(info.releaseNotes),
      releaseDate: info.releaseDate,
      checkedAt: Date.now(),
    });
  };

  private readonly onUpdateNotAvailable = () => {
    this.installOnceDownloaded = false;
    this.setStatus({
      phase: 'up-to-date',
      currentVersion: app.getVersion(),
      checkedAt: Date.now(),
    });
  };

  private readonly onDownloadProgress = (progress: ProgressInfo) => {
    this.setStatus({
      ...this.status,
      phase: 'downloading',
      downloadPercent: Math.round(progress.percent),
      bytesPerSecond: Math.round(progress.bytesPerSecond),
      transferredBytes: progress.transferred,
      totalBytes: progress.total,
    });
  };

  private readonly onUpdateDownloaded = (info: UpdateInfo) => {
    this.setStatus({
      ...this.status,
      phase: 'downloaded',
      availableVersion: info.version,
      downloadPercent: 100,
    });

    if (this.installOnceDownloaded && !this.disposed) {
      this.installOnceDownloaded = false;
      if (this.installTimer) clearTimeout(this.installTimer);
      // Brief delay so the renderer shows 100% / "Restarting..." before quitting
      this.installTimer = setTimeout(() => {
        this.installTimer = null;
        if (!this.disposed) this.quitAndInstall();
      }, 350);
    }
  };

  private readonly onError = (err: Error) => {
    this.installOnceDownloaded = false;
    this.setStatus({
      phase: 'error',
      currentVersion: app.getVersion(),
      availableVersion: this.status.availableVersion,
      checkedAt: Date.now(),
      error: err?.message || 'Update check failed.',
    });
  };

  constructor(
    onStatusChange: (status: UpdateStatus) => void,
    onBeforeInstall: () => void,
  ) {
    this.onStatusChange = onStatusChange;
    this.onBeforeInstall = onBeforeInstall;
    this.status = {
      phase: 'idle',
      currentVersion: app.getVersion(),
    };

    this.configureAutoUpdater();
  }

  private configureAutoUpdater(): void {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;

    autoUpdater.on('checking-for-update', this.onCheckingForUpdate);
    autoUpdater.on('update-available', this.onUpdateAvailable);
    autoUpdater.on('update-not-available', this.onUpdateNotAvailable);
    autoUpdater.on('download-progress', this.onDownloadProgress);
    autoUpdater.on('update-downloaded', this.onUpdateDownloaded);
    autoUpdater.on('error', this.onError);
  }

  private setStatus(next: UpdateStatus): void {
    this.status = next;
    this.onStatusChange(this.getStatus());
  }

  getStatus(): UpdateStatus {
    return { ...this.status };
  }

  startBackgroundChecks(): void {
    if (!app.isPackaged || this.disposed) return;

    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (!this.disposed) void this.checkForUpdates();
    }, 4000);

    // Re-check every 4 hours while the app stays open
    this.periodicTimer = setInterval(() => {
      if (!this.disposed && this.status.phase !== 'downloading' && this.status.phase !== 'downloaded') {
        void this.checkForUpdates();
      }
    }, 4 * 60 * 60 * 1000);
  }

  async checkForUpdates(): Promise<UpdateStatus> {
    if (!app.isPackaged) {
      this.setStatus({
        phase: 'unsupported',
        currentVersion: app.getVersion(),
        checkedAt: Date.now(),
        error: 'Auto-updates run in the installed app build.',
      });
      return this.getStatus();
    }

    if (
      this.status.phase === 'downloading' ||
      this.status.phase === 'checking' ||
      this.status.phase === 'downloaded'
    ) {
      return this.getStatus();
    }

    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      this.setStatus({
        phase: 'error',
        currentVersion: app.getVersion(),
        checkedAt: Date.now(),
        error: err instanceof Error ? err.message : 'Failed to check GitHub Releases.',
      });
    }
    return this.getStatus();
  }

  async downloadAndInstall(): Promise<UpdateStatus> {
    if (!app.isPackaged) {
      return this.getStatus();
    }

    if (this.status.phase === 'downloaded') {
      this.quitAndInstall();
      return this.getStatus();
    }

    const canRetryAfterError =
      this.status.phase === 'error' && Boolean(this.status.availableVersion);
    if (
      this.status.phase === 'downloading' ||
      (this.status.phase !== 'available' && !canRetryAfterError)
    ) {
      return this.getStatus();
    }

    this.installOnceDownloaded = true;
    this.setStatus({
      ...this.status,
      phase: 'downloading',
      downloadPercent: this.status.downloadPercent ?? 0,
    });

    try {
      await autoUpdater.downloadUpdate();
    } catch (err) {
      this.installOnceDownloaded = false;
      this.setStatus({
        phase: 'error',
        currentVersion: app.getVersion(),
        availableVersion: this.status.availableVersion,
        error: err instanceof Error ? err.message : 'Update download failed.',
      });
    }
    return this.getStatus();
  }

  quitAndInstall(): void {
    if (!app.isPackaged) return;
    this.onBeforeInstall();
    // isSilent = true (no Setup wizard prompts), isForceRunAfter = true (auto-relaunch!)
    autoUpdater.quitAndInstall(true, true);
  }

  dispose(): void {
    this.disposed = true;
    this.installOnceDownloaded = false;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    if (this.installTimer) {
      clearTimeout(this.installTimer);
      this.installTimer = null;
    }
    autoUpdater.off('checking-for-update', this.onCheckingForUpdate);
    autoUpdater.off('update-available', this.onUpdateAvailable);
    autoUpdater.off('update-not-available', this.onUpdateNotAvailable);
    autoUpdater.off('download-progress', this.onDownloadProgress);
    autoUpdater.off('update-downloaded', this.onUpdateDownloaded);
    autoUpdater.off('error', this.onError);
  }
}
