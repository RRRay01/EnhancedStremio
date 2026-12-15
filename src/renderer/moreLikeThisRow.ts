import type {
  AppSettings,
  EnhancedBridgeAPI,
  RecommendationResponse,
} from '../shared/types';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseDetailImdbFromHash(
  hash: string,
): { type: 'movie' | 'series'; imdbId: string } | null {
  const clean = hash.replace(/^#\/?/, '');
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
 * Collapsible "More Like This" recommendation drawer/bar on Movie & Series Details pages.
 * Anchored bottom-left so it never overlaps Stremio's stream list or the Recommended Stream Picker (bottom-right).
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
      'position:fixed;left:92px;bottom:20px;z-index:2147483640;pointer-events:none;font-family:"Segoe UI",system-ui,-apple-system,sans-serif;';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .wrap {
          pointer-events: auto;
          display: none;
          flex-direction: column;
          align-items: flex-start;
          gap: 8px;
        }
        .wrap.visible { display: flex; }
        .pill-btn {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 9px 14px;
          border-radius: 999px;
          border: 1px solid rgba(167, 139, 250, 0.45);
          background: rgba(16, 15, 26, 0.94);
          color: #ede9fe;
          font-size: 12.5px;
          font-weight: 700;
          cursor: pointer;
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
          transition: transform 140ms ease, background 140ms ease;
        }
        .pill-btn:hover {
          transform: translateY(-1px);
          background: rgba(34, 28, 58, 0.96);
        }
        .drawer {
          width: min(740px, calc(100vw - 490px));
          min-width: 320px;
          border-radius: 14px;
          background: rgba(14, 13, 22, 0.97);
          border: 1px solid rgba(167, 139, 250, 0.38);
          box-shadow: 0 16px 40px rgba(0, 0, 0, 0.65);
          overflow: hidden;
        }
        .head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 13px;
          background: linear-gradient(135deg, rgba(124, 91, 245, 0.24), rgba(245, 158, 11, 0.12));
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        }
        .head-title {
          font-size: 12.5px;
          font-weight: 700;
          color: #fde68a;
        }
        .head-sub {
          font-size: 11px;
          color: rgba(255, 255, 255, 0.6);
          margin-left: 8px;
          font-weight: 500;
        }
        .close-btn {
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.06);
          color: #e5e7eb;
          border-radius: 7px;
          padding: 3px 8px;
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
        }
        .close-btn:hover { background: rgba(255, 255, 255, 0.16); }
        .strip {
          display: flex;
          gap: 11px;
          overflow-x: auto;
          padding: 12px;
          scrollbar-width: thin;
          scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
        }
        .item {
          flex: 0 0 112px;
          width: 112px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          gap: 5px;
          transition: transform 140ms ease;
        }
        .item:hover { transform: translateY(-3px); }
        .poster {
          position: relative;
          width: 112px;
          height: 166px;
          border-radius: 8px;
          overflow: hidden;
          background: rgba(255, 255, 255, 0.06);
          border: 1px solid rgba(255, 255, 255, 0.1);
        }
        .item:hover .poster { border-color: rgba(167, 139, 250, 0.7); }
        .poster img { width: 100%; height: 100%; object-fit: cover; display: block; }
        .rating {
          position: absolute;
          top: 5px;
          right: 5px;
          font-size: 10px;
          font-weight: 700;
          padding: 1px 5px;
          border-radius: 5px;
          background: rgba(12, 11, 18, 0.85);
          color: #fbbf24;
        }
        .name {
          font-size: 11.5px;
          font-weight: 600;
          color: #fff;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .reason {
          font-size: 10px;
          color: rgba(255, 255, 255, 0.56);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .empty {
          padding: 14px;
          font-size: 12px;
          color: rgba(255, 255, 255, 0.6);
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
    this.onHashChange();
  }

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
        <button class="pill-btn" data-toggle>
          <span>✦ More Like This</span>
          <span>${this.loading ? '...' : `(${items.length})`}</span>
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
          <div class="item" data-open-type="${escapeHtml(item.type)}" data-open-id="${escapeHtml(item.id)}">
            <div class="poster">
              ${item.poster ? `<img src="${escapeHtml(item.poster)}" alt="${escapeHtml(item.name)}" loading="lazy" />` : ''}
              ${item.imdbRating ? `<span class="rating">★ ${escapeHtml(item.imdbRating)}</span>` : ''}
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
            <span class="head-title">✦ More Like This</span>
            <span class="head-sub">${escapeHtml(this.data?.sourceLabel || '')}</span>
          </div>
          <button class="close-btn" data-close>Hide</button>
        </div>
        ${cardsHtml}
      </div>
    `;

    this.wrapEl.querySelector('[data-close]')?.addEventListener('click', () => {
      this.expanded = false;
      this.render();
    });
    for (const el of Array.from(this.wrapEl.querySelectorAll<HTMLElement>('[data-open-id]'))) {
      el.addEventListener('click', () => {
        const type = el.dataset.openType || 'movie';
        const id = el.dataset.openId;
        if (id) {
          window.location.hash = `#/detail/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
        }
      });
    }
  }

  dispose(): void {
    window.removeEventListener('hashchange', this.onHashChange);
    window.removeEventListener('popstate', this.onHashChange);
    window.removeEventListener('se:routechange', this.onHashChange);
    this.host.remove();
  }
}
