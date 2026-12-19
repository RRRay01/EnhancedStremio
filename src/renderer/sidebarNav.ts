import { setOverlaySlotVar } from './uiTheme';

export type SidebarViewId = 'offline' | 'party' | 'settings';

export interface SidebarNavCallbacks {
  onSelectView: (view: SidebarViewId) => void;
  onNativeRouteClicked: () => void;
  onSidebarMetricsChanged?: (metrics: { mounted: boolean; widthPx: number }) => void;
}

const STYLE_ELEMENT_ID = 'se-native-sidebar-styles';

/**
 * Dual outline + filled icon sets matching Stremio Web v5's native sidebar behavior:
 * inactive items render thin outline strokes; active items switch to solid filled icons
 * tinted with Stremio's live primary accent color (no box highlight or left bar).
 */
const SIDEBAR_ICONS_OUTLINE: Record<SidebarViewId, string> = {
  offline:
    '<svg class="se-sb-svg se-sb-svg-outline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  party:
    '<svg class="se-sb-svg se-sb-svg-outline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  settings:
    '<svg class="se-sb-svg se-sb-svg-outline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/></svg>',
};

const SIDEBAR_ICONS_FILLED: Record<SidebarViewId, string> = {
  offline:
    '<svg class="se-sb-svg se-sb-svg-filled" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  party:
    '<svg class="se-sb-svg se-sb-svg-filled" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="7" r="4"/><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2h14z"/><path d="M16.5 3.2a3.5 3.5 0 0 1 0 6.8 5.2 5.2 0 0 0 0-6.8z"/><path d="M18.2 14.3a5.1 5.1 0 0 1 3.8 4.9V21h-4v-2c0-1.9-.7-3.6-1.8-4.9.6.1 1.3.2 2 .2z"/></svg>',
  settings:
    '<svg class="se-sb-svg se-sb-svg-filled" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><circle cx="4" cy="12" r="2.2" fill="currentColor"/><circle cx="12" cy="10" r="2.2" fill="currentColor"/><circle cx="20" cy="14" r="2.2" fill="currentColor"/></svg>',
};

const SIDEBAR_LABELS: Record<SidebarViewId, string> = {
  offline: 'Offline',
  party: 'Party',
  settings: 'Enhanced',
};

