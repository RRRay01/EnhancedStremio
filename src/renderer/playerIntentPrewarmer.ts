import type { EnhancedBridgeAPI } from '../shared/types';

const HOVER_DWELL_MS = 220;
const PREWARM_DEDUPE_TTL_MS = 5 * 60 * 1000;
const MAX_TRACKED_HASHES = 24;

function isContinueWatchingHoverRoute(hash: string): boolean {
  const clean = (hash || '#/').split('?')[0] ?? '#/';
  return (
    clean === '' ||
    clean === '#' ||
    clean === '#/' ||
    clean.startsWith('#/continuewatching') ||
    clean.startsWith('#/library')
  );
}

function findPlayerHashAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const direct = target.closest<HTMLAnchorElement>('a[href^="#/player/"]');
  if (direct) return direct;
  const card = target.closest<HTMLElement>('[class*="meta-item-container-"]');
  if (card) {
    return card.querySelector<HTMLAnchorElement>('a[href^="#/player/"]');
  }
  return null;
}

/**
 * Eliminates cold Debrid/TorBox redirect + CDN startup latency with zero slot risk:
 * 1. Hover-dwell (>=220 ms) on Continue Watching `#/player/...` cards (episodes the user
 *    already started watching, so they are already in TorBox) pre-resolves the 302 redirect
 *    and warms Block 0 + Tail before the user clicks.
 * 2. `pointerdown` (primary button press) on ANY `#/player/...` link (Continue Watching or
 *    Details stream rows) immediately starts warming 80-250 ms before Stremio finishes routing
 *    and sending `mpv-command loadfile`.
 */
export class PlayerIntentPrewarmer {
  private hoverTimer: number | null = null;
  private hoveredAnchor: HTMLAnchorElement | null = null;
  private readonly prewarmedAt = new Map<string, number>();

  constructor(private readonly bridge: EnhancedBridgeAPI) {}

  mount(): void {
    document.addEventListener('pointerover', this.onPointerOver, true);
    document.addEventListener('pointerout', this.onPointerOut, true);
    document.addEventListener('pointerdown', this.onPointerDown, true);
  }

  private clearHoverTimer(): void {
    if (this.hoverTimer !== null) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
  }

  private triggerPrewarm(href: string, source: 'continue-watching-hover' | 'pointerdown'): void {
    if (!href || !href.startsWith('#/player/')) return;
    const now = Date.now();
    const prev = this.prewarmedAt.get(href);
    if (prev !== undefined && now - prev < PREWARM_DEDUPE_TTL_MS) {
      return;
    }
    this.prewarmedAt.delete(href);
    this.prewarmedAt.set(href, now);
    while (this.prewarmedAt.size > MAX_TRACKED_HASHES) {
      const oldest = this.prewarmedAt.keys().next().value;
      if (oldest !== undefined) this.prewarmedAt.delete(oldest);
      else break;
    }
    void this.bridge
      .prewarmPlayerHash(href, { userInitiated: true, source })
      .catch(() => {});
  }

  private readonly onPointerOver = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    if (!isContinueWatchingHoverRoute(window.location.hash)) {
      this.clearHoverTimer();
      this.hoveredAnchor = null;
      return;
    }
    const anchor = findPlayerHashAnchor(event.target);
    if (!anchor) {
      this.clearHoverTimer();
      this.hoveredAnchor = null;
      return;
    }
    if (anchor === this.hoveredAnchor) return;

    this.clearHoverTimer();
    this.hoveredAnchor = anchor;
    const href = anchor.getAttribute('href') ?? '';
    if (!href.startsWith('#/player/')) return;

    this.hoverTimer = window.setTimeout(() => {
      this.hoverTimer = null;
      if (this.hoveredAnchor === anchor && isContinueWatchingHoverRoute(window.location.hash)) {
        this.triggerPrewarm(href, 'continue-watching-hover');
      }
    }, HOVER_DWELL_MS);
  };

  private readonly onPointerOut = (event: PointerEvent): void => {
    if (!this.hoveredAnchor) return;
    const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
    const cardRoot =
      this.hoveredAnchor.closest<HTMLElement>('[class*="meta-item-container-"]') ??
      this.hoveredAnchor;
    if (related && cardRoot.contains(related)) {
      return;
    }
    this.clearHoverTimer();
    this.hoveredAnchor = null;
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const anchor = findPlayerHashAnchor(event.target);
    if (!anchor) return;
    const href = anchor.getAttribute('href') ?? '';
    if (!href.startsWith('#/player/')) return;
    this.clearHoverTimer();
    this.triggerPrewarm(href, 'pointerdown');
  };

  dispose(): void {
    this.clearHoverTimer();
    this.hoveredAnchor = null;
    document.removeEventListener('pointerover', this.onPointerOver, true);
    document.removeEventListener('pointerout', this.onPointerOut, true);
    document.removeEventListener('pointerdown', this.onPointerDown, true);
  }
}
