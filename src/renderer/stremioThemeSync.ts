import {
  deriveStremioThemeTokens,
  extractColorFromCssBackground,
  isChromaticColor,
  parseCssColor,
  rgbToHex,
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

const BACKDROP_STYLE_ID = 'se-stremio-backdrop-passthrough';

function ensureBackdropPassthroughStyle(): void {
  if (document.getElementById(BACKDROP_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = BACKDROP_STYLE_ID;
  style.textContent = `
    [data-se-content-hidden="true"] > *:not([class*="background"]):not([class*="backdrop"]):not([class*="snow"]):not([class*="holiday"]):not([class*="christmas"]):not([class*="theme-bg"]):not([class*="decoration"]):not([class*="garland"]):not(canvas) {
      opacity: 0 !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function readRootCssVar(names: string[]): string | null {
  const roots: Element[] = [document.documentElement];
  if (document.body) roots.push(document.body);
  const appRoots = document.querySelectorAll<HTMLElement>(
    '#app, [class*="main-nav-bars-container"], [class*="route-container"], [class*="theme"]',
  );
  for (const el of Array.from(appRoots).slice(0, 4)) {
    roots.push(el);
  }

  for (const el of roots) {
    const cs = getComputedStyle(el);
    for (const name of names) {
      const val = cs.getPropertyValue(name).trim();
      if (val) return val;
    }
  }
  return null;
}

function readStremioThemeNameHint(): string | null {
  // 1. Check DOM classes/attributes on html, body, #app, and main-nav-bars
  const candidates: Array<Element | null> = [
    document.documentElement,
    document.body,
    document.querySelector('#app'),
    document.querySelector('[class*="main-nav-bars"]'),
  ];
  const knownKeywords = ['christmas', 'holiday', 'ocean', 'lime', 'vulcano', 'volcano', 'blueberry'];
  for (const el of candidates) {
    if (!el) continue;
    const attrHint =
      el.getAttribute('data-theme') ||
      el.getAttribute('data-stremio-theme') ||
      el.className?.toString() ||
      '';
    const lower = attrHint.toLowerCase();
    for (const kw of knownKeywords) {
      if (lower.includes(kw)) return kw;
    }
  }

  // 2. Check Stremio Web's profile settings in localStorage
  try {
    const raw = window.localStorage?.getItem('profile');
    if (raw) {
      const parsed = JSON.parse(raw) as {
        settings?: { theme?: string; interfaceTheme?: string };
      };
      const themeName = parsed?.settings?.theme || parsed?.settings?.interfaceTheme;
      if (typeof themeName === 'string' && themeName.trim()) {
        return themeName.trim();
      }
    }
  } catch {
    // Ignore storage access or JSON parse issues
  }

  // 3. Detect active visible seasonal Christmas decorations (lights/snow/tree elements in Stremio Web)
  const seasonalEls = document.querySelectorAll<HTMLElement>(
    '[class*="christmas"], [class*="holiday"], [class*="snow"], [class*="santa"], [class*="festive"]',
  );
  for (const el of Array.from(seasonalEls).slice(0, 6)) {
    const cs = getComputedStyle(el);
    if (cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.01) {
      return 'christmas';
    }
  }

  return null;
}

function sampleCanvasBackground(): string | null {
  const fromVar = readRootCssVar([
    '--primary-background-color',
    '--background-color',
    '--bg-primary',
    '--color-background',
  ]);
  if (fromVar && extractColorFromCssBackground(fromVar)) return fromVar;

  const selectors = [
    '[class*="main-nav-bars-container"]',
    '[class*="route-container"]',
    '[class*="route-content"]',
    '[class*="nav-content-container"]',
    '[class*="vertical-nav-bar"]',
    '[class*="horizontal-nav-bar"]',
    '#app',
    'body',
    'html',
  ];
  for (const sel of selectors) {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) continue;
    const cs = getComputedStyle(el);
    const fromBg = extractColorFromCssBackground(cs.backgroundColor);
    if (fromBg) return rgbToHex(fromBg);
    const fromGrad = extractColorFromCssBackground(cs.backgroundImage);
    if (fromGrad) return rgbToHex(fromGrad);

    const beforeCs = getComputedStyle(el, '::before');
    const fromBefore =
      extractColorFromCssBackground(beforeCs.backgroundColor) ??
      extractColorFromCssBackground(beforeCs.backgroundImage);
    if (fromBefore) return rgbToHex(fromBefore);
  }
  return null;
}

function sampleChromaticFromElement(el: Element | null): string | null {
  if (!el) return null;
  const cs = getComputedStyle(el);
  const candidates = [cs.color, cs.fill, cs.stroke, cs.backgroundColor];
  for (const c of candidates) {
    const parsed = parseCssColor(c);
    if (parsed && isChromaticColor(parsed)) return rgbToHex(parsed);
  }
  return null;
}

function findVisibleVerticalNavBar(): HTMLElement | null {
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>('[class*="vertical-nav-bar"]'),
  );
  for (const el of candidates) {
    if (!el.isConnected) continue;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width >= 44 && rect.height >= 160) {
      return el;
    }
  }
  return null;
}

function samplePrimaryAccent(): string | null {
  const fromVar = readRootCssVar([
    '--primary-accent-color',
    '--accent-color',
    '--color-accent',
    '--color-primary',
  ]);
  if (fromVar) {
    const parsed = parseCssColor(fromVar);
    if (parsed && isChromaticColor(parsed)) return rgbToHex(parsed);
  }

  // Sample Stremio's native active sidebar icon (ONLY while not overridden by our active view)
  const navBar = findVisibleVerticalNavBar();
  if (navBar && navBar.dataset.seNavOverride !== 'true') {
    const nativeButtons = Array.from(
      navBar.querySelectorAll<HTMLElement>('a:not([data-se-sidebar-btn]), button:not([data-se-sidebar-btn])'),
    );
    // Prioritize explicitly selected/active buttons first, then any chromatic icon in the sidebar
    const ordered = [
      ...nativeButtons.filter(
        (b) =>
          b.className.toLowerCase().includes('selected') ||
          b.className.toLowerCase().includes('active') ||
          b.getAttribute('aria-current') === 'page',
      ),
      ...nativeButtons,
    ];
    for (const btn of ordered) {
      const direct = sampleChromaticFromElement(btn);
      if (direct) return direct;
      const svg = btn.querySelector('svg');
      const fromSvg = sampleChromaticFromElement(svg);
      if (fromSvg) return fromSvg;
      const path = svg?.querySelector('path, circle, rect, polygon');
      const fromPath = sampleChromaticFromElement(path ?? null);
      if (fromPath) return fromPath;
    }
  }

  // Fallback: sample Stremio's primary Watch/accent pill buttons or active filter pill
  const accentEls = document.querySelectorAll<HTMLElement>(
    '[class*="watch-button"], [class*="primary-button"], [class*="action-button"], [class*="selected"][class*="pill"], [class*="checkbox"][class*="checked"]',
  );
  for (const el of Array.from(accentEls).slice(0, 6)) {
    if (el.closest('#se-enhanced-panel-host')) continue;
    const bg = parseCssColor(getComputedStyle(el).backgroundColor);
    if (bg && isChromaticColor(bg)) return rgbToHex(bg);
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
    if (parsed && isChromaticColor(parsed)) return rgbToHex(parsed);
  }

  // Sample live checked Stremio toggle switches (e.g. crimson-coral on Christmas theme)
  const toggles = document.querySelectorAll<HTMLElement>(
    '[class*="toggle"][class*="checked"], [class*="switch"][class*="checked"], [class*="toggle-container"][class*="checked"]',
  );
  for (const el of Array.from(toggles).slice(0, 6)) {
    if (el.closest('#se-enhanced-panel-host')) continue;
    const bg = parseCssColor(getComputedStyle(el).backgroundColor);
    if (bg && isChromaticColor(bg)) return rgbToHex(bg);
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
 * Live-synchronizes Stremio Web's active theme palette, top horizontal navigation bar
 * geometry, and transparent background passthrough so our Shadow DOM views naturally
 * sit directly on top of Stremio's own live themed background (including gradients,
 * snowflakes, seasonal illustrations, or custom CSS themes).
 */
export class StremioThemeSync {
  private observer: MutationObserver | null = null;
  private topbarResizeObserver: ResizeObserver | null = null;
  private observedTopbar: HTMLElement | null = null;
  private hiddenContentEl: HTMLElement | null = null;
  private workspaceOverlayActive = false;
  private syncTimer: number | null = null;
  private isApplying = false;
  private lastSig = '';
  private topbarHeightPx = 0;

  // Cache last known live Stremio colors sampled BEFORE our overlay neutralized native active icons
  private cachedCanvasBg: string | null = null;
  private cachedPrimaryAccent: string | null = null;
  private cachedSecondaryAccent: string | null = null;
  // Baseline colors sampled when NO custom user theme is active, so disabling a theme while inside
  // our Settings overlay immediately restores Stremio's exact original colors.
  private nativeBaselineBg: string | null = null;
  private nativeBaselineAccent: string | null = null;
  private nativeBaselineSecondary: string | null = null;
  private lastThemeNameHint: string | null = null;
  private lastCustomThemeId: string | null = null;
  private rafRefreshId: number | null = null;

  private readonly onWindowResize = () => this.scheduleSync();
  private readonly onHashChange = () => this.scheduleSync();
  private readonly onThemeChange = () => this.refreshTheme();
  private readonly onTopBarClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('a, button, input, [role="button"], [tabindex]')) {
      this.callbacks.onTopBarClicked?.();
    }
  };

  constructor(private readonly callbacks: StremioThemeSyncCallbacks = {}) {}

  mount(): void {
    ensureBackdropPassthroughStyle();
    window.addEventListener('resize', this.onWindowResize);
    window.addEventListener('hashchange', this.onHashChange);
    window.addEventListener('se:routechange', this.onHashChange);
    window.addEventListener('se:themechange', this.onThemeChange);

    this.observer = new MutationObserver((mutations) => {
      if (this.isApplying) return;
      const relevant = mutations.some((m) => {
        const t = m.target instanceof HTMLElement ? m.target : m.target.parentElement;
        if (!t) return true;
        if (t.id?.startsWith('se-') || t.id?.startsWith('stremio-enhanced-')) return false;
        if (t.closest('[id^="se-"], [id^="stremio-enhanced-"], [data-se-sidebar-btn]')) return false;
        return true;
      });
      if (relevant) this.scheduleSync();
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
        subtree: true,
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

  /**
   * Hides ONLY Stremio's inner route content (keeping Stremio's live themed background,
   * seasonal animations/illustrations, top bar, and left sidebar 100% visible) so our
   * workspace can be fully transparent and inherit the app's real background naturally.
   * Returns `true` when transparent passthrough succeeded, or `false` if opaque fallback is needed.
   */
  setWorkspaceOverlayActive(active: boolean): boolean {
    this.workspaceOverlayActive = active;
    ensureBackdropPassthroughStyle();

    if (!active) {
      this.clearHiddenContentTarget();
      return false;
    }

    const target = this.findStremioContentTarget();
    if (!target) {
      this.clearHiddenContentTarget();
      return false;
    }

    if (this.hiddenContentEl && this.hiddenContentEl !== target) {
      this.clearHiddenContentTarget();
    }
    this.isApplying = true;
    try {
      target.setAttribute('data-se-content-hidden', 'true');
      this.hiddenContentEl = target;
    } finally {
      this.observer?.takeRecords();
      this.isApplying = false;
    }
    return true;
  }

  private clearHiddenContentTarget(): void {
    this.isApplying = true;
    try {
      if (this.hiddenContentEl) {
        this.hiddenContentEl.removeAttribute('data-se-content-hidden');
        this.hiddenContentEl = null;
      }
      for (const el of Array.from(document.querySelectorAll('[data-se-content-hidden]'))) {
        el.removeAttribute('data-se-content-hidden');
      }
    } finally {
      this.observer?.takeRecords();
      this.isApplying = false;
    }
  }

  private findStremioContentTarget(): HTMLElement | null {
    const isSafeContentContainer = (el: HTMLElement): boolean => {
      if (!el.isConnected) return false;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none') return false;
      // NEVER hide a container that wraps Stremio's own top bar or left sidebar
      if (el.querySelector('[class*="vertical-nav-bar"], [class*="horizontal-nav-bar"]')) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width >= 300 && rect.height >= 200;
    };

    // 1. Official Stremio Web v5 MainNavBars / route content wrappers (scan ALL candidates, not just first)
    const directSelectors = [
      '[class*="nav-content-container"]',
      '[class*="route-content"]',
      '[class*="main-content"]',
    ];
    for (const sel of directSelectors) {
      const candidates = Array.from(document.querySelectorAll<HTMLElement>(sel));
      for (const el of candidates) {
        if (isSafeContentContainer(el)) {
          return el;
        }
      }
    }

    // 2. Fallback: find the primary visible content sibling of Stremio's visible vertical nav bar
    // (including full-bleed containers that extend under the transparent sidebar/top bar)
    const navBar = findVisibleVerticalNavBar();
    if (navBar && navBar.parentElement) {
      for (const child of Array.from(navBar.parentElement.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (child === navBar) continue;
        if (child.id === 'se-enhanced-panel-host') continue;
        const cls = child.className.toLowerCase();
        if (
          cls.includes('horizontal-nav-bar') ||
          cls.includes('vertical-nav-bar') ||
          cls.includes('background') ||
          cls.includes('backdrop') ||
          cls.includes('snow') ||
          cls.includes('holiday') ||
          cls.includes('christmas') ||
          cls.includes('decoration') ||
          cls.includes('garland')
        ) {
          continue;
        }
        if (isSafeContentContainer(child)) {
          return child;
        }
      }
    }

    return null;
  }

  refreshTheme(): void {
    this.cachedCanvasBg = null;
    this.cachedPrimaryAccent = null;
    this.cachedSecondaryAccent = null;
    this.lastSig = '';
    this.syncNow();
    if (this.rafRefreshId !== null) {
      window.cancelAnimationFrame(this.rafRefreshId);
    }
    this.rafRefreshId = window.requestAnimationFrame(() => {
      this.rafRefreshId = null;
      this.lastSig = '';
      this.syncNow();
    });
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

    // Re-attach content hiding if Stremio's React router re-mounted nav-content-container
    if (this.workspaceOverlayActive && (!this.hiddenContentEl || !this.hiddenContentEl.isConnected)) {
      this.setWorkspaceOverlayActive(true);
    }

    let topHeight = 0;
    if (topbar && topbar.isConnected) {
      const rect = topbar.getBoundingClientRect();
      if (rect.height >= 40 && rect.height <= 120 && rect.top <= 16) {
        topHeight = Math.round(rect.bottom);
      }
    }
    this.topbarHeightPx = topHeight;

    const customThemeEl = document.getElementById('se-active-theme-style');
    const activeCustomThemeId = customThemeEl?.getAttribute('data-se-theme-id') || null;
    const liveBg = sampleCanvasBackground();
    const liveAccent = samplePrimaryAccent();
    const liveSecondary = sampleSecondaryAccent();
    const themeNameHint = readStremioThemeNameHint();

    // If Stremio or our custom theme changed, clear stale cached accents immediately
    if (
      activeCustomThemeId !== this.lastCustomThemeId ||
      (liveBg && this.cachedCanvasBg && liveBg !== this.cachedCanvasBg) ||
      themeNameHint !== this.lastThemeNameHint
    ) {
      this.cachedCanvasBg = null;
      this.cachedPrimaryAccent = null;
      this.cachedSecondaryAccent = null;
      this.lastThemeNameHint = themeNameHint;
      this.lastCustomThemeId = activeCustomThemeId;
    }

    if (!activeCustomThemeId) {
      if (liveBg) this.nativeBaselineBg = liveBg;
      if (liveAccent) this.nativeBaselineAccent = liveAccent;
      if (liveSecondary) this.nativeBaselineSecondary = liveSecondary;
    }

    if (liveBg) this.cachedCanvasBg = liveBg;
    if (liveAccent) this.cachedPrimaryAccent = liveAccent;
    if (liveSecondary) this.cachedSecondaryAccent = liveSecondary;

    const effectiveBg =
      liveBg ?? this.cachedCanvasBg ?? (!activeCustomThemeId ? this.nativeBaselineBg : null);
    const effectiveAccent =
      liveAccent ??
      this.cachedPrimaryAccent ??
      (!activeCustomThemeId ? this.nativeBaselineAccent : null);
    const effectiveSecondary =
      liveSecondary ??
      this.cachedSecondaryAccent ??
      (!activeCustomThemeId ? this.nativeBaselineSecondary : null);

    const tokens = deriveStremioThemeTokens({
      canvasBg: effectiveBg,
      primaryAccent: effectiveAccent,
      secondaryAccent: effectiveSecondary,
      fontFamily: sampleFontFamily(),
      themeNameHint: activeCustomThemeId ? null : themeNameHint,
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
      this.observer?.takeRecords();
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
    this.clearHiddenContentTarget();
    window.removeEventListener('resize', this.onWindowResize);
    window.removeEventListener('hashchange', this.onHashChange);
    window.removeEventListener('se:routechange', this.onHashChange);
    window.removeEventListener('se:themechange', this.onThemeChange);
    if (this.rafRefreshId !== null) {
      window.cancelAnimationFrame(this.rafRefreshId);
      this.rafRefreshId = null;
    }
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
