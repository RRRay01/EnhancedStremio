import type {
  AppSettings,
  EnhancedBridgeAPI,
  RecommendationItem,
  RecommendationResponse,
  StremioLibraryItem,
  StremioLibrarySnapshot,
} from '../shared/types';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isHomeBoardRoute(): boolean {
  const hash = window.location.hash || '#/';
  return hash === '' || hash === '#' || hash === '#/' || hash.startsWith('#/?');
}

interface NativeRowClasses {
  rowClass: string;
  headerClass: string;
  titleContainerClass: string;
  titleClass: string;
  seeAllClass: string;
  seeAllLabelClass: string;
  seeAllIconClass: string;
  itemsContainerClass: string;
  metaItemClass: string;
  metaItemLinkClass: string;
  posterDirectChild: boolean;
  posterContainerClass: string;
  posterImageLayerClass: string;
  posterImageClass: string;
  titleBarContainerClass: string;
  titleLabelClass: string;
}

const MAX_ROW_ITEMS = 10;

const CHEVRON_SVG_PATH =
  '<path d="m184 399.999 144-144L184 112" style="stroke: currentcolor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 48; fill: none;"></path>';

const REFRESH_SVG_PATH =
  '<path d="M400 148l-21.12-24.57A191.43 191.43 0 00240 64C134 64 48 150 48 256s86 192 192 192a192.09 192.09 0 00181.07-128" fill="none" stroke="currentColor" stroke-linecap="round" stroke-miterlimit="10" stroke-width="40"/><path d="M464 97.42V208a16 16 0 01-16 16H337.42c-14.26 0-21.4-17.23-11.32-27.31L436.69 86.1C446.77 76 464 83.16 464 97.42z" fill="currentColor"/>';

/**
 * Injects two 1:1 native-styled catalog rows directly under "Continue watching"
 * on Stremio Web's Home board (`#/`):
 * 1. **Watchlist** (synced live from `StremioDataService`)
 * 2. **Recommended For You** (personalized AniList + Cinemeta suggestions)
 *
 * Uses Stremio Web's own live CSS module classes extracted directly from a loaded
 * native `MetaRow` on the page, so spacing, poster dimensions, responsive column counts,
 * typography, hover outlines, and custom themes match Stremio 1:1.
 */
export class HomeBoardRows {
  private settings: AppSettings;
  private library: StremioLibrarySnapshot;
  private recs: RecommendationResponse | null = null;
  private recsLoading = false;
  private recOffset = 0;

  private watchlistHost: HTMLDivElement | null = null;
  private recsHost: HTMLDivElement | null = null;
  private lastWatchlistSig = '';
  private lastRecsSig = '';

