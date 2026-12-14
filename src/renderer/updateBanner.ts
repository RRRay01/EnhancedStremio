import type { EnhancedBridgeAPI, UpdateStatus } from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';

function formatSpeed(bytesPerSec: number | undefined): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

export class UpdateBanner {
  private readonly bridge: EnhancedBridgeAPI;
  private readonly tracker: PlaybackTracker;

  private status: UpdateStatus;
  private isPlayerRoute = false;
  private dismissedVersion: string | null = null;
  private userInitiatedDownload = false;

  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly cardEl: HTMLDivElement;
  private readonly titleEl: HTMLDivElement;
  private readonly subEl: HTMLDivElement;
  private readonly notesEl: HTMLDivElement;
  private readonly progressWrap: HTMLDivElement;
  private readonly progressFill: HTMLDivElement;
  private readonly primaryBtn: HTMLButtonElement;
  private readonly secondaryBtn: HTMLButtonElement;

  constructor(
    bridge: EnhancedBridgeAPI,
    tracker: PlaybackTracker,
    initialStatus: UpdateStatus,
  ) {
    this.bridge = bridge;
    this.tracker = tracker;
    this.status = initialStatus;

    this.host = document.createElement('div');
    this.host.id = 'se-update-banner-host';
    Object.assign(this.host.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '2147483644',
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
        .card {
          position: fixed;
          right: 24px;
          bottom: 24px;
          width: 356px;
          max-width: calc(100vw - 32px);
          background: rgba(16, 14, 26, 0.96);
          border: 1px solid rgba(250, 204, 21, 0.45);
          border-radius: 14px;
          padding: 15px 16px;
          box-shadow: 0 18px 46px rgba(0, 0, 0, 0.65);
          display: none;
          flex-direction: column;
          gap: 10px;
          pointer-events: auto;
        }
        .card.visible {
          display: flex;
        }
        .top {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .badge {
          width: 30px;
          height: 30px;
          border-radius: 9px;
          background: linear-gradient(135deg, #fde047, #d97706);
          color: #12101a;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .badge svg {
          width: 17px;
          height: 17px;
        }
        .title {
          font-size: 14px;
          font-weight: 700;
          color: #ffffff;
        }
        .sub {
          font-size: 11px;
          color: rgba(255, 255, 255, 0.62);
          margin-top: 2px;
        }
        .notes {
          display: none;
          font-size: 12px;
          line-height: 1.45;
          color: rgba(255, 255, 255, 0.78);
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 8px;
          padding: 8px 10px;
          max-height: 92px;
          overflow-y: auto;
          white-space: pre-wrap;
        }
        .notes.visible {
          display: block;
        }
        .progress-wrap {
          display: none;
          height: 6px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.1);
          overflow: hidden;
        }
        .progress-wrap.visible {
          display: block;
        }
        .progress-fill {
          height: 100%;
          width: 0%;
          background: linear-gradient(90deg, #facc15, #f59e0b);
          transition: width 120ms linear;
        }
        .actions {
          display: flex;
          align-items: center;
          justify-content: flex-end;
          gap: 8px;
          margin-top: 2px;
        }
        .btn {
          padding: 7px 13px;
          border-radius: 9px;
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.07);
          color: #f4f4f8;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          transition: background 140ms ease, transform 100ms ease;
        }
        .btn:hover:not(:disabled) {
          background: rgba(255, 255, 255, 0.16);
        }
        .btn.primary {
          background: linear-gradient(135deg, #facc15, #eab308);
          border-color: rgba(254, 240, 138, 0.6);
          color: #14111c;
          font-weight: 700;
        }
        .btn.primary:hover:not(:disabled) {
          background: linear-gradient(135deg, #fde047, #facc15);
          transform: translateY(-1px);
        }
        .btn:disabled {
          opacity: 0.6;
          cursor: default;
        }
      </style>

      <div class="card" role="dialog" aria-label="App update available">
        <div class="top">
          <div class="badge" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 3a1 1 0 0 1 1 1v9.59l2.3-2.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 1.4-1.42l2.3 2.3V4a1 1 0 0 1 1-1zm-7 15a1 1 0 0 1 1 1v1h12v-1a1 1 0 1 1 2 0v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1z"/>
            </svg>
          </div>
          <div>
            <div class="title">New Update Available</div>
            <div class="sub"></div>
          </div>
        </div>
        <div class="notes"></div>
        <div class="progress-wrap"><div class="progress-fill"></div></div>
        <div class="actions">
          <button class="btn secondary" type="button">Later</button>
          <button class="btn primary" type="button">Update &amp; Relaunch</button>
        </div>
      </div>
    `;

    this.cardEl = this.shadow.querySelector('.card')!;
    this.titleEl = this.shadow.querySelector('.title')!;
    this.subEl = this.shadow.querySelector('.sub')!;
    this.notesEl = this.shadow.querySelector('.notes')!;
    this.progressWrap = this.shadow.querySelector('.progress-wrap')!;
    this.progressFill = this.shadow.querySelector('.progress-fill')!;
    this.primaryBtn = this.shadow.querySelector('.btn.primary')!;
    this.secondaryBtn = this.shadow.querySelector('.btn.secondary')!;

    this.primaryBtn.addEventListener('click', () => {
      if (this.status.phase === 'downloaded') {
        void this.bridge.quitAndInstallUpdate();
        return;
      }
      this.userInitiatedDownload = true;
      void this.bridge.downloadAndInstallUpdate();
    });

    this.secondaryBtn.addEventListener('click', () => {
      this.dismissedVersion = this.status.availableVersion ?? '__dismissed__';
      this.userInitiatedDownload = false;
      this.render();
    });
  }

  mount(): void {
    document.documentElement.appendChild(this.host);
    this.isPlayerRoute = this.tracker.getSnapshot().isPlayerRoute;
    this.tracker.on('state', (snap) => {
      if (snap.isPlayerRoute !== this.isPlayerRoute) {
        this.isPlayerRoute = snap.isPlayerRoute;
        this.render();
      }
    });
    this.render();
  }

  setStatus(next: UpdateStatus): void {
    const versionChanged = next.availableVersion && next.availableVersion !== this.status.availableVersion;
    if (versionChanged) {
      this.dismissedVersion = null;
    }
    this.status = next;
    this.render();
  }

  private render(): void {
    const s = this.status;

    // Never show over active video playback — only on the main menu / non-player routes
    if (this.isPlayerRoute) {
      this.cardEl.classList.remove('visible');
      return;
    }

    const shouldShow =
      s.phase === 'available' ||
      s.phase === 'downloading' ||
      s.phase === 'downloaded' ||
      (s.phase === 'error' && this.userInitiatedDownload);

    if (!shouldShow || (s.phase === 'available' && this.dismissedVersion === s.availableVersion)) {
      this.cardEl.classList.remove('visible');
      return;
    }

    const targetVer = s.availableVersion ? `v${s.availableVersion}` : 'new version';

    if (s.phase === 'available') {
      this.titleEl.textContent = `Update Available (${targetVer})`;
      this.subEl.textContent = `Current: v${s.currentVersion} → ${targetVer}`;
      if (s.releaseNotes) {
        this.notesEl.textContent = s.releaseNotes;
        this.notesEl.classList.add('visible');
      } else {
        this.notesEl.classList.remove('visible');
      }
      this.progressWrap.classList.remove('visible');
      this.primaryBtn.disabled = false;
      this.primaryBtn.textContent = 'Update & Relaunch';
      this.secondaryBtn.style.display = '';
      this.secondaryBtn.textContent = 'Later';
    } else if (s.phase === 'downloading') {
      const pct = Math.max(0, Math.min(100, s.downloadPercent ?? 0));
      const speed = formatSpeed(s.bytesPerSecond);
      this.titleEl.textContent = `Downloading ${targetVer}...`;
      this.subEl.textContent = `${pct}%${speed ? ` · ${speed}` : ''}`;
      this.notesEl.classList.remove('visible');
      this.progressWrap.classList.add('visible');
      this.progressFill.style.width = `${pct}%`;
      this.primaryBtn.disabled = true;
      this.primaryBtn.textContent = `Downloading ${pct}%`;
      this.secondaryBtn.style.display = 'none';
    } else if (s.phase === 'downloaded') {
      this.titleEl.textContent = `Update ${targetVer} Ready`;
      this.subEl.textContent = 'Installing and relaunching Stremio Enhanced...';
      this.notesEl.classList.remove('visible');
      this.progressWrap.classList.add('visible');
      this.progressFill.style.width = '100%';
      this.primaryBtn.disabled = false;
      this.primaryBtn.textContent = 'Relaunch Now';
      this.secondaryBtn.style.display = 'none';
    } else if (s.phase === 'error') {
      this.titleEl.textContent = 'Update Failed';
      this.subEl.textContent = s.error || 'Could not download update from GitHub.';
      this.notesEl.classList.remove('visible');
      this.progressWrap.classList.remove('visible');
      this.primaryBtn.disabled = false;
      this.primaryBtn.textContent = 'Retry';
      this.secondaryBtn.style.display = '';
      this.secondaryBtn.textContent = 'Dismiss';
    }

    this.cardEl.classList.add('visible');
  }
}
