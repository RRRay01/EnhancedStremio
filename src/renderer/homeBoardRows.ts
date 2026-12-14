import type {
  AppSettings,
  EnhancedBridgeAPI,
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

const ROW_STYLES = `
  * { box-sizing: border-box; }
  :host {
    display: block;
    width: 100%;
    margin: 18px 0 26px 0;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  .row-wrap {
    width: 100%;
    padding: 0 2px;
  }
  .row-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 12px;
  }
  .row-title-group {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .row-title {
    font-size: 20px;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.94);
    letter-spacing: -0.01em;
  }
  .row-pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(124, 91, 245, 0.22);
    border: 1px solid rgba(167, 139, 250, 0.35);
    color: #ddd6fe;
  }
  .row-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .nav-btn, .see-all {
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: rgba(255, 255, 255, 0.85);
    border-radius: 8px;
    padding: 5px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease;
  }
  .nav-btn:hover, .see-all:hover {
    background: rgba(124, 91, 245, 0.25);
    border-color: rgba(167, 139, 250, 0.5);
    color: #fff;
  }
  .scroller {
    display: flex;
    gap: 14px;
    overflow-x: auto;
    scroll-behavior: smooth;
    padding: 4px 2px 10px 2px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
  }
  .scroller::-webkit-scrollbar { height: 6px; }
  .scroller::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18);
    border-radius: 999px;
  }
  .card {
    flex: 0 0 148px;
    width: 148px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 7px;
    transition: transform 150ms ease;
  }
  .card:hover { transform: translateY(-4px); }
  .poster-box {
    position: relative;
    width: 148px;
    height: 222px;
    border-radius: 10px;
    overflow: hidden;
    background: linear-gradient(145deg, rgba(35, 32, 54, 0.95), rgba(18, 17, 28, 0.95));
    border: 1px solid rgba(255, 255, 255, 0.09);
    box-shadow: 0 8px 20px rgba(0, 0, 0, 0.35);
  }
  .card:hover .poster-box {
    border-color: rgba(167, 139, 250, 0.65);
    box-shadow: 0 10px 26px rgba(124, 91, 245, 0.28);
  }
  .poster-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .poster-fallback {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 12px;
    font-size: 13px;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.72);
  }
  .tag-tl {
    position: absolute;
    top: 7px;
    left: 7px;
    font-size: 10px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 6px;
    background: rgba(12, 11, 18, 0.82);
    color: #fde68a;
    border: 1px solid rgba(251, 191, 36, 0.35);
    text-transform: uppercase;
  }
  .tag-tr {
    position: absolute;
    top: 7px;
    right: 7px;
    font-size: 10px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 6px;
    background: rgba(12, 11, 18, 0.84);
    color: #fbbf24;
  }
  .prog-track {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 4px;
    background: rgba(0, 0, 0, 0.55);
  }
  .prog-fill {
    height: 100%;
    background: linear-gradient(90deg, #7c5bf5, #f59e0b);
  }
  .card-title {
    font-size: 13px;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.92);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-sub {
    font-size: 11px;
    color: rgba(255, 255, 255, 0.54);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: -4px;
  }
  .muted-empty {
    font-size: 13px;
    color: rgba(255, 255, 255, 0.55);
    padding: 12px 2px;
  }
`;

/**
 * Injects two native-styled horizontal poster bars directly under "Continue watching"
 * on Stremio Web's Home board (`#/`):
 * 1. **Watchlist** (synced live from `StremioDataService`)
 * 2. **Recommended For You** (personalized AniList + Cinemeta suggestions)
 */
export class HomeBoardRows {
  private settings: AppSettings;
  private library: StremioLibrarySnapshot;
  private recs: RecommendationResponse | null = null;
  private recsLoading = false;

  private watchlistHost: HTMLDivElement | null = null;
  private watchlistShadow: ShadowRoot | null = null;
  private recsHost: HTMLDivElement | null = null;
  private recsShadow: ShadowRoot | null = null;

  private observer: MutationObserver | null = null;
  private ensureTimer: number | null = null;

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
    this.observer = new MutationObserver(() => {
      this.scheduleEnsure();
    });
    if (document.body) {
      this.observer.observe(document.body, { childList: true, subtree: true });
    }
    this.scheduleEnsure();
    void this.loadPersonalizedRecs();
  }

  updateSettings(next: AppSettings): void {
    const prev = this.settings.home;
    this.settings = next;
    if (
      prev.showWatchlistRow !== next.home.showWatchlistRow ||
      prev.showRecommendedRow !== next.home.showRecommendedRow
    ) {
      this.ensureInjected();
    }
  }

  setLibrary(snapshot: StremioLibrarySnapshot): void {
    const prevCount = this.library.watchlist.length;
    this.library = snapshot;
    this.renderWatchlist();
    if (!this.recs || Math.abs(snapshot.watchlist.length - prevCount) > 0) {
      void this.loadPersonalizedRecs();
    }
    this.scheduleEnsure();
  }

  private readonly onRouteChange = () => {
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
    try {
      this.recs = await this.bridge.getPersonalizedRecommendations();
      this.renderRecommended();
    } catch {
      // Non-fatal
    } finally {
      this.recsLoading = false;
    }
  }

  private findAnchorPoint(): {
    board: HTMLElement;
    afterNode: Element | null;
    padLeft: string;
    padRight: string;
  } | null {
    // Anchor directly off the real scrollable board rows container (parent of `.board-row-*`),
    // NEVER the outer `board-content-container-*` nav shell!
    const firstBoardRow = document.querySelector<HTMLElement>('[class*="board-row-"]');
    const board = firstBoardRow?.parentElement;
    if (!board || !firstBoardRow) return null;

    const rowStyle = window.getComputedStyle(firstBoardRow);
    const padLeft =
      rowStyle.paddingLeft && rowStyle.paddingLeft !== '0px'
        ? rowStyle.paddingLeft
        : rowStyle.marginLeft && rowStyle.marginLeft !== '0px'
          ? rowStyle.marginLeft
          : '24px';
    const padRight =
      rowStyle.paddingRight && rowStyle.paddingRight !== '0px'
        ? rowStyle.paddingRight
        : rowStyle.marginRight && rowStyle.marginRight !== '0px'
          ? rowStyle.marginRight
          : '24px';

    const children = Array.from(board.children).filter(
      (el) => el.id !== 'se-home-watchlist-row' && el.id !== 'se-home-recommended-row',
    );
    if (children.length === 0) return null;

    // Locate the "Continue watching" row specifically
    const continueRow = children.find((row) => {
      const titleEl = row.querySelector('[class*="title-"]');
      const txt = (titleEl?.textContent ?? row.textContent ?? '').slice(0, 100);
      return /continue\s+watching/i.test(txt);
    });

    if (continueRow) {
      return { board, afterNode: continueRow, padLeft, padRight };
    }

    // Fallback when no Continue Watching row exists: insert directly before the first catalog row
    // (which keeps us BELOW the Hero Banner if one exists!)
    const firstCatalogRow = children.find((row) => /board-row-/i.test(row.className));
    return {
      board,
      afterNode: firstCatalogRow?.previousElementSibling ?? null,
      padLeft,
      padRight,
    };
  }

  private ensureInjected(): void {
    if (!isHomeBoardRoute()) {
      this.watchlistHost?.remove();
      this.recsHost?.remove();
      return;
    }

    const anchor = this.findAnchorPoint();
    if (!anchor) return;

    const { board, afterNode, padLeft, padRight } = anchor;

    // 1. Watchlist Row
    if (this.settings.home.showWatchlistRow && this.library.watchlist.length > 0) {
      if (!this.watchlistHost) {
        this.watchlistHost = document.createElement('div');
        this.watchlistHost.id = 'se-home-watchlist-row';
        this.watchlistShadow = this.watchlistHost.attachShadow({ mode: 'open' });
      }
      this.watchlistHost.style.paddingLeft = padLeft;
      this.watchlistHost.style.paddingRight = padRight;
      if (this.watchlistHost.parentElement !== board) {
        if (afterNode) {
          afterNode.insertAdjacentElement('afterend', this.watchlistHost);
        } else {
          board.insertAdjacentElement('afterbegin', this.watchlistHost);
        }
      }
      this.renderWatchlist();
    } else {
      this.watchlistHost?.remove();
    }

    // 2. Recommended For You Row (right under Watchlist, or under Continue Watching if Watchlist hidden)
    if (this.settings.home.showRecommendedRow) {
      if (!this.recsHost) {
        this.recsHost = document.createElement('div');
        this.recsHost.id = 'se-home-recommended-row';
        this.recsShadow = this.recsHost.attachShadow({ mode: 'open' });
      }
      this.recsHost.style.paddingLeft = padLeft;
      this.recsHost.style.paddingRight = padRight;
      const prevSibling =
        this.watchlistHost && this.watchlistHost.parentElement === board
          ? this.watchlistHost
          : afterNode;
      if (this.recsHost.parentElement !== board) {
        if (prevSibling) {
          prevSibling.insertAdjacentElement('afterend', this.recsHost);
        } else {
          board.insertAdjacentElement('afterbegin', this.recsHost);
        }
      }
      this.renderRecommended();
    } else {
      this.recsHost?.remove();
    }
  }

  private renderWatchlist(): void {
    if (!this.watchlistShadow) return;
    const items = this.library.watchlist.slice(0, 30);
    if (items.length === 0) return;

    const cardsHtml = items.map((item) => this.renderLibraryCard(item)).join('');
    this.watchlistShadow.innerHTML = `
      <style>${ROW_STYLES}</style>
      <div class="row-wrap">
        <div class="row-head">
          <div class="row-title-group">
            <span class="row-title">Watchlist</span>
            <span class="row-pill">${this.library.watchlist.length}</span>
          </div>
          <div class="row-actions">
            <button class="nav-btn" data-scroll="-520" title="Scroll left">‹</button>
            <button class="nav-btn" data-scroll="520" title="Scroll right">›</button>
            <button class="see-all" data-see-all>See All ›</button>
          </div>
        </div>
        <div class="scroller">${cardsHtml}</div>
      </div>
    `;
    this.bindRowEvents(this.watchlistShadow, () => {
      window.location.hash = '#/library';
    });
  }

  private renderRecommended(): void {
    if (!this.recsShadow) return;
    const items = this.recs?.items ?? [];

    const bodyHtml =
      items.length === 0
        ? `<div class="muted-empty">${this.recsLoading ? 'Finding recommendations based on your library...' : 'Watch or add titles to your library to personalize recommendations.'}</div>`
        : `<div class="scroller">${items
            .map(
              (item) => `
          <div class="card" data-open-type="${escapeHtml(item.type)}" data-open-id="${escapeHtml(item.id)}">
            <div class="poster-box">
              ${
                item.poster
                  ? `<img class="poster-img" src="${escapeHtml(item.poster)}" alt="${escapeHtml(item.name)}" loading="lazy" />`
                  : `<div class="poster-fallback">${escapeHtml(item.name)}</div>`
              }
              <span class="tag-tl">${escapeHtml(item.type === 'movie' ? 'Movie' : 'Series')}</span>
              ${item.imdbRating ? `<span class="tag-tr">★ ${escapeHtml(item.imdbRating)}</span>` : ''}
            </div>
            <div class="card-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
            <div class="card-sub" title="${escapeHtml(item.reason)}">${escapeHtml(item.reason)}</div>
          </div>
        `,
            )
            .join('')}</div>`;

    this.recsShadow.innerHTML = `
      <style>${ROW_STYLES}</style>
      <div class="row-wrap">
        <div class="row-head">
          <div class="row-title-group">
            <span class="row-title">Recommended For You</span>
            <span class="row-pill">${escapeHtml(this.recs?.sourceLabel || 'Personalized')}</span>
          </div>
          <div class="row-actions">
            <button class="nav-btn" data-scroll="-520" title="Scroll left">‹</button>
            <button class="nav-btn" data-scroll="520" title="Scroll right">›</button>
            <button class="see-all" data-refresh>Refresh</button>
          </div>
        </div>
        ${bodyHtml}
      </div>
    `;
    this.bindRowEvents(this.recsShadow);
    this.recsShadow.querySelector('[data-refresh]')?.addEventListener('click', () => {
      void this.loadPersonalizedRecs();
    });
  }

  private renderLibraryCard(item: StremioLibraryItem): string {
    const pct = item.state.progressPercent > 0 ? Math.min(100, item.state.progressPercent) : 0;
    const sub =
      item.state.season !== undefined && item.state.episode !== undefined
        ? `S${String(item.state.season).padStart(2, '0')}E${String(item.state.episode).padStart(2, '0')}`
        : item.type === 'movie'
          ? 'Movie'
          : 'Series';

    return `
      <div class="card" data-open-type="${escapeHtml(item.type || 'movie')}" data-open-id="${escapeHtml(item.id)}">
        <div class="poster-box">
          ${
            item.poster
              ? `<img class="poster-img" src="${escapeHtml(item.poster)}" alt="${escapeHtml(item.name)}" loading="lazy" />`
              : `<div class="poster-fallback">${escapeHtml(item.name)}</div>`
          }
          <span class="tag-tl">${escapeHtml(item.type === 'movie' ? 'Movie' : 'Series')}</span>
          ${pct > 0 ? `<div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>` : ''}
        </div>
        <div class="card-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
        <div class="card-sub">${escapeHtml(sub)}</div>
      </div>
    `;
  }

  private bindRowEvents(shadow: ShadowRoot, onSeeAll?: () => void): void {
    const scroller = shadow.querySelector<HTMLElement>('.scroller');
    for (const btn of Array.from(shadow.querySelectorAll<HTMLElement>('[data-scroll]'))) {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.scroll || 0);
        scroller?.scrollBy({ left: delta, behavior: 'smooth' });
      });
    }
    if (onSeeAll) {
      shadow.querySelector('[data-see-all]')?.addEventListener('click', onSeeAll);
    }
    for (const card of Array.from(shadow.querySelectorAll<HTMLElement>('[data-open-id]'))) {
      card.addEventListener('click', () => {
        const type = card.dataset.openType || 'movie';
        const id = card.dataset.openId;
        if (id) {
          window.location.hash = `#/detail/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
        }
      });
    }
  }

  dispose(): void {
    window.removeEventListener('hashchange', this.onRouteChange);
    this.observer?.disconnect();
    if (this.ensureTimer !== null) window.clearTimeout(this.ensureTimer);
    this.watchlistHost?.remove();
    this.recsHost?.remove();
  }
}