function ensureSidebarStyles(): void {
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
    /* Preserve Stremio's native cloned nav button geometry, rounded hover card, and spacing */
    [data-se-sidebar-btn] {
      position: relative !important;
      appearance: none;
      border: none;
      background: transparent;
      cursor: pointer;
      user-select: none;
      text-decoration: none;
      outline: none;
      font-family: inherit;
    }
    [data-se-sidebar-btn]:focus-visible {
      outline: 2px solid var(--se-stremio-accent, #f3c969) !important;
      outline-offset: -2px;
    }
    [data-se-sidebar-btn] .se-sb-icon-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      flex-shrink: 0;
    }
    [data-se-sidebar-btn] .se-sb-svg {
      width: 22px;
      height: 22px;
      transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), color 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 150ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    [data-se-sidebar-btn] .se-sb-svg-outline {
      display: block;
      opacity: 0.7;
    }
    [data-se-sidebar-btn] .se-sb-svg-filled {
      display: none;
    }
    [data-se-sidebar-btn]:hover .se-sb-svg-outline {
      opacity: 1;
    }
    /* Match Stremio Web v5 native active state: accent-colored filled icon ONLY (no box, no left bar) */
    [data-se-sidebar-btn][data-se-active="true"] .se-sb-svg-outline {
      display: none;
    }
    [data-se-sidebar-btn][data-se-active="true"] .se-sb-svg-filled {
      display: block;
      opacity: 1;
      color: var(--se-stremio-accent, #f3c969) !important;
    }
    /* Keep hover labels crisp and untruncated (e.g. "Enhanced" never clips to "Enhanc...") */
    [data-se-sidebar-btn] [data-se-sb-label] {
      max-width: 100%;
      white-space: nowrap;
      overflow: visible;
      text-overflow: clip;
      font-size: 11px;
      line-height: 1.2;
    }
    [data-se-sidebar-btn] .se-sb-badge {
      position: absolute;
      top: -5px;
      right: -8px;
      min-width: 16px;
      height: 16px;
      padding: 0 4px;
      border-radius: 999px;
      background: var(--se-stremio-accent, #f3c969);
      color: var(--se-stremio-accent-ink, #141414);
      font-family: 'JetBrains Mono', ui-monospace, monospace;
      font-size: 10px;
      font-weight: 700;
      line-height: 16px;
      text-align: center;
      font-variant-numeric: tabular-nums;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
      pointer-events: none;
      display: none;
    }
    [data-se-sidebar-btn] .se-sb-badge.visible {
      display: inline-block;
    }
    [data-se-sidebar-btn] .se-sb-badge.live {
      background: #22c55e;
      color: #07130b;
    }
    [data-se-sidebar-btn] .se-sb-badge.connecting {
      background: var(--se-stremio-accent, #f3c969);
      color: var(--se-stremio-accent-ink, #141414);
    }
    /* While an Enhanced full-page view is active, neutralize Stremio's native selected accent icon */
    [data-se-nav-override="true"] a[class*="selected"]:not([data-se-sidebar-btn]),
    [data-se-nav-override="true"] button[class*="selected"]:not([data-se-sidebar-btn]) {
      color: rgba(255, 255, 255, 0.56) !important;
    }
    [data-se-nav-override="true"] a[class*="selected"]:not([data-se-sidebar-btn]) svg,
    [data-se-nav-override="true"] button[class*="selected"]:not([data-se-sidebar-btn]) svg {
      filter: grayscale(1) brightness(0.75);
      opacity: 0.65;
    }
    /* Native-replica fallback if Stremio Web changes its CSS module class names */
    [data-se-sidebar-btn].se-sb-fallback {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      width: 58px;
      height: 58px;
      margin: 4px auto;
      padding: 6px 4px;
      border-radius: 12px;
      color: rgba(255, 255, 255, 0.72);
      transition: background 140ms ease, color 140ms ease;
    }
    [data-se-sidebar-btn].se-sb-fallback [data-se-sb-label] {
      opacity: 0;
      height: 0;
      overflow: hidden;
      transition: opacity 140ms ease;
    }
    [data-se-sidebar-btn].se-sb-fallback:hover {
      color: #ffffff;
      background: rgba(255, 255, 255, 0.08);
    }
    [data-se-sidebar-btn].se-sb-fallback:hover [data-se-sb-label] {
      opacity: 1;
      height: auto;
      overflow: visible;
    }
  `;
  document.head?.appendChild(style);
}

/**
 * Injects native-styled navigation buttons into Stremio Web's left vertical sidebar:
 * - **Offline** right below **Library**
 * - **Party** right below **Offline**
 * - **Enhanced** right below **Settings** (bottom of the rail)
 *
 * Clones Stremio's own live CSS module classes from the native Library nav item so
 * rounded hover cards, spacing, icon alignment, and custom themes match Stremio 1:1.
 */
export class SidebarNavInjector {
  private observer: MutationObserver | null = null;
  private ensureTimer: number | null = null;
  private hideMetricsRaf: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observedNavEl: HTMLElement | null = null;
  private isInjecting = false;
  private lastTemplate: { btnClass: string; labelClass: string; iconClass: string } | null = null;

  private activeView: SidebarViewId | null = null;
  private activeDownloadsCount = 0;
  private partyStatus: 'idle' | 'connecting' | 'connected' | 'error' = 'idle';
  private partyMembersCount = 0;

  private isMountedInBar = false;
  private sidebarWidthPx = 0;

  private readonly buttons = new Map<SidebarViewId, HTMLButtonElement>();
  private readonly onHashChange = () => {
    this.ensureInjected();
    this.scheduleEnsure();
  };
  private readonly onWindowResize = () => this.measureSidebar();

  private readonly onNativeNavClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('[data-se-sidebar-btn]')) return;
    const navLink = target.closest('a, [role="button"], button');
    if (navLink && this.activeView !== null) {
      this.callbacks.onNativeRouteClicked();
    }
  };

  constructor(private readonly callbacks: SidebarNavCallbacks) {}

  mount(): void {
    ensureSidebarStyles();
    window.addEventListener('hashchange', this.onHashChange);
    window.addEventListener('popstate', this.onHashChange);
    window.addEventListener('se:routechange', this.onHashChange);
    window.addEventListener('resize', this.onWindowResize);

    this.observer = new MutationObserver((mutations) => {
      if (this.isInjecting) return;
      // Avoid doing DOM scans on every subtitle cue/scrubber mutation while in #/player/
      if ((window.location.hash || '').startsWith('#/player/')) {
        if (this.observedNavEl && !this.observedNavEl.isConnected) {
          this.ensureInjected();
        }
        return;
      }

      let navBarAdded = false;
      const relevant = mutations.some((m) => {
        const targetEl = m.target instanceof HTMLElement ? m.target : m.target.parentElement;
        if (targetEl?.closest('[data-se-sidebar-btn]')) return false;
        if (m.type === 'childList') {
          const added = Array.from(m.addedNodes);
          const removed = Array.from(m.removedNodes);
          const nodes = [...added, ...removed];
          if (
            nodes.length > 0 &&
            nodes.every((n) => n instanceof HTMLElement && n.hasAttribute('data-se-sidebar-btn'))
          ) {
            return false;
          }
          for (const n of added) {
            if (
              n instanceof HTMLElement &&
              (n.className?.includes?.('vertical-nav-bar') ||
                Boolean(n.querySelector?.('[class*="vertical-nav-bar"]')))
            ) {
              navBarAdded = true;
            }
          }
        }
        return true;
      });
      if (!relevant) return;

      // Re-inject synchronously inside the MutationObserver microtask (before browser paint)
      // whenever Stremio swaps/remounts its vertical nav bar on route switches, eliminating flicker.
      const hadNavDisposed = Boolean(this.observedNavEl && !this.observedNavEl.isConnected);
      const buttonsDetached =
        Boolean(this.observedNavEl?.isConnected) &&
        (this.buttons.size < 3 || Array.from(this.buttons.values()).some((b) => !b.isConnected));

      if (navBarAdded || hadNavDisposed || buttonsDetached) {
        this.ensureInjected();
      } else {
        this.scheduleEnsure();
      }
    });

    if (document.body) {
      this.observer.observe(document.body, { childList: true, subtree: true });
    }
    this.ensureInjected();
  }

  setActiveView(view: SidebarViewId | null): void {
    this.activeView = view;
    this.syncButtonStates();
  }

  setActiveDownloadsCount(count: number): void {
    const next = Math.max(0, Math.floor(count));
    if (next === this.activeDownloadsCount) return;
    this.activeDownloadsCount = next;
    this.syncButtonStates();
  }

  setWatchPartyInfo(
    status: 'idle' | 'connecting' | 'connected' | 'error',
    membersCount: number,
  ): void {
    if (status === this.partyStatus && membersCount === this.partyMembersCount) return;
    this.partyStatus = status;
    this.partyMembersCount = membersCount;
    this.syncButtonStates();
  }

  getMetrics(): { mounted: boolean; widthPx: number } {
    return { mounted: this.isMountedInBar, widthPx: this.sidebarWidthPx };
  }

  private scheduleEnsure(): void {
    if (this.ensureTimer !== null) return;
    this.ensureTimer = window.requestAnimationFrame(() => {
      this.ensureTimer = null;
      this.ensureInjected();
    });
  }

  private findVerticalNavBar(): HTMLElement | null {
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>('[class*="vertical-nav-bar"]'),
    );
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      if (rect.width >= 44 && rect.height >= 160) {
        return el;
      }
    }
    // Fallback for newly-mounted nav bars right before first layout pass
    for (const el of candidates) {
      if (el.isConnected && el.querySelector('a[href^="#/library"], a[href^="#/settings"]')) {
        return el;
      }
    }
    const libLink = document.querySelector<HTMLElement>('a[href="#/library"], a[href^="#/library?"]');
    if (libLink && libLink.parentElement) {
      const parent = libLink.parentElement;
      const rect = parent.getBoundingClientRect();
      if (rect.left <= 20 && rect.width >= 44 && rect.width <= 260 && rect.height >= 160) {
        return parent;
      }
    }
    return null;
  }

  private findNativeNavItem(
    navBar: HTMLElement,
    hrefPrefix: string,
    labelMatch: RegExp,
  ): HTMLElement | null {
    const children = Array.from(navBar.children).filter(
      (el): el is HTMLElement =>
        el instanceof HTMLElement && !el.hasAttribute('data-se-sidebar-btn'),
    );
    for (const el of children) {
      const href =
        el.getAttribute('href') ||
        el.querySelector<HTMLAnchorElement>('a[href]')?.getAttribute('href') ||
        '';
      if (href.startsWith(hrefPrefix)) return el;
    }
    for (const el of children) {
      const title = (el.getAttribute('title') || el.textContent || '').trim();
      if (labelMatch.test(title)) return el;
    }
    return null;
  }

  private extractTemplateClasses(sampleItem: HTMLElement | null): {
    btnClass: string;
    labelClass: string;
    iconClass: string;
  } {
    if (!sampleItem) {
      return { btnClass: 'se-sb-fallback', labelClass: '', iconClass: '' };
    }
    const cleanBtnClasses = Array.from(sampleItem.classList)
      .filter((c) => !/selected|active/i.test(c))
      .join(' ');
    const labelEl = sampleItem.querySelector<HTMLElement>('[class*="label"]');
    const cleanLabelClasses = labelEl
      ? Array.from(labelEl.classList)
          .filter((c) => !/selected|active/i.test(c))
          .join(' ')
      : '';
    const iconEl = sampleItem.querySelector<HTMLElement>('[class*="icon"]');
    const cleanIconClasses = iconEl
      ? Array.from(iconEl.classList)
          .filter((c) => !/selected|active/i.test(c))
          .join(' ')
      : '';
    return {
      btnClass: cleanBtnClasses || 'se-sb-fallback',
      labelClass: cleanLabelClasses,
      iconClass: cleanIconClasses,
    };
  }

  private buildSidebarButton(
    id: SidebarViewId,
    template: { btnClass: string; labelClass: string; iconClass: string },
  ): HTMLButtonElement {
    const existing = this.buttons.get(id);
    if (existing) {
      existing.className = template.btnClass;
      const iconWrap = existing.querySelector<HTMLElement>('.se-sb-icon-wrap');
      if (iconWrap) {
        iconWrap.className = template.iconClass
          ? `se-sb-icon-wrap ${template.iconClass}`
          : 'se-sb-icon-wrap';
      }
      const lbl = existing.querySelector<HTMLElement>('[data-se-sb-label]');
      if (lbl) lbl.className = template.labelClass;
      return existing;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.seSidebarBtn = id;
    btn.title = SIDEBAR_LABELS[id];
    btn.setAttribute('aria-label', SIDEBAR_LABELS[id]);
    btn.className = template.btnClass;
    const iconWrapClass = template.iconClass
      ? `se-sb-icon-wrap ${template.iconClass}`
      : 'se-sb-icon-wrap';
    btn.innerHTML = `
      <span class="${iconWrapClass}">
        ${SIDEBAR_ICONS_OUTLINE[id]}
        ${SIDEBAR_ICONS_FILLED[id]}
        <span class="se-sb-badge" data-se-sb-badge></span>
      </span>
      <div ${template.labelClass ? `class="${template.labelClass}"` : ''} data-se-sb-label>${SIDEBAR_LABELS[id]}</div>
    `;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onSelectView(id);
    });
    this.buttons.set(id, btn);
    return btn;
  }

  private ensureInjected(): void {
    if (this.isInjecting) return;
    this.isInjecting = true;
    try {
      const navBar = this.findVerticalNavBar();
      if (!navBar) {
        this.detachObservedNav();
        // Defer clearing sidebar metrics by one animation frame so transient React
        // route-switch unmount/remount never causes a 1-frame layout jump.
        if (this.hideMetricsRaf === null) {
          this.hideMetricsRaf = window.requestAnimationFrame(() => {
            this.hideMetricsRaf = null;
            if (!this.observedNavEl || !this.observedNavEl.isConnected) {
              this.updateMetrics(false, 0);
            }
          });
        }
        return;
      }

      if (this.hideMetricsRaf !== null) {
        window.cancelAnimationFrame(this.hideMetricsRaf);
        this.hideMetricsRaf = null;
      }

      if (this.observedNavEl !== navBar) {
        this.detachObservedNav();
        this.observedNavEl = navBar;
        navBar.addEventListener('click', this.onNativeNavClick, true);
        if (typeof ResizeObserver !== 'undefined') {
          this.resizeObserver = new ResizeObserver(() => this.measureSidebar());
          this.resizeObserver.observe(navBar);
        }
      }

      const libraryItem = this.findNativeNavItem(navBar, '#/library', /^library$/i);
      const settingsItem = this.findNativeNavItem(navBar, '#/settings', /^settings$/i);
      const fallbackSample =
        libraryItem ??
        settingsItem ??
        Array.from(navBar.children).find(
          (el): el is HTMLElement =>
            el instanceof HTMLElement && !el.hasAttribute('data-se-sidebar-btn'),
        ) ??
        null;
      const template = fallbackSample
        ? this.extractTemplateClasses(fallbackSample)
        : (this.lastTemplate ?? { btnClass: 'se-sb-fallback', labelClass: '', iconClass: '' });
      if (fallbackSample && template.btnClass !== 'se-sb-fallback') {
        this.lastTemplate = template;
      }

      const offlineBtn = this.buildSidebarButton('offline', template);
      const partyBtn = this.buildSidebarButton('party', template);
      const enhancedBtn = this.buildSidebarButton('settings', template);

      if (libraryItem && libraryItem.parentElement === navBar) {
        if (libraryItem.nextElementSibling !== offlineBtn) {
          libraryItem.insertAdjacentElement('afterend', offlineBtn);
        }
      } else if (offlineBtn.parentElement !== navBar) {
        navBar.appendChild(offlineBtn);
      }

      if (offlineBtn.nextElementSibling !== partyBtn) {
        offlineBtn.insertAdjacentElement('afterend', partyBtn);
      }

      if (settingsItem && settingsItem.parentElement === navBar) {
        if (settingsItem.nextElementSibling !== enhancedBtn) {
          settingsItem.insertAdjacentElement('afterend', enhancedBtn);
        }
      } else if (enhancedBtn.parentElement !== navBar || navBar.lastElementChild !== enhancedBtn) {
        navBar.appendChild(enhancedBtn);
      }

      this.syncButtonStates();
      this.measureSidebar();
    } finally {
      this.observer?.takeRecords();
      this.isInjecting = false;
    }
  }

  private syncButtonStates(): void {
    if (this.observedNavEl) {
      if (this.activeView !== null) {
        this.observedNavEl.setAttribute('data-se-nav-override', 'true');
      } else {
        this.observedNavEl.removeAttribute('data-se-nav-override');
      }
    }

    for (const [id, btn] of this.buttons.entries()) {
      const isActive = this.activeView === id;
      btn.setAttribute('data-se-active', isActive ? 'true' : 'false');
      btn.setAttribute('aria-current', isActive ? 'page' : 'false');

      const badge = btn.querySelector<HTMLElement>('[data-se-sb-badge]');
      if (!badge) continue;

      if (id === 'offline') {
        if (this.activeDownloadsCount > 0) {
          badge.textContent = String(this.activeDownloadsCount);
          badge.className = 'se-sb-badge visible';
        } else {
          badge.textContent = '';
          badge.className = 'se-sb-badge';
        }
      } else if (id === 'party') {
        if (this.partyStatus === 'connected') {
          badge.textContent = String(Math.max(1, this.partyMembersCount));
          badge.className = 'se-sb-badge visible live';
        } else if (this.partyStatus === 'connecting') {
          badge.textContent = '…';
          badge.className = 'se-sb-badge visible connecting';
        } else {
          badge.textContent = '';
          badge.className = 'se-sb-badge';
        }
      } else {
        badge.textContent = '';
        badge.className = 'se-sb-badge';
      }
    }
  }

  private measureSidebar(): void {
    if (!this.observedNavEl || !this.observedNavEl.isConnected) {
      this.updateMetrics(false, 0);
      return;
    }
    const rect = this.observedNavEl.getBoundingClientRect();
    const visible = rect.width >= 44 && rect.height >= 160;
    this.updateMetrics(visible, visible ? Math.round(rect.right) : 0);
  }

  private updateMetrics(mounted: boolean, widthPx: number): void {
    if (mounted === this.isMountedInBar && widthPx === this.sidebarWidthPx) return;
    this.isMountedInBar = mounted;
    this.sidebarWidthPx = widthPx;
    setOverlaySlotVar('--se-sidebar-width', `${widthPx}px`);
    this.callbacks.onSidebarMetricsChanged?.({ mounted, widthPx });
  }

  private detachObservedNav(): void {
    if (this.observedNavEl) {
      this.observedNavEl.removeEventListener('click', this.onNativeNavClick, true);
      this.observedNavEl.removeAttribute('data-se-nav-override');
      this.observedNavEl = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  dispose(): void {
    window.removeEventListener('hashchange', this.onHashChange);
    window.removeEventListener('popstate', this.onHashChange);
    window.removeEventListener('se:routechange', this.onHashChange);
    window.removeEventListener('resize', this.onWindowResize);
    if (this.ensureTimer !== null) {
      window.cancelAnimationFrame(this.ensureTimer);
      this.ensureTimer = null;
    }
    if (this.hideMetricsRaf !== null) {
      window.cancelAnimationFrame(this.hideMetricsRaf);
      this.hideMetricsRaf = null;
    }
    this.observer?.disconnect();
    this.observer = null;
    this.detachObservedNav();
    for (const btn of this.buttons.values()) {
      btn.remove();
    }
    this.buttons.clear();
    setOverlaySlotVar('--se-sidebar-width', '0px');
  }
}
