import {
  deriveStremioThemeTokens,
  isChromaticColor,
  parseCssColor,
  type StremioThemeTokens,
} from '../shared/stremioThemePalette';
import { setOverlaySlotVar } from './uiTheme';

export interface StremioChromeMetrics {
  topbarHeightPx: number;
  tokens: StremioThemeTokens;
}

export interface StremioThemeSyncCallbacks {
  onTopBarClicked?: () => void;
  onMetricsChanged?: (metrics: StremioChromeMetrics) => void;
}

function readRootCssVar(names: string[]): string | null {
  const roots: Element[] = [document.documentElement];
  if (document.body) roots.push(document.body);
  const appRoot = document.querySelector<HTMLElement>('#app, [class*="main-nav-bars-container"], [class*="route-container"]');
  if (appRoot) roots.push(appRoot);

  for (const el of roots) {
    const cs = getComputedStyle(el);
    for (const name of names) {
      const val = cs.getPropertyValue(name).trim();
      if (val) return val;
    }
  }
  return null;
}

function sampleCanvasBackground(): string | null {
  const fromVar = readRootCssVar([
    '--primary-background-color',
    '--background-color',
    '--bg-primary',
  ]);
  if (fromVar && parseCssColor(fromVar)) return fromVar;

  const selectors = [
    '[class*="main-nav-bars-container"]',
    '[class*="route-container"]',
    '[class*="route-content"]',
    '[class*="vertical-nav-bar"]',
    '#app',
  ];
  for (const sel of selectors) {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) continue;
    const bg = getComputedStyle(el).backgroundColor;
    if (parseCssColor(bg)) return bg;
  }
  const bodyBg = document.body ? getComputedStyle(document.body).backgroundColor : '';
  if (parseCssColor(bodyBg)) return bodyBg;
  return null;
}

function samplePrimaryAccent(): string | null {
  const fromVar = readRootCssVar([
    '--primary-accent-color',
    '--accent-color',
    '--color-accent',
  ]);
  if (fromVar) {
    const parsed = parseCssColor(fromVar);
    if (parsed && isChromaticColor(parsed)) return fromVar;
  }

  // Sample Stremio's native active sidebar icon (always rendered in Stremio's theme accent)
  const navBar = document.querySelector<HTMLElement>('[class*="vertical-nav-bar"]');
  if (navBar) {
    const selected = navBar.querySelector<HTMLElement>(
      'a[class*="selected"]:not([data-se-sidebar-btn]), button[class*="selected"]:not([data-se-sidebar-btn])',
    );
    if (selected) {
      const svg = selected.querySelector<SVGElement>('svg');
      const candidates = [
        svg ? getComputedStyle(svg).color : '',
        svg ? getComputedStyle(svg).fill : '',
        getComputedStyle(selected).color,
      ];
      for (const c of candidates) {
        const parsed = parseCssColor(c);
        if (parsed && isChromaticColor(parsed)) return c;
      }
    }
  }

  return null;
}

function sampleSecondaryAccent(): string | null {
  const fromVar = readRootCssVar([
    '--secondary-accent-color',
    '--toggle-accent-color',
    '--danger-accent-color',
  ]);
  if (fromVar) {
    const parsed = parseCssColor(fromVar);
    if (parsed && isChromaticColor(parsed)) return fromVar;
  }
  return null;
}

function sampleFontFamily(): string | null {
  const fromVar = readRootCssVar(['--primary-font', '--font-family']);
  if (fromVar) return fromVar;
  if (document.body) {
    return getComputedStyle(document.body).fontFamily || null;
  }
  return null;
}

/**
 * Live-synchronizes Stremio Web's active theme palette and top horizontal navigation bar
 * geometry into root CSS variables (`--se-stremio-*`, `--se-topbar-height`) so our
 * Shadow DOM views match Stremio's native look 1:1 across every Stremio theme.
 */
export class StremioThemeSync {
  private observer: MutationObserver | null = null;
  private topbarResizeObserver: ResizeObserver | null = null;
  private observedTopbar: HTMLElement | null = null;
  private syncTimer: number | null = null;
  private isApplying = false;
  private lastSig = '';
  private topbarHeightPx = 0;