  private observer: MutationObserver | null = null;
  private observerActive = false;
  private ensureTimer: number | null = null;
  private cachedBoardEl: HTMLElement | null = null;
  private cachedClasses: NativeRowClasses | null = null;

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    initialSettings: AppSettings,
    initialLibrary: StremioLibrarySnapshot,
  ) {
    this.settings = initialSettings;
    this.library = initialLibrary;
  }

  mount(): void {
    window.addEventListener('hashchange', this.onRouteChange);
    window.addEventListener('popstate', this.onRouteChange);
    window.addEventListener('se:routechange', this.onRouteChange);
    this.observer = new MutationObserver((mutations) => {
      if (!isHomeBoardRoute()) {
        this.setObserverActive(false);
        return;
      }
      // Ignore self-mutations inside or inserting/removing our own injected rows
      const relevant = mutations.some((m) => {
        const t = m.target instanceof HTMLElement ? m.target : m.target.parentElement;
        if (t?.closest('[data-se-home-row]')) return false;
        if (m.type === 'childList') {
          const changedNodes = [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)];
          if (
            changedNodes.length > 0 &&
            changedNodes.every(
              (n) => n instanceof HTMLElement && n.hasAttribute('data-se-home-row'),
            )
          ) {
            return false;
          }
        }
        return true;
      });
      if (relevant) this.scheduleEnsure();
    });
    this.setObserverActive(isHomeBoardRoute());
    this.scheduleEnsure();
    void this.loadPersonalizedRecs();
  }

  private setObserverActive(active: boolean): void {
    if (!this.observer) return;
    if (active && !this.observerActive && document.body) {
      this.observer.observe(document.body, { childList: true, subtree: true });
      this.observerActive = true;
    } else if (!active && this.observerActive) {
      this.observer.disconnect();
      this.observerActive = false;
    }
  }

  updateSettings(next: AppSettings): void {
    const prev = this.settings.home;
    this.settings = next;
    if (
      prev.showWatchlistRow !== next.home.showWatchlistRow ||
      prev.showRecommendedRow !== next.home.showRecommendedRow
    ) {
      this.lastWatchlistSig = '';
      this.lastRecsSig = '';
      if (!prev.showRecommendedRow && next.home.showRecommendedRow && !this.recs) {
        void this.loadPersonalizedRecs();
      }
      this.ensureInjected();
    }
  }

  setLibrary(snapshot: StremioLibrarySnapshot): void {
    const prevCount = this.library.watchlist.length;
    this.library = snapshot;
    this.scheduleEnsure();
    if (!this.recs || Math.abs(snapshot.watchlist.length - prevCount) > 0) {
      void this.loadPersonalizedRecs();
    }
  }

  private readonly onRouteChange = () => {
    const onHome = isHomeBoardRoute();
    this.setObserverActive(onHome);
    this.scheduleEnsure();
  };

  private scheduleEnsure(): void {
    if (this.ensureTimer !== null) return;
    this.ensureTimer = window.setTimeout(() => {
      this.ensureTimer = null;
      this.ensureInjected();
    }, 180);
  }

  private async loadPersonalizedRecs(): Promise<void> {
    if (this.recsLoading || !this.settings.home.showRecommendedRow) return;
    this.recsLoading = true;
    this.scheduleEnsure();
    try {
      this.recs = await this.bridge.getPersonalizedRecommendations();
    } catch {
      // Non-fatal
    } finally {
      this.recsLoading = false;
      this.scheduleEnsure();
    }
  }

  /**
   * Reads the live CSS module class names from an already-rendered native Stremio
   * poster catalog row (`Popular - Movie`, `Popular - Series`, etc.) so our injected
   * rows match Stremio 1:1 even across Stremio Web updates and custom themes.
   */
  private extractNativeRowClasses(board: HTMLElement): NativeRowClasses | null {
    const nativeRows = Array.from(
      board.querySelectorAll<HTMLElement>('[class*="meta-row-container-"]:not([data-se-home-row])'),
    );

    // Prefer a standard poster catalog row (not Continue Watching, which has play overlays)
    const sampleRow =
      nativeRows.find((r) => {
        const title = r.querySelector('[class*="title-"]')?.textContent ?? '';
        return (
          !/continue\s+watching/i.test(title) &&
          Boolean(r.querySelector('[class*="meta-item-container-"]')) &&
          Boolean(r.querySelector('[class*="poster-image-"]')) &&
          Boolean(r.querySelector('[class*="see-all-container-"]'))
        );
      }) ??
      nativeRows.find(
        (r) =>
          Boolean(r.querySelector('[class*="meta-item-container-"]')) &&
          Boolean(r.querySelector('[class*="poster-image-"]')),
      );

    if (!sampleRow) return null;

    const header = sampleRow.querySelector<HTMLElement>('[class*="header-container-"]');
    const titleContainer = sampleRow.querySelector<HTMLElement>('[class*="title-container-"]');
    const titleEl = titleContainer?.querySelector<HTMLElement>('[class*="title-"]');
    const seeAll =
      sampleRow.querySelector<HTMLElement>('[class*="see-all-container-"]') ??
      board.querySelector<HTMLElement>('[class*="see-all-container-"]');
    const seeAllLabel = seeAll?.querySelector<HTMLElement>('[class*="label-"]');
    const seeAllIcon = seeAll?.querySelector<SVGElement>('[class*="icon-"]');
    const itemsContainer = sampleRow.querySelector<HTMLElement>('[class*="meta-items-container-"]');
    const metaItem = itemsContainer?.querySelector<HTMLElement>('[class*="meta-item-container-"]');
    const metaItemLink =
      metaItem?.querySelector<HTMLElement>('[class*="meta-item-link-"]') ??
      metaItem?.querySelector<HTMLAnchorElement>('a[href]') ??
      null;
    const posterContainer = metaItem?.querySelector<HTMLElement>('[class*="poster-container-"]');
    const posterImageLayer = metaItem?.querySelector<HTMLElement>('[class*="poster-image-layer-"]');
    const posterImage = metaItem?.querySelector<HTMLElement>('[class*="poster-image-"]:not([class*="poster-image-layer-"])');
    const titleBarContainer = metaItem?.querySelector<HTMLElement>('[class*="title-bar-container-"]');
    const titleLabel = metaItem?.querySelector<HTMLElement>('[class*="title-label-"]');

    if (!header || !itemsContainer || !metaItem || !posterContainer || !titleLabel) {
      return null;
    }

    // In Stremio Web v5, MetaItem itself is the <a> (meta-item-container-*) with
    // poster-container-* and title-bar-container-* as direct children. Preserving exact
    // direct-child nesting ensures native :hover/:focus outlines & animations match 1:1.
    const posterDirectChild =
      posterContainer.parentElement === metaItem ||
      !metaItemLink ||
      posterContainer.parentElement !== metaItemLink;

    // Deduplicate classes on sampleRow & metaItem and strip transient state/animation classes
    const dedupe = (cls: string) =>
      Array.from(
        new Set(
          cls
            .split(/\s+/)
            .filter(
              (c) =>
                c &&
                c !== 'animation-fade-in' &&
                c !== 'hovered' &&
                c !== 'active' &&
                c !== 'selected',
            ),
        ),
      ).join(' ');

    return {
      rowClass: dedupe(sampleRow.className),
      headerClass: header.className,
      titleContainerClass: titleContainer?.className ?? '',
      titleClass: titleEl?.className ?? '',
      seeAllClass: seeAll?.className ?? '',
      seeAllLabelClass: seeAllLabel?.className ?? '',
      seeAllIconClass: seeAllIcon?.getAttribute('class') ?? '',
      itemsContainerClass: itemsContainer.className,
      metaItemClass: dedupe(metaItem.className),
      metaItemLinkClass: metaItemLink?.className ?? '',
      posterDirectChild,
      posterContainerClass: posterContainer.className,
      posterImageLayerClass: posterImageLayer?.className ?? '',
      posterImageClass: posterImage?.className ?? '',
      titleBarContainerClass: titleBarContainer?.className ?? '',
      titleLabelClass: titleLabel.className,
    };
  }

  private findAnchorPoint(): {
    board: HTMLElement;
    afterNode: Element | null;
    beforeNode: Element | null;
  } | null {
    // Anchor directly off the real scrollable board rows container (parent of native `.board-row-*`),
    // NEVER our own injected rows and NEVER the outer `board-content-container-*` nav shell.
    const firstBoardRow = document.querySelector<HTMLElement>(
      '[class*="board-row-"]:not([data-se-home-row])',
    );
    const board = firstBoardRow?.parentElement;
    if (!board || !firstBoardRow) return null;

    const children = Array.from(board.children).filter(
      (el) => !el.hasAttribute('data-se-home-row'),
    );
    if (children.length === 0) return null;

    const continueRow = children.find((row) => {
      const titleEl = row.querySelector('[class*="title-"]');
      const txt = (titleEl?.textContent ?? row.textContent ?? '').slice(0, 100);
      return /continue\s+watching/i.test(txt);
    });

    if (continueRow) {
      return { board, afterNode: continueRow, beforeNode: null };
    }

    const firstCatalogRow = children.find((row) => /board-row-/i.test(row.className)) ?? children[0];
    return {
      board,
      afterNode: null,
      beforeNode: firstCatalogRow ?? null,
    };
  }

  private ensureInjected(): void {
    if (!isHomeBoardRoute()) {
      this.setObserverActive(false);
      this.watchlistHost?.remove();
      this.recsHost?.remove();
      return;
    }

    const anchor = this.findAnchorPoint();
    if (!anchor) return;

    const { board, afterNode, beforeNode } = anchor;
    let tpl: NativeRowClasses | null;
    if (this.cachedBoardEl === board && this.cachedClasses) {
      tpl = this.cachedClasses;
    } else {
      tpl = this.extractNativeRowClasses(board);
      if (tpl) {
        this.cachedBoardEl = board;
        this.cachedClasses = tpl;
      }
    }
    if (!tpl) return;

    const showWatchlist = this.settings.home.showWatchlistRow && this.library.watchlist.length > 0;
    const recItems = this.recs?.items ?? [];
    const showRecs = this.settings.home.showRecommendedRow && recItems.length > 0;

    const activeHosts: HTMLDivElement[] = [];

    if (showWatchlist) {
      if (!this.watchlistHost) {
        this.watchlistHost = document.createElement('div');
        this.watchlistHost.id = 'se-home-watchlist-row';
        this.watchlistHost.dataset.seHomeRow = 'watchlist';
      }
      if (this.watchlistHost.className !== tpl.rowClass) {
        this.watchlistHost.className = tpl.rowClass;
      }
      activeHosts.push(this.watchlistHost);
    } else {
      this.watchlistHost?.remove();
    }

    if (showRecs) {
      if (!this.recsHost) {
        this.recsHost = document.createElement('div');
        this.recsHost.id = 'se-home-recommended-row';
        this.recsHost.dataset.seHomeRow = 'recommended';
      }
      if (this.recsHost.className !== tpl.rowClass) {
        this.recsHost.className = tpl.rowClass;
      }
      activeHosts.push(this.recsHost);
    } else {
      this.recsHost?.remove();
    }

    // Position active hosts deterministically relative to the native anchor without swapping
    if (activeHosts.length > 0) {
      if (afterNode) {
        let prev: Element = afterNode;
        for (const host of activeHosts) {
          if (host.parentElement !== board || host.previousElementSibling !== prev) {
            prev.insertAdjacentElement('afterend', host);
          }
          prev = host;
        }
      } else if (beforeNode) {
        let next: Element = beforeNode;
        for (let i = activeHosts.length - 1; i >= 0; i--) {
          const host = activeHosts[i];
          if (host.parentElement !== board || host.nextElementSibling !== next) {
            next.insertAdjacentElement('beforebegin', host);
          }
          next = host;
        }
      } else {
        let prev: Element | null = null;
        for (const host of activeHosts) {
          if (!prev) {
            if (host.parentElement !== board || board.firstElementChild !== host) {
              board.insertAdjacentElement('afterbegin', host);
            }
          } else if (host.parentElement !== board || host.previousElementSibling !== prev) {
            prev.insertAdjacentElement('afterend', host);
          }
          prev = host;
        }
      }
    }

    if (showWatchlist) {
      this.renderWatchlist(tpl);
    }
    if (showRecs) {
      this.renderRecommended(tpl, recItems);
    }
  }

  private renderWatchlist(tpl: NativeRowClasses): void {
    if (!this.watchlistHost) return;
    const items = this.library.watchlist.slice(0, MAX_ROW_ITEMS);
    const sig = `${tpl.rowClass}|${items.map((i) => `${i.id}:${i.poster ?? ''}`).join(',')}`;
    if (sig === this.lastWatchlistSig) return;
    this.lastWatchlistSig = sig;

    const cardsHtml = this.renderNativeCards(
      tpl,
      items.map((item: StremioLibraryItem) => ({
        id: item.id,
        type: item.type || 'movie',
        name: item.name,
        poster: item.poster,
        tooltip: item.name,
      })),
    );

    this.watchlistHost.innerHTML = `
      <div class="${escapeHtml(tpl.headerClass)}">
        <div class="${escapeHtml(tpl.titleContainerClass)}">
          <div class="${escapeHtml(tpl.titleClass)}" title="Watchlist">Watchlist</div>
        </div>
        <a tabindex="-1" title="See All" class="${escapeHtml(tpl.seeAllClass)}" href="#/library">
          <div class="${escapeHtml(tpl.seeAllLabelClass)}">See All</div>
          <svg class="${escapeHtml(tpl.seeAllIconClass)}" viewBox="0 0 512 512">${CHEVRON_SVG_PATH}</svg>
        </a>
      </div>
      <div class="${escapeHtml(tpl.itemsContainerClass)}">
        ${cardsHtml}
      </div>
    `;
    this.bindNativeHover(this.watchlistHost);
  }

  private renderRecommended(tpl: NativeRowClasses, allItems: RecommendationItem[]): void {
    if (!this.recsHost) return;
    const start = allItems.length > MAX_ROW_ITEMS ? this.recOffset % allItems.length : 0;
    const rotated =
      start === 0 ? allItems : [...allItems.slice(start), ...allItems.slice(0, start)];
    const items = rotated.slice(0, MAX_ROW_ITEMS);
    const sig = `${tpl.rowClass}|${this.recsLoading}|${start}|${items.map((i) => `${i.id}:${i.poster ?? ''}`).join(',')}`;
    if (sig === this.lastRecsSig) return;
    this.lastRecsSig = sig;

    const cardsHtml = this.renderNativeCards(
      tpl,
      items.map((item) => ({
        id: item.id,
        type: item.type || 'movie',
        name: item.name,
        poster: item.poster,
        tooltip: item.reason ? `${item.name} — ${item.reason}` : item.name,
      })),
    );

    this.recsHost.innerHTML = `
      <div class="${escapeHtml(tpl.headerClass)}">
        <div class="${escapeHtml(tpl.titleContainerClass)}">
          <div class="${escapeHtml(tpl.titleClass)}" title="Recommended For You">Recommended For You</div>
        </div>
        <a tabindex="-1" title="Show more recommendations" class="${escapeHtml(tpl.seeAllClass)}" href="javascript:void(0)" data-se-refresh>
          <div class="${escapeHtml(tpl.seeAllLabelClass)}">${this.recsLoading ? 'Refreshing...' : 'Refresh'}</div>
          <svg class="${escapeHtml(tpl.seeAllIconClass)}" viewBox="0 0 512 512">${REFRESH_SVG_PATH}</svg>
        </a>
      </div>
      <div class="${escapeHtml(tpl.itemsContainerClass)}">
        ${cardsHtml}
      </div>
    `;
    this.bindNativeHover(this.recsHost);

    this.recsHost.querySelector('[data-se-refresh]')?.addEventListener('click', (e) => {
      e.preventDefault();
      if (allItems.length > MAX_ROW_ITEMS) {
        this.recOffset = (this.recOffset + MAX_ROW_ITEMS) % allItems.length;
        this.renderRecommended(tpl, allItems);
      } else {
        void this.loadPersonalizedRecs();
      }
    });
  }

  /**
   * Stremio Web v5's native MetaItem uses react-aria's `useHover`, which toggles the literal
   * `.hovered` class on `.meta-item-container-*` (not CSS `:hover`) to drive the native
   * `0.2rem` poster outline and `scale(1.05)` zoom animation.
   */
  private bindNativeHover(host: HTMLElement): void {
    const cards = host.querySelectorAll<HTMLElement>('[data-se-meta-item]');
    for (const card of Array.from(cards)) {
      card.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'touch') return;
        card.classList.add('hovered');
      });
      card.addEventListener('pointerleave', () => {
        card.classList.remove('hovered');
      });
      card.addEventListener('pointercancel', () => {
        card.classList.remove('hovered');
      });
    }
  }

  private renderNativeCards(
    tpl: NativeRowClasses,
    items: Array<{ id: string; type: string; name: string; poster?: string; tooltip: string }>,
  ): string {
    const cards = items.map((item) => {
      const href = `#/detail/${encodeURIComponent(item.type)}/${encodeURIComponent(item.id)}`;
      const posterHtml = item.poster
        ? `<img class="${escapeHtml(tpl.posterImageClass)}" src="${escapeHtml(item.poster)}" alt=" " loading="lazy">`
        : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:12px;text-align:center;font-size:0.9rem;font-weight:600;color:rgba(255,255,255,0.65);">${escapeHtml(item.name)}</div>`;

      const innerHtml = `
        <div class="${escapeHtml(tpl.posterContainerClass)}">
          <div class="${escapeHtml(tpl.posterImageLayerClass)}">
            ${posterHtml}
          </div>
        </div>
        <div class="${escapeHtml(tpl.titleBarContainerClass)}">
          <div class="${escapeHtml(tpl.titleLabelClass)}">${escapeHtml(item.name)}</div>
        </div>
      `;

      if (tpl.posterDirectChild) {
        return `
          <a tabindex="0" title="${escapeHtml(item.tooltip)}" data-se-meta-item="true" data-se-item-id="${escapeHtml(item.id)}" class="${escapeHtml(tpl.metaItemClass)}" href="${href}">
            ${innerHtml}
          </a>
        `;
      }

      return `
        <div data-se-meta-item="true" class="${escapeHtml(tpl.metaItemClass)}">
          <a tabindex="0" title="${escapeHtml(item.tooltip)}" data-se-item-id="${escapeHtml(item.id)}" class="${escapeHtml(tpl.metaItemLinkClass)}" href="${href}">
            ${innerHtml}
          </a>
        </div>
      `;
    });

    // Pad to MAX_ROW_ITEMS with invisible native-flex spacers so fewer than 10 items
    // keep the exact same poster width & alignment as full native Stremio rows.
    for (let i = items.length; i < MAX_ROW_ITEMS; i++) {
      cards.push(
        `<div class="${escapeHtml(tpl.metaItemClass)}" style="visibility:hidden;pointer-events:none;" aria-hidden="true"></div>`,
      );
    }

    return cards.join('');
  }

  dispose(): void {
    window.removeEventListener('hashchange', this.onRouteChange);
    window.removeEventListener('popstate', this.onRouteChange);
    window.removeEventListener('se:routechange', this.onRouteChange);
    this.setObserverActive(false);
    this.observer?.disconnect();
    if (this.ensureTimer !== null) window.clearTimeout(this.ensureTimer);
    this.watchlistHost?.remove();
    this.recsHost?.remove();
  }
}
