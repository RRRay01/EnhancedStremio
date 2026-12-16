import type { EnhancedBridgeAPI, UpdateStatus } from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';
import { SE_ICONS, UI_BASE_CSS } from './uiTheme';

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
        ${UI_BASE_CSS}

        .card {
          position: fixed;
          right: 20px;
          top: calc(68px + var(--se-party-offset, 0px));
          width: 352px;
          max-width: calc(100vw - 36px);
          background: rgba(18, 22, 31, 0.97);
          border: 1px solid var(--se-accent-border);
          border-radius: var(--se-radius-lg);
          padding: 16px;
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(14px);
          display: flex;
          flex-direction: column;
          gap: 10px;
          overflow: hidden;
          opacity: 0;
          visibility: hidden;
          transform: translateY(-8px);
          pointer-events: none;
          transition: top 180ms var(--se-ease), opacity 180ms var(--se-ease), transform 200ms var(--se-ease), visibility 180ms;
        }
        .card.visible {
          visibility: visible;
          opacity: 1;
          transform: translateY(0);
          pointer-events: auto;
        }
        .top {
          display: flex;
          align-items: center;
          gap: 11px;
          min-width: 0;
        }
        .top > div:last-child {
          min-width: 0;
          flex: 1;
        }
        .icon-box {
          width: 32px;
          height: 32px;
          border-radius: var(--se-radius-sm);
          background: var(--se-accent-soft);
          border: 1px solid var(--se-accent-border);
          color: var(--se-accent-hover);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .title {
          font-family: var(--se-font-display);
          font-size: 13.5px;
          font-weight: 700;
          color: var(--se-text);
          overflow-wrap: break-word;
        }
        .sub {
          font-size: 11.5px;
          color: var(--se-text-muted);
          margin-top: 2px;
          font-variant-numeric: tabular-nums;
          overflow-wrap: break-word;
          word-break: break-word;
        }
        .notes {
          display: none;
          font-size: 12px;
          line-height: 1.5;
          color: var(--se-text-secondary);
          background: var(--se-bg-canvas);
          border: 1px solid var(--se-border);
          border-radius: var(--se-radius-sm);
          padding: 9px 10px;
          max-height: 92px;
          overflow-y: auto;
          overflow-wrap: break-word;
          word-break: break-word;
          white-space: pre-wrap;
        }
        .notes.visible {
          display: block;
        }
        .progress-wrap {
          display: none;
          height: 5px;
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
          background: var(--se-accent);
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
          height: 32px;
          padding: 0 12px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text);
          font-size: 12px;
          font-weight: 600;
          white-space: nowrap;
          cursor: pointer;
          transition: background 140ms var(--se-ease);
        }
        .btn:hover:not(:disabled) {
          background: rgba(255, 255, 255, 0.12);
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
        .btn:disabled {
          opacity: 0.5;
          cursor: default;
        }
      </style>

      <div class="card" role="dialog" aria-label="App update available">
        <div class="top">
          <div class="icon-box" aria-hidden="true">${SE_ICONS.download}</div>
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
      this.subEl.textContent = `Current v${s.currentVersion} → ${targetVer}`;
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
      this.subEl.textContent = 'Ready to install and relaunch Stremio Enhanced.';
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