  private readonly onWindowResize = () => this.scheduleSync();
  private readonly onHashChange = () => this.scheduleSync();
  private readonly onTopBarClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('a, button, input, [role="button"], [tabindex]')) {
      this.callbacks.onTopBarClicked?.();
    }
  };

  constructor(private readonly callbacks: StremioThemeSyncCallbacks = {}) {}

  mount(): void {
    window.addEventListener('resize', this.onWindowResize);
    window.addEventListener('hashchange', this.onHashChange);
    window.addEventListener('se:routechange', this.onHashChange);

    this.observer = new MutationObserver(() => {
      if (this.isApplying) return;
      this.scheduleSync();
    });
    if (document.documentElement) {
      this.observer.observe(document.documentElement, {
        attributes: true,
      });
    }
    if (document.body) {
      this.observer.observe(document.body, {
        attributes: true,
        childList: true,
      });
    }
    if (document.head) {
      this.observer.observe(document.head, {
        childList: true,
        subtree: true,
      });
    }
    this.syncNow();
  }

  getTopbarHeight(): number {
    return this.topbarHeightPx;
  }

  syncNow(): void {
    const topbar = this.findHorizontalNavBar();
    if (topbar !== this.observedTopbar) {
      this.detachTopbar();
      this.observedTopbar = topbar;
      if (topbar) {
        topbar.addEventListener('click', this.onTopBarClick, true);
        if (typeof ResizeObserver !== 'undefined') {
          this.topbarResizeObserver = new ResizeObserver(() => this.scheduleSync());
          this.topbarResizeObserver.observe(topbar);
        }
      }
    }

    let topHeight = 0;
    if (topbar && topbar.isConnected) {
      const rect = topbar.getBoundingClientRect();
      if (rect.height >= 40 && rect.height <= 120 && rect.top <= 16) {
        topHeight = Math.round(rect.bottom);
      }
    }
    this.topbarHeightPx = topHeight;

    const tokens = deriveStremioThemeTokens({
      canvasBg: sampleCanvasBackground(),
      primaryAccent: samplePrimaryAccent(),
      secondaryAccent: sampleSecondaryAccent(),
      fontFamily: sampleFontFamily(),
    });

    const sig = `${topHeight}|${tokens.bgCanvas}|${tokens.accent}|${tokens.toggleOn}|${tokens.fontFamily}`;
    if (sig === this.lastSig) return;
    this.lastSig = sig;

    this.isApplying = true;
    try {
      setOverlaySlotVar('--se-topbar-height', `${topHeight}px`);
      setOverlaySlotVar('--se-stremio-bg', tokens.bgCanvas);
      setOverlaySlotVar('--se-stremio-surface', tokens.bgSurface);
      setOverlaySlotVar('--se-stremio-control', tokens.bgControl);
      setOverlaySlotVar('--se-stremio-hover', tokens.bgHover);
      setOverlaySlotVar('--se-stremio-border', tokens.borderSubtle);
      setOverlaySlotVar('--se-stremio-accent', tokens.accent);
      setOverlaySlotVar('--se-stremio-accent-hover', tokens.accentHover);
      setOverlaySlotVar('--se-stremio-accent-soft', tokens.accentSoft);
      setOverlaySlotVar('--se-stremio-accent-ink', tokens.accentInk);
      setOverlaySlotVar('--se-stremio-toggle-on', tokens.toggleOn);
      setOverlaySlotVar('--se-stremio-toggle-knob', tokens.toggleKnobOn);
      setOverlaySlotVar('--se-stremio-font', tokens.fontFamily);
    } finally {
      this.isApplying = false;
    }

    this.callbacks.onMetricsChanged?.({ topbarHeightPx: topHeight, tokens });
  }

  private scheduleSync(): void {
    if (this.syncTimer !== null) return;
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.syncNow();
    }, 60);
  }

  private findHorizontalNavBar(): HTMLElement | null {
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>('[class*="horizontal-nav-bar"]'),
    );
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      if (rect.width >= 320 && rect.height >= 40 && rect.height <= 120 && rect.top <= 16) {
        return el;
      }
    }
    return null;
  }

  private detachTopbar(): void {
    if (this.observedTopbar) {
      this.observedTopbar.removeEventListener('click', this.onTopBarClick, true);
      this.observedTopbar = null;
    }
    if (this.topbarResizeObserver) {
      this.topbarResizeObserver.disconnect();
      this.topbarResizeObserver = null;
    }
  }

  dispose(): void {
    window.removeEventListener('resize', this.onWindowResize);
    window.removeEventListener('hashchange', this.onHashChange);
    window.removeEventListener('se:routechange', this.onHashChange);
    if (this.syncTimer !== null) {
      window.clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.observer?.disconnect();
    this.observer = null;
    this.detachTopbar();
    setOverlaySlotVar('--se-topbar-height', '0px');
  }
}
