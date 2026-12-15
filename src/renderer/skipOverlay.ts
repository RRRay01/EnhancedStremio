import { formatTimestamp, SEGMENT_LABELS } from '../shared/skipLogic';
import type { AppSettings, PlaybackSnapshot, SkipSegment } from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';

function segmentKey(mediaId: string | undefined, seg: SkipSegment): string {
  return `${mediaId ?? 'unknown'}:${seg.type}:${seg.startSec.toFixed(1)}-${seg.endSec.toFixed(1)}`;
}

function isEditableTarget(event: KeyboardEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const candidates: Array<EventTarget | null> =
    path.length > 0 ? [path[0], event.target] : [event.target];
  for (const target of candidates) {
    if (!(target instanceof HTMLElement)) continue;
    const tag = target.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable) {
      return true;
    }
  }
  return false;
}

export class SkipOverlay {
  private readonly tracker: PlaybackTracker;
  private settings: AppSettings;
  private isPanelOpenFn: () => boolean;

  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly skipCard: HTMLDivElement;
  private readonly skipMainBtn: HTMLButtonElement;
  private readonly skipLabelEl: HTMLSpanElement;
  private readonly skipMetaEl: HTMLSpanElement;
  private readonly hotkeyBadgeEl: HTMLSpanElement;
  private readonly dismissBtn: HTMLButtonElement;
  private readonly progressBarEl: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;
  private readonly toastTextEl: HTMLSpanElement;
  private readonly toastUndoBtn: HTMLButtonElement;

  private readonly dismissedKeys = new Set<string>();
  private readonly autoSkippedKeys = new Set<string>();
  private currentSegment: SkipSegment | null = null;
  private currentMediaId: string | undefined;

  private autoSkipStartMs = 0;
  private autoSkipDelayMs = 0;
  private autoSkipTimer: number | null = null;
  private autoSkipRaf: number | null = null;

  private toastTimer: number | null = null;
  private lastUndoTime: number | null = null;

