import type {
  AppSettings,
  EnhancedBridgeAPI,
  RankedStream,
  StreamPickerResponse,
} from '../shared/types';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface ParsedDetailRoute {
  type: 'movie' | 'series';
  imdbId: string;
  videoId: string;
}

function parseDetailRouteFromHash(hash: string): ParsedDetailRoute | null {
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

  if (type === 'movie') {
    return { type: 'movie', imdbId, videoId: imdbId };
  }
  const videoId = parts[3];
  if (!videoId || !videoId.includes(':')) return null;
  return { type: 'series', imdbId, videoId };
}

export class StreamPickerUI {
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly cardEl: HTMLDivElement;

  private settings: AppSettings;
  private currentRouteKey = '';
  private currentRoute: ParsedDetailRoute | null = null;
  private response: StreamPickerResponse | null = null;
  private loading = false;
  private probing = false;
  private expanded = false;
  private dismissedRouteKey = '';
  private hoverTimer: number | null = null;

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    initialSettings: AppSettings,
  ) {
    this.settings = initialSettings;

    this.host = document.createElement('div');
    this.host.id = 'stremio-enhanced-stream-picker';
    this.host.style.cssText =
      'position:fixed;right:20px;bottom:20px;z-index:2147483641;pointer-events:none;font-family:"Segoe UI",system-ui,-apple-system,sans-serif;';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .card {
          pointer-events: auto;
          width: 370px;
          max-width: calc(100vw - 40px);
          border-radius: 14px;
          background: rgba(15, 14, 24, 0.96);
          border: 1px solid rgba(167, 139, 250, 0.35);
          box-shadow: 0 14px 36px rgba(0, 0, 0, 0.62);
          color: #f3f4f6;
          overflow: hidden;
          display: none;
        }
        .card.visible { display: block; }
        .head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 10px 13px;
          background: linear-gradient(135deg, rgba(124, 91, 245, 0.24), rgba(245, 158, 11, 0.14));
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        }
        .head-title {
          display: flex;
          align-items: center;
          gap: 7px;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0.02em;
          color: #fde68a;
        }
        .head-actions {
          display: flex;
          align-items: center;
          gap: 5px;
        }
        .icon-btn {
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.06);
          color: #e5e7eb;
          border-radius: 7px;
          padding: 3px 7px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
        }
        .icon-btn:hover { background: rgba(255, 255, 255, 0.14); }
        .icon-btn:disabled { opacity: 0.5; cursor: wait; }
        .body {
          padding: 11px 13px;
          display: flex;
          flex-direction: column;
          gap: 9px;
        }
        .stream-name {
          font-size: 13px;
          font-weight: 700;
          color: #ffffff;
          line-height: 1.3;
          word-break: break-word;
        }
        .stream-sub {
          font-size: 11px;
          color: rgba(255, 255, 255, 0.68);
          line-height: 1.35;
          max-height: 46px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: pre-line;
        }
        .badges {
          display: flex;
          flex-wrap: wrap;
          gap: 5px;
        }
        .badge {
          font-size: 10.5px;
          font-weight: 600;
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.08);
          color: #e5e7eb;
          border: 1px solid rgba(255, 255, 255, 0.1);
        }
        .badge.sub-ok {
          background: rgba(34, 197, 94, 0.22);
          border-color: rgba(74, 222, 128, 0.5);
          color: #bbf7d0;
        }
        .badge.cached {
          background: rgba(245, 158, 11, 0.22);
          border-color: rgba(251, 191, 36, 0.5);
          color: #fde68a;
        }
        .badge.res {
          background: rgba(124, 91, 245, 0.24);
          border-color: rgba(167, 139, 250, 0.5);
          color: #ddd6fe;
        }
        .btn-row {
          display: flex;
          align-items: center;
          gap: 7px;
        }
        .play-btn {
          flex: 1;
          border: none;
          border-radius: 9px;
          padding: 8px 12px;
          background: linear-gradient(135deg, #7c5bf5, #6366f1);
          color: #ffffff;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          transition: filter 120ms ease;
        }
        .play-btn:hover { filter: brightness(1.1); }
        .list {
          display: flex;
          flex-direction: column;
          gap: 6px;
          max-height: 220px;
          overflow-y: auto;
          border-top: 1px solid rgba(255, 255, 255, 0.08);
          padding-top: 8px;
        }
        .row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 7px 8px;
          border-radius: 8px;
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.07);
          cursor: pointer;
        }
        .row:hover {
          background: rgba(124, 91, 245, 0.18);
          border-color: rgba(167, 139, 250, 0.45);
        }
        .row-info {
          min-width: 0;
          flex: 1;
        }
        .row-title {
          font-size: 11.5px;
          font-weight: 600;
          color: #f9fafb;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .row-meta {
          font-size: 10.5px;
          color: rgba(255, 255, 255, 0.6);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .muted {
          font-size: 11.5px;
          color: rgba(255, 255, 255, 0.65);
        }
      </style>
      <div class="card" id="card"></div>
    `;
    this.cardEl = this.shadow.getElementById('card') as HTMLDivElement;

    this.mount();
    window.addEventListener('hashchange', this.onRouteChange);
    window.addEventListener('popstate', this.onRouteChange);
    window.addEventListener('se:routechange', this.onRouteChange);
    this.bridge.onStreamsUpdated((updated) => {
      if (this.currentRoute && updated.videoId === this.currentRoute.videoId) {
        this.response = updated;
        this.probing = false;
        this.render();
      }
    });
    this.onRouteChange();
  }

  private mount(): void {
    const parent = document.body || document.documentElement;
    if (parent && !this.host.isConnected) {
      parent.appendChild(this.host);
    }
  }

  updateSettings(settings: AppSettings): void {
    const wasEnabled = this.settings.streamPicker.enabled;
    const changed =
      wasEnabled !== settings.streamPicker.enabled ||
      this.settings.streamPicker.preferredSubLang !== settings.streamPicker.preferredSubLang ||
      this.settings.streamPicker.preferCachedDebrid !== settings.streamPicker.preferCachedDebrid;
    this.settings = settings;
    if (!settings.streamPicker.enabled) {
      this.cardEl.classList.remove('visible');
      return;
    }
    if (!wasEnabled && !this.currentRoute) {
      this.onRouteChange();
      return;
    }
    if (changed && this.currentRoute) {
      void this.loadForRoute(this.currentRoute, false);
    }
  }

  private onRouteChange = (): void => {
    this.mount();
    if (!this.settings.streamPicker.enabled) {
      this.cardEl.classList.remove('visible');
      return;
    }

    const parsed = parseDetailRouteFromHash(window.location.hash || '');
    if (!parsed) {
      this.currentRoute = null;
      this.currentRouteKey = '';
      this.cardEl.classList.remove('visible');
      return;
    }

    const key = `${parsed.type}:${parsed.videoId}`;
    if (key === this.currentRouteKey) return;

    this.currentRouteKey = key;
    this.currentRoute = parsed;
    this.response = null;
    this.expanded = false;
    if (this.dismissedRouteKey === key) {
      this.cardEl.classList.remove('visible');
      return;
    }

    void this.loadForRoute(parsed, false);
  };

  private async loadForRoute(route: ParsedDetailRoute, probeTop: boolean): Promise<void> {
    const key = `${route.type}:${route.videoId}`;
    this.loading = !probeTop;
    this.probing = probeTop;
    this.render();

    try {
      const res = await this.bridge.getRecommendedStreams({
        type: route.type,
        imdbId: route.imdbId,
        videoId: route.videoId,
        probeTop,
      });
      if (this.currentRouteKey !== key) return;
      this.response = res;
    } catch {
      if (this.currentRouteKey !== key) return;
    } finally {
      if (this.currentRouteKey === key) {
        this.loading = false;
        this.probing = false;
        this.render();
      }
    }
  }

  private playStream(item: RankedStream): void {
    // Pre-warm torrent/HTTP immediately
    void this.bridge.prewarmStream(item.stream);

    // First try clicking the exact matching leaf stream row in Stremio's native UI
    // so Stremio's own core state & history stay 100% in sync.
    const rawDesc = (item.stream.title ?? item.stream.description ?? '').trim();
    const firstLine = rawDesc.split('\n')[0]?.trim();
    const secondLine = rawDesc.split('\n')[1]?.trim();
    if (firstLine && firstLine.length >= 6) {
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>(
          'a[class*="stream-container"], [class*="stream-container-"][tabindex], a[href^="#/player/"]',
        ),
      ).filter((el) => !el.querySelector('[class*="stream-container-"]'));
      const match = candidates.find((el) => {
        const text = el.textContent ?? '';
        if (!text.includes(firstLine)) return false;
        if (secondLine && secondLine.length >= 4 && !text.includes(secondLine)) return false;
        return !item.displayName || text.includes(item.displayName.split(' ')[0]);
      });
      if (match) {
        match.click();
        return;
      }
    }

    // Fallback: navigate straight to Stremio's player hash route
    if (item.playerHashUrl) {
      window.location.hash = item.playerHashUrl;
    }
  }

  private renderBadges(item: RankedStream): string {
    const pills: string[] = [];
    if (item.hasVerifiedPreferredSub) {
      const tag = item.hasVerifiedPreferredAss ? 'ASS' : 'Embedded';
      pills.push(`<span class="badge sub-ok">✓ ${escapeHtml(this.settings.streamPicker.preferredSubLang.toUpperCase())} (${tag})</span>`);
    } else if (item.hasPreferredSubHint) {
      pills.push(`<span class="badge sub-ok">Sub Hint (${escapeHtml(this.settings.streamPicker.preferredSubLang.toUpperCase())})</span>`);
    } else if (item.hasMultiSubHint) {
      pills.push(`<span class="badge">Multi-Sub</span>`);
    }

    if (item.isCachedDebrid) {
      pills.push(`<span class="badge cached">⚡ ${escapeHtml(item.debridProvider ?? 'Cached')}</span>`);
    } else if (item.seeders !== null) {
      pills.push(`<span class="badge">👤 ${item.seeders}</span>`);
    }

    if (item.resolution !== 'Unknown') {
      pills.push(`<span class="badge res">${escapeHtml(item.resolution)}${item.codec ? ` ${escapeHtml(item.codec)}` : ''}</span>`);
    }
    if (item.sizeLabel) {
      pills.push(`<span class="badge">${escapeHtml(item.sizeLabel)}</span>`);
    }
    return pills.join('');
  }

  private clearHoverTimer(): void {
    if (this.hoverTimer !== null) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
  }

  private render(): void {
    this.clearHoverTimer();
    if (!this.currentRoute || !this.settings.streamPicker.enabled) {
      this.cardEl.classList.remove('visible');
      return;
    }

    if (this.loading && !this.response) {
      this.cardEl.classList.add('visible');
      this.cardEl.innerHTML = `
        <div class="head">
          <div class="head-title">★ Recommended Stream</div>
          <button class="icon-btn" data-action="dismiss">×</button>
        </div>
        <div class="body"><div class="muted">Ranking streams &amp; checking embedded subtitles...</div></div>
      `;
      this.bindHandlers();
      return;
    }

    const rec = this.response?.recommended;
    if (!rec) {
      this.cardEl.classList.remove('visible');
      return;
    }

    const maxList = Math.max(5, Math.min(20, this.settings.streamPicker.maxProbeLookups || 12));
    const others = (this.response?.streams ?? []).slice(0, maxList);
    const listHtml = this.expanded
      ? `
        <div class="list" style="max-height:280px;overflow-y:auto;">
          ${others
            .map(
              (s, idx) => `
            <div class="row" data-play-idx="${idx}">
              <div class="row-info">
                <div class="row-title">#${idx + 1} · ${escapeHtml(s.displayName)}</div>
                <div class="row-meta">${escapeHtml(s.reasons.join(' · ') || s.displayTitle.slice(0, 60))}</div>
              </div>
              <div style="display:flex;gap:4px;align-items:center;">
                <button class="icon-btn" data-download-idx="${idx}" title="Download for offline viewing">↓</button>
                <button class="icon-btn" data-play-idx="${idx}">Play</button>
              </div>
            </div>
          `,
            )
            .join('')}
        </div>
      `
      : '';

    const prevListScrollTop = this.cardEl.querySelector<HTMLElement>('.list')?.scrollTop ?? 0;

    this.cardEl.classList.add('visible');
    this.cardEl.innerHTML = `
      <div class="head">
        <div class="head-title">★ Recommended Stream${this.response?.probedCount ? ` · ${this.response.probedCount} probed` : ''}</div>
        <div class="head-actions">
          <button class="icon-btn" data-action="probe" ${this.probing ? 'disabled' : ''} title="Fast-probe up to ${maxList} streams for exact embedded subtitle languages">
            ${this.probing ? 'Probing...' : `Probe ${maxList}`}
          </button>
          <button class="icon-btn" data-action="toggle-list">${this.expanded ? 'Less' : `Top ${others.length}`}</button>
          <button class="icon-btn" data-action="dismiss" title="Hide for this episode">×</button>
        </div>
      </div>
      <div class="body">
        <div class="stream-name">${escapeHtml(rec.displayName)}</div>
        <div class="stream-sub">${escapeHtml(rec.displayTitle || rec.addonName)}</div>
        <div class="badges">${this.renderBadges(rec)}</div>
        <div class="btn-row" style="display:flex;gap:6px;">
          <button class="play-btn" style="flex:1;" data-play-idx="0">▶ Play Recommended</button>
          <button class="icon-btn" style="padding:0 12px;font-size:13px;" data-download-idx="0" title="Download for offline viewing">↓ Offline</button>
        </div>
        ${listHtml}
      </div>
    `;
    const nextList = this.cardEl.querySelector<HTMLElement>('.list');
    if (nextList && prevListScrollTop > 0) {
      nextList.scrollTop = prevListScrollTop;
    }
    this.bindHandlers();
    this.annotateNativeStreamRows();
    window.setTimeout(() => this.annotateNativeStreamRows(), 350);
  }

  private annotateNativeStreamRows(): void {
    if (!this.currentRoute || !this.response || !this.settings.streamPicker.enabled) return;
    const verifiedStreams = this.response.streams.filter((s) => s.hasVerifiedPreferredSub);
    if (verifiedStreams.length === 0) return;

    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>(
        'a[class*="stream-container"], [class*="stream-container-"][tabindex], a[href^="#/player/"]',
      ),
    ).filter((el) => !el.querySelector('[class*="stream-container-"]'));
    if (candidates.length === 0) return;

    const langCode = (this.settings.streamPicker.preferredSubLang || 'ara').toUpperCase();

    for (const item of verifiedStreams) {
      const rawDesc = (item.stream.title ?? item.stream.description ?? '').trim();
      const firstLine = rawDesc.split('\n')[0]?.trim();
      if (!firstLine || firstLine.length < 6) continue;

      const match = candidates.find((el) => (el.textContent ?? '').includes(firstLine));
      if (!match || match.querySelector('.se-native-sub-badge')) continue;

      const badge = document.createElement('span');
      badge.className = 'se-native-sub-badge';
      badge.textContent = item.hasVerifiedPreferredAss
        ? `✓ ${langCode} (ASS)`
        : `✓ ${langCode} Embedded`;
      Object.assign(badge.style, {
        display: 'inline-block',
        marginLeft: '8px',
        padding: '2px 7px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: '700',
        background: 'rgba(34, 197, 94, 0.22)',
        color: '#86efac',
        border: '1px solid rgba(34, 197, 94, 0.45)',
        verticalAlign: 'middle',
        whiteSpace: 'nowrap',
      });
      match.appendChild(badge);
    }
  }

  private bindHandlers(): void {
    this.cardEl.querySelector('[data-action="dismiss"]')?.addEventListener('click', () => {
      this.dismissedRouteKey = this.currentRouteKey;
      this.cardEl.classList.remove('visible');
    });

    this.cardEl.querySelector('[data-action="probe"]')?.addEventListener('click', () => {
      if (this.currentRoute && !this.probing) {
        void this.loadForRoute(this.currentRoute, true);
      }
    });

    this.cardEl.querySelector('[data-action="toggle-list"]')?.addEventListener('click', () => {
      this.expanded = !this.expanded;
      this.render();
    });

    for (const el of Array.from(this.cardEl.querySelectorAll<HTMLButtonElement>('[data-download-idx]'))) {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const idx = Number(el.dataset.downloadIdx);
        const target = this.response?.streams[idx];
        if (!target || !this.currentRoute) return;
        el.disabled = true;
        el.textContent = '✓ Queued';
        const parts = this.currentRoute.videoId.split(':');
        const season = parts.length >= 3 ? Number(parts[1]) : undefined;
        const episode = parts.length >= 3 ? Number(parts[2]) : undefined;
        const pageTitle = (document.title || 'Stremio Video')
          .replace(/\s*[-–|]\s*Stremio.*$/i, '')
          .trim() || this.currentRoute.imdbId;
        void this.bridge
          .startDownload({
            title: pageTitle,
            imdbId: this.currentRoute.imdbId,
            type: this.currentRoute.type,
            season: Number.isFinite(season) ? season : undefined,
            episode: Number.isFinite(episode) ? episode : undefined,
            streamUrl: target.stream.url,
            infoHash: target.stream.infoHash,
            fileIdx: target.stream.fileIdx,
            filenameHint: target.stream.behaviorHints?.filename ?? target.displayTitle,
          })
          .catch(() => {
            el.disabled = false;
            el.textContent = '↓';
          });
      });
    }

    for (const el of Array.from(this.cardEl.querySelectorAll<HTMLElement>('[data-play-idx]'))) {
      el.addEventListener('mouseenter', () => {
        const idx = Number(el.dataset.playIdx);
        const item = this.response?.streams?.[idx];
        if (!item?.stream.url) return;
        this.clearHoverTimer();
        this.hoverTimer = window.setTimeout(() => {
          this.hoverTimer = null;
          void this.bridge.prewarmStream(item.stream);
        }, 150);
      });
      el.addEventListener('mouseleave', () => {
        this.clearHoverTimer();
      });
      el.addEventListener('click', (e) => {
        this.clearHoverTimer();
        e.stopPropagation();
        const idx = Number(el.dataset.playIdx);
        const item = this.response?.streams?.[idx];
        if (item) this.playStream(item);
      });
    }
  }

  dispose(): void {
    this.clearHoverTimer();
    window.removeEventListener('hashchange', this.onRouteChange);
    window.removeEventListener('popstate', this.onRouteChange);
    window.removeEventListener('se:routechange', this.onRouteChange);
    this.host.remove();
  }
}
