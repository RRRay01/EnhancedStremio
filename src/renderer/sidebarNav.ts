import { setOverlaySlotVar } from './uiTheme';

export type SidebarViewId = 'offline' | 'party' | 'settings';

export interface SidebarNavCallbacks {
  onSelectView: (view: SidebarViewId) => void;
  onNativeRouteClicked: () => void;
  onSidebarMetricsChanged?: (metrics: { mounted: boolean; widthPx: number }) => void;
}

const STYLE_ELEMENT_ID = 'se-native-sidebar-styles';

const SIDEBAR_ICONS: Record<SidebarViewId, string> = {
  offline:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  party:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  settings:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/></svg>',
};

const SIDEBAR_LABELS: Record<SidebarViewId, string> = {
  offline: 'Offline',
  party: 'Party',
  settings: 'Enhanced',
};

const SIDEBAR_TITLES: Record<SidebarViewId, string> = {
  offline: 'Offline Library & Downloads',
  party: 'Watch Party',
  settings: 'Stremio Enhanced Settings (Ctrl+Shift+E)',
};

function ensureSidebarStyles(): void {
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
    [data-se-sidebar-btn] {
      position: relative !important;
      appearance: none;
      border: none;
      border-radius: 0 !important;
      box-shadow: none;
      background: transparent;
      cursor: pointer;
      user-select: none;
      text-decoration: none;
      outline: none;
    }
    [data-se-sidebar-btn]:focus-visible {
      outline: 2px solid #f59e0b !important;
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
    [data-se-sidebar-btn] .se-sb-icon-wrap svg {
      width: 22px;
      height: 22px;
      opacity: 0.72;
      transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), color 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 150ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    [data-se-sidebar-btn]:hover .se-sb-icon-wrap svg,
    [data-se-sidebar-btn][data-se-active="true"] .se-sb-icon-wrap svg {
      opacity: 1;
    }
    [data-se-sidebar-btn][data-se-active="true"] {
      color: #ffffff !important;
      background: rgba(245, 158, 11, 0.12) !important;
    }
    [data-se-sidebar-btn][data-se-active="true"] .se-sb-icon-wrap svg {
      color: #f59e0b;
    }
    [data-se-sidebar-btn][data-se-active="true"]::before {
      content: '';
      position: absolute;
      left: 0;
      top: 18%;
      bottom: 18%;
      width: 3px;
      border-radius: 0 3px 3px 0;
      background: #f59e0b;
    }
    [data-se-sidebar-btn] .se-sb-badge {
      position: absolute;
      top: -5px;
      right: -8px;
      min-width: 16px;
      height: 16px;
      padding: 0 4px;
      border-radius: 999px;
      background: #f59e0b;
      color: #111318;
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
      background: #f59e0b;
      color: #111318;
    }
    /* When an Enhanced full-page view is active, dim Stremio's selected native tab indicator */
    [data-se-nav-override="true"] a[class*="selected"],
    [data-se-nav-override="true"] button[class*="selected"] {
      opacity: 0.62;
    }
    /* Fallback styling if Stremio's nav classes ever change */
    [data-se-sidebar-btn].se-sb-fallback {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 5px;
      width: 100%;
      min-height: 62px;
      padding: 10px 6px;
      color: rgba(255, 255, 255, 0.72);
      font-size: 11px;
      font-weight: 600;
      font-family: 'Plus Jakarta Sans', system-ui, sans-serif;
    }
    [data-se-sidebar-btn].se-sb-fallback:hover {
      color: #ffffff;
      background: rgba(255, 255, 255, 0.06);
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
 * spacing, icon alignment, hover feel, and custom themes match 1:1.
 */
export class SidebarNavInjector {
  private observer: MutationObserver | null = null;
  private ensureTimer: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private observedNavEl: HTMLElement | null = null;

  private activeView: SidebarViewId | null = null;
  private activeDownloadsCount = 0;
  private partyStatus: 'idle' | 'connecting' | 'connected' | 'error' = 'idle';
  private partyMembersCount = 0;

  private isMountedInBar = false;
  private sidebarWidthPx = 0;

  private readonly buttons = new Map<SidebarViewId, HTMLButtonElement>();
  private readonly onHashChange = () => this.scheduleEnsure();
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
      const relevant = mutations.some((m) => {
        const targetEl = m.target instanceof HTMLElement ? m.target : m.target.parentElement;
        if (targetEl?.closest('[data-se-sidebar-btn]')) return false;
        if (m.type === 'childList') {
          const nodes = [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)];
          if (
            nodes.length > 0 &&
            nodes.every((n) => n instanceof HTMLElement && n.hasAttribute('data-se-sidebar-btn'))
          ) {
            return false;
          }
        }
        return true;
      });
      if (relevant) this.scheduleEnsure();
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
    this.ensureTimer = window.setTimeout(() => {
      this.ensureTimer = null;
      this.ensureInjected();
    }, 120);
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
    // Fallback: locate via Stremio's native Library link inside a left-side vertical nav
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
  } {
    if (!sampleItem) {
      return { btnClass: 'se-sb-fallback', labelClass: '' };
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
    return {
      btnClass: cleanBtnClasses || 'se-sb-fallback',
      labelClass: cleanLabelClasses,
    };
  }

  private buildSidebarButton(
    id: SidebarViewId,
    template: { btnClass: string; labelClass: string },
  ): HTMLButtonElement {
    const existing = this.buttons.get(id);
    if (existing) {
      existing.className = template.btnClass;
      const lbl = existing.querySelector<HTMLElement>('[data-se-sb-label]');
      if (lbl && template.labelClass) lbl.className = template.labelClass;
      return existing;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.seSidebarBtn = id;
    btn.title = SIDEBAR_TITLES[id];
    btn.setAttribute('aria-label', SIDEBAR_TITLES[id]);
    btn.className = template.btnClass;
    btn.innerHTML = `
      <span class="se-sb-icon-wrap">
        ${SIDEBAR_ICONS[id]}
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
    const navBar = this.findVerticalNavBar();
    if (!navBar) {
      this.detachObservedNav();
      this.updateMetrics(false, 0);
      return;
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
    const template = this.extractTemplateClasses(fallbackSample);

    const offlineBtn = this.buildSidebarButton('offline', template);
    const partyBtn = this.buildSidebarButton('party', template);
    const enhancedBtn = this.buildSidebarButton('settings', template);

    // 1. Place Offline directly underneath Library
    if (libraryItem && libraryItem.parentElement === navBar) {
      if (libraryItem.nextElementSibling !== offlineBtn) {
        libraryItem.insertAdjacentElement('afterend', offlineBtn);
      }
    } else if (offlineBtn.parentElement !== navBar) {
      navBar.appendChild(offlineBtn);
    }

    // 2. Place Party directly underneath Offline
    if (offlineBtn.nextElementSibling !== partyBtn) {
      offlineBtn.insertAdjacentElement('afterend', partyBtn);
    }

    // 3. Place Enhanced right next to Settings (at the bottom of the rail)
    if (settingsItem && settingsItem.parentElement === navBar) {
      if (settingsItem.nextElementSibling !== enhancedBtn) {
        settingsItem.insertAdjacentElement('afterend', enhancedBtn);
      }
    } else if (enhancedBtn.parentElement !== navBar || navBar.lastElementChild !== enhancedBtn) {
      navBar.appendChild(enhancedBtn);
    }

    this.syncButtonStates();
    this.measureSidebar();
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
      window.clearTimeout(this.ensureTimer);
      this.ensureTimer = null;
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