  constructor(
    tracker: PlaybackTracker,
    initialSettings: AppSettings,
    isPanelOpenFn: () => boolean,
  ) {
    this.tracker = tracker;
    this.settings = initialSettings;
    this.isPanelOpenFn = isPanelOpenFn;

    this.host = document.createElement('div');
    this.host.id = 'se-skip-overlay-host';
    Object.assign(this.host.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '2147483645',
    });

    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif;
        }
        .skip-card {
          position: fixed;
          right: 36px;
          bottom: 118px;
          display: none;
          align-items: center;
          gap: 6px;
          opacity: 0;
          transform: translateY(12px) scale(0.97);
          pointer-events: none;
          transition: opacity 180ms ease, transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        .skip-card.visible {
          display: flex;
          opacity: 1;
          transform: translateY(0) scale(1);
          pointer-events: auto;
        }
        .skip-btn {
          position: relative;
          overflow: hidden;
          display: inline-flex;
          align-items: center;
          gap: 10px;
          padding: 11px 18px;
          border-radius: 12px;
          border: 1px solid rgba(255, 255, 255, 0.24);
          background: rgba(14, 12, 24, 0.94);
          color: #ffffff;
          cursor: pointer;
          font-size: 14px;
          font-weight: 600;
          letter-spacing: 0.01em;
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
          transition: background 150ms ease, border-color 150ms ease, transform 120ms ease;
        }
        .skip-btn:hover {
          background: rgba(123, 91, 245, 0.95);
          border-color: rgba(255, 255, 255, 0.45);
          transform: translateY(-1px);
        }
        .skip-btn:active {
          transform: translateY(0);
        }
        .skip-progress {
          position: absolute;
          left: 0;
          bottom: 0;
          height: 3px;
          width: 0%;
          background: linear-gradient(90deg, #a78bfa, #38bdf8);
          transition: width 80ms linear;
        }
        .skip-icon {
          width: 16px;
          height: 16px;
          flex-shrink: 0;
        }
        .skip-meta {
          font-size: 11px;
          font-weight: 500;
          color: rgba(255, 255, 255, 0.72);
        }
        .hotkey {
          font-size: 11px;
          font-weight: 600;
          padding: 2px 7px;
          border-radius: 6px;
          background: rgba(255, 255, 255, 0.14);
          border: 1px solid rgba(255, 255, 255, 0.18);
          color: #f3f0ff;
        }
        .dismiss-btn {
          width: 34px;
          height: 34px;
          border-radius: 10px;
          border: 1px solid rgba(255, 255, 255, 0.18);
          background: rgba(14, 12, 24, 0.92);
          color: rgba(255, 255, 255, 0.78);
          cursor: pointer;
          font-size: 16px;
          line-height: 1;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          transition: background 140ms ease, color 140ms ease;
        }
        .dismiss-btn:hover {
          background: rgba(239, 68, 68, 0.92);
          color: #fff;
        }
        .toast {
          position: fixed;
          left: 50%;
          bottom: 118px;
          transform: translateX(-50%) translateY(10px);
          display: none;
          align-items: center;
          gap: 12px;
          padding: 9px 14px;
          border-radius: 10px;
          background: rgba(14, 12, 24, 0.95);
          border: 1px solid rgba(167, 139, 250, 0.42);
          color: #f5f3ff;
          font-size: 13px;
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);
          opacity: 0;
          pointer-events: none;
          transition: opacity 160ms ease, transform 180ms ease;
        }
        .toast.visible {
          display: inline-flex;
          opacity: 1;
          transform: translateX(-50%) translateY(0);
          pointer-events: auto;
        }
        .toast-undo {
          display: none;
          padding: 4px 10px;
          border-radius: 6px;
          border: 1px solid rgba(167, 139, 250, 0.55);
          background: rgba(123, 91, 245, 0.25);
          color: #ede9fe;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
        }
        .toast-undo.visible {
          display: inline-flex;
        }
        .toast-undo:hover {
          background: rgba(123, 91, 245, 0.6);
        }
      </style>

      <div class="skip-card" part="skip-card">
        <button class="skip-btn" type="button">
          <svg class="skip-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M5.5 5.2v13.6L14.8 12 5.5 5.2zm10.5 0h2.5v13.6H16V5.2z"/>
          </svg>
          <span class="skip-label">Skip Intro</span>
          <span class="skip-meta"></span>
          <span class="hotkey">Enter</span>
          <div class="skip-progress"></div>
        </button>
        <button class="dismiss-btn" type="button" title="Dismiss">&times;</button>
      </div>

      <div class="toast" role="status" aria-live="polite">
        <span class="toast-text"></span>
        <button class="toast-undo" type="button">Undo</button>
      </div>
    `;

    this.skipCard = this.shadow.querySelector('.skip-card')!;
    this.skipMainBtn = this.shadow.querySelector('.skip-btn')!;
    this.skipLabelEl = this.shadow.querySelector('.skip-label')!;
    this.skipMetaEl = this.shadow.querySelector('.skip-meta')!;
    this.hotkeyBadgeEl = this.shadow.querySelector('.hotkey')!;
    this.dismissBtn = this.shadow.querySelector('.dismiss-btn')!;
    this.progressBarEl = this.shadow.querySelector('.skip-progress')!;
    this.toastEl = this.shadow.querySelector('.toast')!;
    this.toastTextEl = this.shadow.querySelector('.toast-text')!;
    this.toastUndoBtn = this.shadow.querySelector('.toast-undo')!;

    this.skipMainBtn.addEventListener('click', () => this.performSkip());
    this.dismissBtn.addEventListener('click', () => this.dismissCurrentSegment());
    this.toastUndoBtn.addEventListener('click', () => this.performUndo());
  }

  mount(): void {
    this.attachToViewport();
    document.addEventListener('fullscreenchange', () => this.attachToViewport());
    window.addEventListener('keydown', this.handleKeyDown, true);

    this.tracker.on('segment', (snapshot) => this.render(snapshot));
    this.tracker.on('media', (snapshot) => {
      if (snapshot.media?.rawId !== this.currentMediaId) {
        this.dismissedKeys.clear();
        this.autoSkippedKeys.clear();
        this.currentMediaId = snapshot.media?.rawId;
      }
      this.render(snapshot);
    });
    this.tracker.on('state', (snapshot) => this.render(snapshot));
    this.render(this.tracker.getSnapshot());
  }

  updateSettings(next: AppSettings): void {
    this.settings = next;
    this.render(this.tracker.getSnapshot());
  }

  showToast(message: string, durationMs = 4500, undoTargetSec?: number): void {
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }

    this.toastTextEl.textContent = message;
    if (typeof undoTargetSec === 'number' && Number.isFinite(undoTargetSec)) {
      this.lastUndoTime = undoTargetSec;
      this.toastUndoBtn.classList.add('visible');
    } else {
      this.lastUndoTime = null;
      this.toastUndoBtn.classList.remove('visible');
    }

    this.toastEl.classList.add('visible');
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
      this.lastUndoTime = null;
    }, durationMs);
  }

  private attachToViewport(): void {
    const parent = document.fullscreenElement || document.documentElement;
    if (this.host.parentElement !== parent) {
      parent.appendChild(this.host);
    }
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.currentSegment || !this.settings.skip.enabled) return;
    if (this.isPanelOpenFn() || isEditableTarget(event)) return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;

    const configured = this.settings.skip.hotkey.toLowerCase();
    if (event.key.toLowerCase() === configured) {
      event.preventDefault();
      event.stopPropagation();
      this.performSkip();
    }
  };

  private render(snapshot: PlaybackSnapshot): void {
    const seg = snapshot.activeSegment;
    const mediaId = snapshot.media?.rawId;

    if (!snapshot.isPlayerRoute || !this.settings.skip.enabled || !seg) {
      this.clearAutoSkip();
      this.currentSegment = null;
      this.skipCard.classList.remove('visible');
      return;
    }

    const key = segmentKey(mediaId, seg);
    if (this.dismissedKeys.has(key)) {
      this.clearAutoSkip();
      this.currentSegment = null;
      this.skipCard.classList.remove('visible');
      return;
    }

    const segChanged = !this.currentSegment || segmentKey(this.currentMediaId, this.currentSegment) !== key;
    this.currentSegment = seg;
    this.currentMediaId = mediaId;

    const label = SEGMENT_LABELS[seg.type];
    this.skipLabelEl.textContent = `Skip ${label}`;
    this.hotkeyBadgeEl.textContent = this.settings.skip.hotkey;

    const shouldAutoSkip =
      this.settings.skip.autoSkip[seg.type] && !this.autoSkippedKeys.has(key) && !snapshot.paused;

    if (shouldAutoSkip) {
      if (segChanged || this.autoSkipTimer === null) {
        this.startAutoSkipCountdown(key);
        if (!this.currentSegment) return;
      }
    } else {
      this.clearAutoSkip();
      this.skipMetaEl.textContent = `→ ${formatTimestamp(seg.endSec)}`;
      this.progressBarEl.style.width = '0%';
    }

    if (this.currentSegment) {
      this.skipCard.classList.add('visible');
    }
  }

  private startAutoSkipCountdown(key: string): void {
    this.clearAutoSkip();
    const delaySec = Math.max(0, this.settings.skip.autoSkipDelaySec);

    if (delaySec === 0) {
      this.autoSkippedKeys.add(key);
      this.performSkip(true);
      return;
    }

    this.autoSkipStartMs = performance.now();
    this.autoSkipDelayMs = delaySec * 1000;

    const updateProgress = () => {
      const elapsed = performance.now() - this.autoSkipStartMs;
      const pct = Math.min(100, (elapsed / this.autoSkipDelayMs) * 100);
      const remaining = Math.max(0, Math.ceil((this.autoSkipDelayMs - elapsed) / 1000));
      this.progressBarEl.style.width = `${pct.toFixed(1)}%`;
      this.skipMetaEl.textContent = `Auto in ${remaining}s`;

      const stillSameSeg =
        this.currentSegment !== null && segmentKey(this.currentMediaId, this.currentSegment) === key;
      if (elapsed < this.autoSkipDelayMs && stillSameSeg) {
        this.autoSkipRaf = requestAnimationFrame(updateProgress);
      }
    };

    this.autoSkipRaf = requestAnimationFrame(updateProgress);
    this.autoSkipTimer = window.setTimeout(() => {
      this.autoSkippedKeys.add(key);
      this.performSkip(true);
    }, this.autoSkipDelayMs);
  }

  private clearAutoSkip(): void {
    if (this.autoSkipTimer !== null) {
      clearTimeout(this.autoSkipTimer);
      this.autoSkipTimer = null;
    }
    if (this.autoSkipRaf !== null) {
      cancelAnimationFrame(this.autoSkipRaf);
      this.autoSkipRaf = null;
    }
    this.progressBarEl.style.width = '0%';
  }

  private dismissCurrentSegment(): void {
    if (this.currentSegment) {
      const key = segmentKey(this.currentMediaId, this.currentSegment);
      this.dismissedKeys.add(key);
    }
    this.clearAutoSkip();
    this.currentSegment = null;
    this.skipCard.classList.remove('visible');
  }

  private performSkip(isAuto = false): void {
    const seg = this.currentSegment;
    if (!seg) return;

    const preSkipTime = this.tracker.getSnapshot().currentTime;
    const key = segmentKey(this.currentMediaId, seg);
    this.clearAutoSkip();
    this.autoSkippedKeys.add(key);

    const ok = this.tracker.seek(seg.endSec);
    if (ok) {
      this.skipCard.classList.remove('visible');
      this.currentSegment = null;

      if (this.settings.skip.showUndoToast) {
        const label = SEGMENT_LABELS[seg.type];
        const prefix = isAuto ? 'Auto-skipped' : 'Skipped';
        this.showToast(
          `${prefix} ${label} (${formatTimestamp(preSkipTime)} → ${formatTimestamp(seg.endSec)})`,
          5000,
          preSkipTime,
        );
      }
    }
  }

  private performUndo(): void {
    if (this.lastUndoTime === null) return;
    const target = this.lastUndoTime;
    this.lastUndoTime = null;
    this.toastEl.classList.remove('visible');
    this.tracker.seek(target);
  }
}
