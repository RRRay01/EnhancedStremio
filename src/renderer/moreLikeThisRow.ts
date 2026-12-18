import type {
  AppSettings,
  EnhancedBridgeAPI,
  RecommendationResponse,
} from '../shared/types';
import { escapeHtml, SE_ICONS, UI_BASE_CSS } from './uiTheme';

function parseDetailImdbFromHash(
  hash: string,
): { type: 'movie' | 'series'; imdbId: string } | null {
  const clean = (hash.replace(/^#\/?/, '').split('?')[0] ?? '').replace(/\/+$/, '');
  const parts = clean.split('/').map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  if (parts[0] !== 'detail') return null;
  const type = parts[1];
  if (type !== 'movie' && type !== 'series') return null;
  const imdbId = parts[2];
  if (!imdbId || !/^tt\d+$/i.test(imdbId)) return null;
  return { type, imdbId };
}

/**
 * Collapsible "More Like This" recommendation drawer on Movie & Series Details pages.
 * Anchored bottom-left with responsive max-width so it never overlaps StreamPickerUI on bottom-right.
 */
export class MoreLikeThisRow {
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly wrapEl: HTMLDivElement;

  private settings: AppSettings;
  private currentKey = '';
  private currentRoute: { type: 'movie' | 'series'; imdbId: string } | null = null;
  private data: RecommendationResponse | null = null;
  private loading = false;
  private expanded = false;

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    initialSettings: AppSettings,
  ) {
    this.settings = initialSettings;

    this.host = document.createElement('div');
    this.host.id = 'stremio-enhanced-more-like-this';
    this.host.style.cssText =
      'position:fixed;left:24px;bottom:24px;z-index:2147483640;pointer-events:none;';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        ${UI_BASE_CSS}

        .wrap {
          pointer-events: none;
          display: none;
          flex-direction: column;
          align-items: flex-start;
          gap: 8px;
        }
        .wrap.visible {
          display: flex;
          pointer-events: auto;
        }
        .trigger-btn {
          height: 38px;
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 0 14px;
          border-radius: var(--se-radius-md);
          border: 1px solid var(--se-border-strong);
          background: rgba(18, 22, 31, 0.94);
          backdrop-filter: blur(12px);
          color: var(--se-text);
          font-size: 12.5px;
          font-weight: 600;
          white-space: nowrap;
          cursor: pointer;
          box-shadow: var(--se-shadow-md);
          transition: transform 140ms var(--se-ease), background 140ms var(--se-ease), border-color 140ms var(--se-ease);
        }
        .trigger-btn:hover {
          transform: translateY(-1px);
          background: var(--se-bg-elevated);
          border-color: var(--se-accent-border);
        }
        .trigger-btn svg {
          color: var(--se-accent);
        }
        .trigger-count {
          font-family: var(--se-font-mono);
          font-size: 11.5px;
          color: var(--se-text-muted);
        }

        .drawer {
          width: min(680px, calc(100vw - 48px - var(--se-stream-picker-open, 0) * 402px));
          max-width: calc(100vw - 48px);
          min-width: min(260px, calc(100vw - 48px));
          border-radius: var(--se-radius-lg);
          background: rgba(18, 22, 31, 0.97);
          border: 1px solid var(--se-border-strong);
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(14px);
          overflow: hidden;
        }
        .head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 12px 14px;
          border-bottom: 1px solid var(--se-border);
          min-width: 0;
        }
        .head > div:first-child {
          min-width: 0;
          flex: 1;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .head-title {
          font-family: var(--se-font-display);
          font-size: 13px;
          font-weight: 700;
          color: var(--se-text);
        }
        .head-sub {
          font-size: 11.5px;
          color: var(--se-text-muted);
          margin-left: 8px;
          font-weight: 500;
        }
        .close-btn {
          height: 28px;
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text-secondary);
          border-radius: var(--se-radius-sm);
          padding: 0 10px;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
        }
        .close-btn:hover {
          background: rgba(255, 255, 255, 0.12);
          color: var(--se-text);
        }

        .strip {
          display: flex;
          gap: 12px;
          overflow-x: auto;
          padding: 14px;
        }
        .item {
          flex: 0 0 112px;
          width: 112px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          gap: 5px;
          transition: transform 150ms var(--se-ease);
        }
        .item:hover { transform: translateY(-2px); }
        .poster {
          position: relative;
          width: 112px;
          height: 164px;
          border-radius: var(--se-radius-sm);
          overflow: hidden;
          background: var(--se-bg-elevated);
          border: 1px solid var(--se-border);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 8px;
          text-align: center;
          font-family: var(--se-font-display);
          font-size: 12px;
          font-weight: 600;
          color: var(--se-text-muted);
        }
        .item:hover .poster { border-color: var(--se-accent); }
        .poster img {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }
        .rating {
          position: absolute;
          top: 6px;
          right: 6px;
          font-family: var(--se-font-mono);
          font-size: 10.5px;
          font-weight: 700;
          padding: 2px 6px;
          border-radius: 5px;
          background: rgba(11, 13, 18, 0.88);
          color: var(--se-accent-hover);
        }
        .name {
          font-size: 12px;
          font-weight: 600;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .reason {
          font-size: 11px;
          color: var(--se-text-muted);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .empty {
          padding: 16px;
          font-size: 12.5px;
          color: var(--se-text-muted);
        }
      </style>
      <div class="wrap"></div>
    `;
    this.wrapEl = this.shadow.querySelector('.wrap')!;
  }

  mount(): void {
    document.body?.appendChild(this.host);
    window.addEventListener('hashchange', this.onHashChange);
    window.addEventListener('popstate', this.onHashChange);
    window.addEventListener('se:routechange', this.onHashChange);
    window.addEventListener('keydown', this.onKeyDown);
    this.onHashChange();
  }

  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.expanded) {
      this.expanded = false;
      this.render();
    }
  };

  updateSettings(next: AppSettings): void {
    this.settings = next;
    if (next.home.showMoreLikeThis && this.currentRoute && !this.data && !this.loading) {
      void this.fetchSimilar(this.currentRoute, this.currentKey);
      return;
    }
    this.render();
  }

  private readonly onHashChange = () => {
    const parsed = parseDetailImdbFromHash(window.location.hash);
    const key = parsed ? `${parsed.type}:${parsed.imdbId}` : '';
    if (key === this.currentKey) return;

    this.currentKey = key;
    this.currentRoute = parsed;
    this.data = null;
    this.expanded = false;

    if (!parsed || !this.settings.home.showMoreLikeThis) {
      this.render();
      return;
    }

    void this.fetchSimilar(parsed, key);
  };

  private async fetchSimilar(
    route: { type: 'movie' | 'series'; imdbId: string },
    expectedKey: string,
  ): Promise<void> {
    this.loading = true;
    this.render();
    try {
      const res = await this.bridge.getMoreLikeThis(route);
      if (this.currentKey !== expectedKey) return;
      this.data = res;
    } catch {
      if (this.currentKey !== expectedKey) return;
      this.data = { items: [], sourceLabel: 'Error', cached: false, fetchedAt: Date.now() };
    } finally {
      if (this.currentKey === expectedKey) {
        this.loading = false;
        this.render();
      }
    }
  }

  private render(): void {
    if (!this.currentRoute || !this.settings.home.showMoreLikeThis) {
      this.wrapEl.classList.remove('visible');
      return;
    }

    const items = this.data?.items ?? [];
    if (!this.loading && items.length === 0) {
      this.wrapEl.classList.remove('visible');
      return;
    }

    this.wrapEl.classList.add('visible');

    if (!this.expanded) {
      this.wrapEl.innerHTML = `
        <button class="trigger-btn" type="button" data-toggle>
          ${SE_ICONS.sparkles}
          <span>More Like This</span>
          <span class="trigger-count">${this.loading ? '...' : String(items.length)}</span>
        </button>
      `;
      this.wrapEl.querySelector('[data-toggle]')?.addEventListener('click', () => {
        this.expanded = true;
        this.render();
      });
      return;
    }

    const cardsHtml =
      items.length === 0
        ? `<div class="empty">Finding similar titles...</div>`
        : `<div class="strip">${items
            .map(
              (item) => `
          <div class="item" role="button" tabindex="0" data-open-type="${escapeHtml(item.type)}" data-open-id="${escapeHtml(item.id)}">
            <div class="poster">
              <span>${escapeHtml(item.name)}</span>
              ${item.poster ? `<img src="${escapeHtml(item.poster)}" alt="${escapeHtml(item.name)}" referrerpolicy="no-referrer" loading="lazy" />` : ''}
              ${item.imdbRating ? `<span class="rating">${escapeHtml(item.imdbRating)}</span>` : ''}
            </div>
            <div class="name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
            <div class="reason" title="${escapeHtml(item.reason)}">${escapeHtml(item.reason)}</div>
          </div>
        `,
            )
            .join('')}</div>`;

    this.wrapEl.innerHTML = `
      <div class="drawer">
        <div class="head">
          <div>
            <span class="head-title">More Like This</span>
            ${this.data?.sourceLabel ? `<span class="head-sub">· ${escapeHtml(this.data.sourceLabel)}</span>` : ''}
          </div>
          <button class="close-btn" type="button" data-close>Hide</button>
        </div>
        ${cardsHtml}
      </div>
    `;

    this.wrapEl.querySelector('[data-close]')?.addEventListener('click', () => {
      this.expanded = false;
      this.render();
    });
    for (const el of Array.from(this.wrapEl.querySelectorAll<HTMLElement>('[data-open-id]'))) {
      const openItem = () => {
        const type = el.dataset.openType || 'movie';
        const id = el.dataset.openId;
        if (id) {
          window.location.hash = `#/detail/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
        }
      };
      el.addEventListener('click', openItem);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openItem();
        }
      });
    }
  }

  dispose(): void {
    window.removeEventListener('hashchange', this.onHashChange);
    window.removeEventListener('popstate', this.onHashChange);
    window.removeEventListener('se:routechange', this.onHashChange);
    window.removeEventListener('keydown', this.onKeyDown);
    this.host.remove();
  }
}
