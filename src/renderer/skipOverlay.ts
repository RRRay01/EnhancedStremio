import {
  formatSkipHotkeyBadge,
  matchesSkipKeyBinding,
  matchesSkipMouseBinding,
} from '../shared/skipHotkey';
import { formatTimestamp, SEGMENT_LABELS } from '../shared/skipLogic';
import type { AppSettings, PlaybackSnapshot, SkipSegment } from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';
import { SE_ICONS, setOverlaySlotVar, UI_BASE_CSS } from './uiTheme';

function segmentKey(mediaId: string | undefined, seg: SkipSegment): string {
  return `${mediaId ?? 'unknown'}:${seg.type}:${seg.startSec.toFixed(1)}-${seg.endSec.toFixed(1)}`;
}

function isEditableTarget(event: Event): boolean {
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

function isInteractiveControlTarget(event: Event): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const nodes = path.length > 0 ? path : [event.target];
  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.id === 'stremio-enhanced-skip-host') return true;
    const tag = node.tagName.toLowerCase();
    if (
      tag === 'button' ||
      tag === 'a' ||
      tag === 'input' ||
      tag === 'select' ||
      tag === 'textarea' ||
      tag === 'label'
    ) {
      return true;
    }
    const role = node.getAttribute('role');
    if (role === 'button' || role === 'slider' || role === 'menuitem' || role === 'switch') {
      return true;
    }
    const cls = typeof node.className === 'string' ? node.className.toLowerCase() : '';
    if (cls.includes('control-bar') || cls.includes('subtitles-menu') || cls.includes('audio-menu')) {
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
  private suppressContextMenuUntil = 0;
  private suppressAuxClickUntil = 0;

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
        ${UI_BASE_CSS}

        .skip-card {
          position: fixed;
          right: 28px;
          bottom: 108px;
          max-width: calc(100vw - 40px);
          display: flex;
          align-items: center;
          gap: 6px;
          opacity: 0;
          transform: translateY(10px);
          pointer-events: none;
          visibility: hidden;
          transition: opacity 170ms var(--se-ease), transform 190ms var(--se-ease), visibility 170ms;
        }
        .skip-card.visible {
          visibility: visible;
          opacity: 1;
          transform: translateY(0);
          pointer-events: auto;
        }
        .skip-btn {
          position: relative;
          overflow: hidden;
          height: 44px;
          display: inline-flex;
          align-items: center;
          gap: 10px;
          padding: 0 16px;
          border-radius: var(--se-radius-md);
          border: 1px solid var(--se-border-strong);
          background: rgba(18, 22, 31, 0.94);
          backdrop-filter: blur(12px);
          color: var(--se-text);
          cursor: pointer;
          font-size: 13.5px;
          font-weight: 600;
          white-space: nowrap;
          box-shadow: var(--se-shadow-lg);
          transition: background 150ms var(--se-ease), border-color 150ms var(--se-ease), transform 140ms var(--se-ease);
        }
        .skip-btn:hover {
          background: var(--se-accent);
          border-color: var(--se-accent);
          color: var(--se-accent-ink);
          transform: translateY(-1px);
        }
        .skip-btn:hover .skip-meta {
          color: rgba(17, 19, 24, 0.78);
        }
        .skip-btn:hover .hotkey {
          background: rgba(17, 19, 24, 0.14);
          border-color: rgba(17, 19, 24, 0.22);
          color: var(--se-accent-ink);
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
          background: var(--se-accent);
          transition: width 80ms linear;
        }
        .skip-btn:hover .skip-progress {
          background: var(--se-accent-ink);
        }
        .skip-meta {
          font-family: var(--se-font-mono);
          font-variant-numeric: tabular-nums;
          font-size: 11.5px;
          font-weight: 500;
          color: var(--se-text-muted);
        }
        .hotkey {
          font-family: var(--se-font-mono);
          font-size: 11px;
          font-weight: 600;
          padding: 2px 7px;
          border-radius: 5px;
          background: rgba(255, 255, 255, 0.08);
          border: 1px solid var(--se-border-strong);
          color: var(--se-text-secondary);
        }
        .dismiss-btn {
          width: 40px;
          height: 44px;
          border-radius: var(--se-radius-md);
          border: 1px solid var(--se-border);
          background: rgba(18, 22, 31, 0.92);
          backdrop-filter: blur(12px);
          color: var(--se-text-muted);
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          box-shadow: var(--se-shadow-md);
          transition: background 140ms var(--se-ease), color 140ms var(--se-ease), border-color 140ms var(--se-ease);
        }
        .dismiss-btn:hover {
          background: rgba(239, 68, 68, 0.18);
          border-color: rgba(239, 68, 68, 0.45);
          color: var(--se-err-text);
        }

        .toast {
          position: fixed;
          left: 50%;
          bottom: 40px;
          max-width: calc(100vw - 40px);
          transform: translateX(-50%) translateY(8px);
          display: inline-flex;
          align-items: center;
          gap: 12px;
          padding: 9px 14px;
          border-radius: var(--se-radius-md);
          background: rgba(18, 22, 31, 0.96);
          border: 1px solid var(--se-border-strong);
          color: var(--se-text);
          font-size: 13px;
          font-variant-numeric: tabular-nums;
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(12px);
          opacity: 0;
          visibility: hidden;
          pointer-events: none;
          transition: opacity 160ms var(--se-ease), transform 180ms var(--se-ease), visibility 160ms;
        }
        .toast-text {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .toast.visible {
          visibility: visible;
          opacity: 1;
          transform: translateX(-50%) translateY(0);
          pointer-events: auto;
        }
        .toast-undo {
          display: none;
          height: 28px;
          padding: 0 10px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-accent-border);
          background: var(--se-accent-soft);
          color: var(--se-accent-hover);
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          white-space: nowrap;
        }
        .toast-undo.visible {
          display: inline-flex;
          align-items: center;
        }
        .toast-undo:hover {
          background: var(--se-accent);
          color: var(--se-accent-ink);
        }
      </style>

      <div class="skip-card" part="skip-card">
        <button class="skip-btn" type="button">
          ${SE_ICONS.skipForward}
          <span class="skip-label">Skip Intro</span>
          <span class="skip-meta"></span>
          <span class="hotkey">Enter</span>
          <div class="skip-progress"></div>
        </button>
        <button class="dismiss-btn" type="button" title="Dismiss" aria-label="Dismiss skip button">${SE_ICONS.close}</button>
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
    window.addEventListener('mousedown', this.handleMouseDown, true);
    window.addEventListener('auxclick', this.handleAuxClick, true);
    window.addEventListener('contextmenu', this.handleContextMenu, true);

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

  private setSkipCardVisible(visible: boolean): void {
    this.skipCard.classList.toggle('visible', visible);
    setOverlaySlotVar('--se-skip-offset', visible ? '60px' : '0px');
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

    if (
      matchesSkipKeyBinding(this.settings.skip.hotkey, event.key) ||
      matchesSkipKeyBinding(this.settings.skip.secondaryHotkey, event.key)
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.performSkip();
    }
  };

  private handleMouseDown = (event: MouseEvent): void => {
    if (!this.currentSegment || !this.settings.skip.enabled) return;
    if (this.isPanelOpenFn() || isEditableTarget(event)) return;

    const matched =
      matchesSkipMouseBinding(this.settings.skip.hotkey, event.button) ||
      matchesSkipMouseBinding(this.settings.skip.secondaryHotkey, event.button);
    if (!matched) return;

    // For Left Click (button 0), avoid stealing normal clicks on player controls or the skip button itself
    if (event.button === 0 && isInteractiveControlTarget(event)) return;

    event.preventDefault();
    event.stopPropagation();
    const now = Date.now();
    if (event.button === 2) {
      this.suppressContextMenuUntil = now + 300;
    }
    if (event.button >= 1) {
      this.suppressAuxClickUntil = now + 300;
    }
    this.performSkip();
  };

  private handleAuxClick = (event: MouseEvent): void => {
    if (Date.now() <= this.suppressAuxClickUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  private handleContextMenu = (event: MouseEvent): void => {
    if (Date.now() <= this.suppressContextMenuUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  private render(snapshot: PlaybackSnapshot): void {
    const seg = snapshot.activeSegment;
    const mediaId = snapshot.media?.rawId;

    if (!snapshot.isPlayerRoute || !this.settings.skip.enabled || !seg) {
      this.clearAutoSkip();
      this.currentSegment = null;
      this.setSkipCardVisible(false);
      return;
    }

    const key = segmentKey(mediaId, seg);
    if (this.dismissedKeys.has(key)) {
      this.clearAutoSkip();
      this.currentSegment = null;
      this.setSkipCardVisible(false);
      return;
    }

    const segChanged = !this.currentSegment || segmentKey(this.currentMediaId, this.currentSegment) !== key;
    this.currentSegment = seg;
    this.currentMediaId = mediaId;

    const label = SEGMENT_LABELS[seg.type];
    this.skipLabelEl.textContent = `Skip ${label}`;
    const badge = formatSkipHotkeyBadge(
      this.settings.skip.hotkey,
      this.settings.skip.secondaryHotkey,
    );
    this.hotkeyBadgeEl.textContent = badge;
    this.hotkeyBadgeEl.style.display = badge ? '' : 'none';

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
      this.setSkipCardVisible(true);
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
    this.setSkipCardVisible(false);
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
      this.setSkipCardVisible(false);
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
