import { classifyStreamProbePolicy } from '../shared/streamScorer';
import type {
  AppSettings,
  EnhancedBridgeAPI,
  RankedStream,
  StreamPickerResponse,
} from '../shared/types';
import { escapeHtml, SE_ICONS, setOverlaySlotVar, UI_BASE_CSS } from './uiTheme';

interface ParsedDetailRoute {
  type: 'movie' | 'series';
  imdbId: string;
  videoId: string;
}

const GENERIC_PAGE_TITLE_RE = /^stremio(?:\s*[-–—:|]\s*freedom to stream)?$/i;

function extractDetailPageMetadata(imdbId: string): { title: string; poster?: string } {
  let title = '';
  const logoImg = document.querySelector<HTMLImageElement>(
    '[class*="meta-info-container"] img[class*="logo-"], [class*="meta-details"] img[class*="logo-"]',
  );
  const logoTitle = (logoImg?.getAttribute('title') || logoImg?.getAttribute('alt') || '').trim();
  if (logoTitle && !GENERIC_PAGE_TITLE_RE.test(logoTitle)) {
    title = logoTitle;
  }

  if (!title) {
    const titleSelectors = [
      '[class*="meta-info-container"] [class*="logo-placeholder"]',
      '[class*="meta-info-container"] [class*="name-"]',
      '[class*="meta-info-container"] [class*="title-"]',
      '[class*="meta-details"] h1',
      '[class*="meta-details"] [class*="name-"]',
    ];
    for (const sel of titleSelectors) {
      const text = document.querySelector<HTMLElement>(sel)?.textContent?.trim() ?? '';
      if (text && text.length >= 2 && text.length <= 160 && !GENERIC_PAGE_TITLE_RE.test(text)) {
        title = text;
        break;
      }
    }
  }

  if (!title) {
    const docTitle = (document.title || '')
      .replace(/\s*[-–—|]\s*Stremio.*$/i, '')
      .replace(/^Stremio\s*[-–—|]\s*/i, '')
      .trim();
    if (docTitle && !GENERIC_PAGE_TITLE_RE.test(docTitle) && !/^freedom to stream$/i.test(docTitle)) {
      title = docTitle;
    }
  }

  let poster: string | undefined;
  const posterImg = document.querySelector<HTMLImageElement>(
    `img[src*="metahub.space/poster"][src*="${imdbId}"], [class*="meta-info-container"] img[class*="poster-"]`,
  );
  if (posterImg?.src && /^https?:\/\//i.test(posterImg.src)) {
    poster = posterImg.src;
  } else if (/^tt\d+$/i.test(imdbId)) {
    poster = `https://images.metahub.space/poster/medium/${encodeURIComponent(imdbId)}/img`;
  }

  return { title: title || imdbId, poster };
}

function parseDetailRouteFromHash(hash: string): ParsedDetailRoute | null {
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
  private loadSeq = 0;
  private hoverTimer: number | null = null;
  private annotateTimer: number | null = null;
  private unsubStreamsUpdated: (() => void) | null = null;

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    initialSettings: AppSettings,
  ) {
    this.settings = initialSettings;

    this.host = document.createElement('div');
    this.host.id = 'stremio-enhanced-stream-picker';
    this.host.style.cssText =
      'position:fixed;right:24px;bottom:24px;z-index:2147483641;pointer-events:none;';

    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `
      <style>
        ${UI_BASE_CSS}

        .card {
          pointer-events: none;
          width: 382px;
          max-width: calc(100vw - 36px);
          border-radius: var(--se-radius-lg);
          background: rgba(18, 22, 31, 0.96);
          border: 1px solid var(--se-border-strong);
          box-shadow: var(--se-shadow-lg);
          backdrop-filter: blur(14px);
          color: var(--se-text);
          overflow: hidden;
          opacity: 0;
          visibility: hidden;
          transform: translateY(10px);
          transition: opacity 180ms var(--se-ease), transform 200ms var(--se-ease), visibility 180ms;
        }
        .card.visible {
          visibility: visible;
          opacity: 1;
          transform: translateY(0);
          pointer-events: auto;
        }
        .head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 12px 14px;
          border-bottom: 1px solid var(--se-border);
        }
        .head-title {
          min-width: 0;
          flex: 1;
          font-family: var(--se-font-display);
          font-size: 13px;
          font-weight: 700;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .head-title .accent {
          color: var(--se-accent);
        }
        .head-actions {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }
        .btn-sm {
          height: 28px;
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text-secondary);
          border-radius: var(--se-radius-sm);
          padding: 0 9px;
          font-size: 11.5px;
          font-weight: 600;
          white-space: nowrap;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          cursor: pointer;
          transition: background 140ms var(--se-ease), color 140ms var(--se-ease), border-color 140ms var(--se-ease);
        }
        .btn-sm:hover:not(:disabled) {
          background: rgba(255, 255, 255, 0.1);
          color: var(--se-text);
        }
        .btn-sm:disabled {
          opacity: 0.45;
          cursor: wait;
        }
        .body {
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .stream-name {
          font-family: var(--se-font-display);
          font-size: 14px;
          font-weight: 700;
          color: var(--se-text);
          line-height: 1.3;
          overflow-wrap: anywhere;
          word-break: break-word;
        }
        .stream-sub {
          font-size: 12px;
          color: var(--se-text-muted);
          line-height: 1.4;
          display: -webkit-box;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          overflow: hidden;
          overflow-wrap: anywhere;
          word-break: break-word;
          white-space: pre-line;
        }
        .meta-line {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 6px;
          font-size: 12px;
          font-weight: 600;
          color: var(--se-text-secondary);
          font-variant-numeric: tabular-nums;
        }
        .meta-sep {
          color: var(--se-text-subtle);
        }
        .meta-ok { color: var(--se-ok-text); }
        .meta-accent { color: var(--se-accent-hover); }
        .meta-warn { color: #fca5a5; }

        .btn-row {
          display: flex;
          align-items: center;
          gap: 8px;
          margin-top: 2px;
        }
        .play-btn {
          flex: 1;
          height: 36px;
          border: none;
          border-radius: var(--se-radius-sm);
          padding: 0 14px;
          background: var(--se-accent);
          color: var(--se-accent-ink);
          font-size: 12.5px;
          font-weight: 700;
          white-space: nowrap;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          cursor: pointer;
          transition: background 140ms var(--se-ease);
        }
        .play-btn:hover {
          background: var(--se-accent-hover);
        }
        .offline-btn {
          height: 36px;
          padding: 0 12px;
          border-radius: var(--se-radius-sm);
          border: 1px solid var(--se-border-strong);
          background: var(--se-bg-elevated);
          color: var(--se-text);
          font-size: 12px;
          font-weight: 600;
          white-space: nowrap;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          cursor: pointer;
          transition: background 140ms var(--se-ease);
        }
        .offline-btn:hover:not(:disabled) {
          background: rgba(255, 255, 255, 0.1);
        }
        .offline-btn:disabled {
          opacity: 0.6;
          cursor: default;
        }

        .list {
          display: flex;
          flex-direction: column;
          max-height: 256px;
          overflow-y: auto;
          border-top: 1px solid var(--se-border);
          margin-top: 4px;
          padding-top: 6px;
        }
        .row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 9px 8px;
          border-radius: var(--se-radius-sm);
          border-top: 1px solid var(--se-border);
          cursor: pointer;
          transition: background 130ms var(--se-ease);
        }
        .row:first-child { border-top: none; }
        .row:hover {
          background: var(--se-bg-hover);
        }
        .row-info {
          min-width: 0;
          flex: 1;
        }
        .row-title {
          font-size: 12.5px;
          font-weight: 600;
          color: var(--se-text);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .row-meta {
          font-size: 11.5px;
          color: var(--se-text-muted);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          margin-top: 2px;
          font-variant-numeric: tabular-nums;
        }
        .row-actions {
          display: flex;
          gap: 5px;
          align-items: center;
          flex-shrink: 0;
        }
        .muted {
          font-size: 12.5px;
          color: var(--se-text-muted);
        }
      </style>
      <div class="card" id="card"></div>
    `;
    this.cardEl = this.shadow.getElementById('card') as HTMLDivElement;

    this.mount();
    window.addEventListener('hashchange', this.onRouteChange);
    window.addEventListener('popstate', this.onRouteChange);
    window.addEventListener('se:routechange', this.onRouteChange);
    window.addEventListener('keydown', this.onKeyDown);
    this.unsubStreamsUpdated = this.bridge.onStreamsUpdated((updated) => {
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

  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.expanded) {
      this.expanded = false;
      this.render();
    }
  };

  private setCardVisible(visible: boolean): void {
    this.cardEl.classList.toggle('visible', visible);
    setOverlaySlotVar('--se-stream-picker-open', visible ? '1' : '0');
  }

  updateSettings(settings: AppSettings): void {
    const wasEnabled = this.settings.streamPicker.enabled;
    const changed =
      wasEnabled !== settings.streamPicker.enabled ||
      this.settings.streamPicker.preferredSubLang !== settings.streamPicker.preferredSubLang ||
      this.settings.streamPicker.preferCachedDebrid !== settings.streamPicker.preferCachedDebrid ||
      this.settings.streamPicker.maxProbeLookups !== settings.streamPicker.maxProbeLookups ||
      this.settings.streamPicker.stopAfterVerifiedCount !==
        settings.streamPicker.stopAfterVerifiedCount ||
      this.settings.streamPicker.probeCachedTorBox !== settings.streamPicker.probeCachedTorBox;
    this.settings = settings;
    if (!settings.streamPicker.enabled) {
      this.loadSeq++;
      this.currentRoute = null;
      this.currentRouteKey = '';
      this.response = null;
      this.loading = false;
      this.probing = false;
      this.setCardVisible(false);
      return;
    }
    if (!wasEnabled) {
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
      this.setCardVisible(false);
      return;
    }

    const parsed = parseDetailRouteFromHash(window.location.hash || '');
    if (!parsed) {
      this.currentRoute = null;
      this.currentRouteKey = '';
      this.setCardVisible(false);
      return;
    }

    const key = `${parsed.type}:${parsed.videoId}`;
    if (key === this.currentRouteKey) return;

    this.currentRouteKey = key;
    this.currentRoute = parsed;
    this.response = null;
    this.expanded = false;
    if (this.dismissedRouteKey === key) {
      this.setCardVisible(false);
      return;
    }

    void this.loadForRoute(parsed, false);
  };

  private async loadForRoute(route: ParsedDetailRoute, probeTop: boolean): Promise<void> {
    const key = `${route.type}:${route.videoId}`;
    const seq = ++this.loadSeq;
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
      if (seq !== this.loadSeq || this.currentRouteKey !== key) return;
      this.response = res;
    } catch {
      if (seq !== this.loadSeq || this.currentRouteKey !== key) return;
    } finally {
      if (seq === this.loadSeq && this.currentRouteKey === key) {
        this.loading = false;
        this.probing = false;
        this.render();
      }
    }
  }

  private playStream(item: RankedStream): void {
    if (!item.isUncachedDebrid) {
      void this.bridge.prewarmStream(item.stream, { userInitiated: true });
    }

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

    if (item.playerHashUrl) {
      window.location.hash = item.playerHashUrl;
    }
  }

  private renderMetadataLine(item: RankedStream): string {
    const parts: string[] = [];
    const lang = escapeHtml(this.settings.streamPicker.preferredSubLang.toUpperCase());

    if (item.hasVerifiedPreferredSub) {
      const tag = item.hasVerifiedPreferredAss ? 'ASS' : 'Embedded';
      parts.push(`<span class="meta-ok">Verified ${lang} (${tag})</span>`);
    } else if (!item.probedSubtitles && item.hasPreferredSubHint) {
      parts.push(`<span class="meta-ok">${lang} Sub Hint</span>`);
    } else if (!item.probedSubtitles && item.subHintTier === 'likely' && item.subHintReason) {
      parts.push(`<span>${escapeHtml(item.subHintReason)}</span>`);
    } else if (!item.probedSubtitles && item.hasMultiSubHint) {
      parts.push(`<span>Multi-Sub</span>`);
    } else if (!item.probedSubtitles && item.subHintTier === 'likely') {
      parts.push(`<span>Likely Multi-Sub</span>`);
    }

    if (item.isCachedDebrid) {
      parts.push(`<span class="meta-accent">${escapeHtml(item.debridProvider ?? 'Cached')}</span>`);
    } else if (item.isUncachedDebrid) {
      parts.push(`<span class="meta-warn">Uncached</span>`);
    }
    if (item.seeders !== null) {
      const cls = item.seeders <= 3 ? ' class="meta-warn"' : '';
      parts.push(`<span${cls}>${item.seeders} ${item.seeders === 1 ? 'seeder' : 'seeders'}</span>`);
    }

    if (item.resolution !== 'Unknown') {
      const resCls = item.resolution === 'SD' ? ' class="meta-warn"' : '';
      parts.push(`<span${resCls}>${escapeHtml(item.resolution)}${item.codec ? ` ${escapeHtml(item.codec)}` : ''}</span>`);
    }
    if (item.sizeLabel) {
      parts.push(`<span>${escapeHtml(item.sizeLabel)}</span>`);
    }
    return parts.join('<span class="meta-sep" aria-hidden="true">·</span>');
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
      this.setCardVisible(false);
      return;
    }

    if (this.loading && !this.response) {
      this.setCardVisible(true);
      this.cardEl.innerHTML = `
        <div class="head">
          <div class="head-title">Recommended Stream</div>
          <button class="btn-sm" data-action="dismiss" aria-label="Hide">${SE_ICONS.close}</button>
        </div>
        <div class="body"><div class="muted">Ranking streams and checking embedded subtitles...</div></div>
      `;
      this.bindHandlers();
      return;
    }

    const rec = this.response?.recommended;
    if (!rec) {
      this.setCardVisible(false);
      return;
    }

    const rawCap =
      typeof this.settings.streamPicker.maxProbeLookups === 'number'
        ? this.settings.streamPicker.maxProbeLookups
        : 10;
    const probeCap = Math.max(0, Math.min(30, rawCap));
    const maxList = Math.max(20, probeCap);
    const others = (this.response?.streams ?? []).slice(0, maxList);
    const allowTorBoxHints = this.settings.streamPicker.probeCachedTorBox !== false;
    const hasProbeableStream = others.some((s) => {
      if (s.stream.infoHash) return true;
      if (!s.stream.url || !/^https?:\/\//i.test(s.stream.url)) return false;
      const policy = classifyStreamProbePolicy(s.stream);
      if (policy === 'direct-fast' || policy === 'debrid-throttled') return true;
      if (policy === 'torbox-hint-only') {
        return allowTorBoxHints && s.isCachedDebrid && s.subHintTier !== 'none';
      }
      return false;
    });
    const slotSafeCount = this.response?.slotSafeSkippedCount ?? 0;
    const verifiedCount = this.response?.verifiedCount ?? 0;
    const earlyStopped = Boolean(this.response?.earlyStopped);
    const headStatusHtml =
      verifiedCount > 0
        ? ` <span class="se-mono" style="font-size:11px; color:var(--se-ok-text); font-weight:500;">· ${verifiedCount} verified${earlyStopped ? ' (stopped early)' : ''}</span>`
        : this.response?.probedCount
          ? ` <span class="se-mono" style="font-size:11px; color:var(--se-text-muted); font-weight:500;">· ${this.response.probedCount} checked</span>`
          : slotSafeCount > 0
            ? ` <span class="se-mono" style="font-size:11px; color:var(--se-text-muted); font-weight:500;">· Slot-safe</span>`
            : '';
    const probeBtnHtml = hasProbeableStream
      ? `<button class="btn-sm" data-action="probe" ${this.probing ? 'disabled' : ''} title="Check hinted streams 1-by-1 and stop once verified matches are found">
            ${this.probing ? 'Probing...' : 'Check Subs'}
          </button>`
      : '';
    const listHtml = this.expanded
      ? `
        <div class="list">
          ${others
            .map(
              (s, idx) => `
            <div class="row" data-play-idx="${idx}">
              <div class="row-info">
                <div class="row-title"><span class="se-mono" style="color:var(--se-text-muted);">#${idx + 1}</span> ${escapeHtml(s.displayName)}</div>
                <div class="row-meta">${escapeHtml(s.reasons.join(' · ') || s.displayTitle.slice(0, 60))}</div>
              </div>
              <div class="row-actions">
                <button class="btn-sm" data-download-idx="${idx}" title="Download for offline viewing" aria-label="Download stream">${SE_ICONS.download}</button>
                <button class="btn-sm" data-play-idx="${idx}">Play</button>
              </div>
            </div>
          `,
            )
            .join('')}
        </div>
      `
      : '';

    const prevListScrollTop = this.cardEl.querySelector<HTMLElement>('.list')?.scrollTop ?? 0;

    this.setCardVisible(true);
    this.cardEl.innerHTML = `
      <div class="head">
        <div class="head-title">Recommended Stream${headStatusHtml}</div>
        <div class="head-actions">
          ${probeBtnHtml}
          <button class="btn-sm" data-action="toggle-list">${this.expanded ? 'Less' : `Top ${others.length}`}</button>
          <button class="btn-sm" data-action="dismiss" title="Hide for this episode" aria-label="Hide">${SE_ICONS.close}</button>
        </div>
      </div>
      <div class="body">
        <div class="stream-name">${escapeHtml(rec.displayName)}</div>
        <div class="stream-sub">${escapeHtml(rec.displayTitle || rec.addonName)}</div>
        <div class="meta-line">${this.renderMetadataLine(rec)}</div>
        <div class="btn-row">
          <button class="play-btn" data-play-idx="0">${SE_ICONS.play} <span>Play Recommended</span></button>
          <button class="offline-btn" data-download-idx="0" title="Download for offline viewing">${SE_ICONS.download} <span>Offline</span></button>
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
    if (this.annotateTimer !== null) window.clearTimeout(this.annotateTimer);
    this.annotateTimer = window.setTimeout(() => {
      this.annotateTimer = null;
      this.annotateNativeStreamRows();
    }, 350);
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

      const label = document.createElement('span');
      label.className = 'se-native-sub-badge';
      label.textContent = item.hasVerifiedPreferredAss
        ? `· ${langCode} ASS`
        : `· ${langCode} Embedded`;
      Object.assign(label.style, {
        display: 'inline-block',
        marginLeft: '8px',
        fontSize: '11.5px',
        fontWeight: '600',
        color: '#86efac',
        verticalAlign: 'middle',
        whiteSpace: 'nowrap',
      });
      match.appendChild(label);
    }
  }

  private bindHandlers(): void {
    this.cardEl.querySelector('[data-action="dismiss"]')?.addEventListener('click', () => {
      this.dismissedRouteKey = this.currentRouteKey;
      this.setCardVisible(false);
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
        el.textContent = 'Queued';
        const parts = this.currentRoute.videoId.split(':');
        const season = parts.length >= 3 ? Number(parts[1]) : undefined;
        const episode = parts.length >= 3 ? Number(parts[2]) : undefined;
        const meta = extractDetailPageMetadata(this.currentRoute.imdbId);
        void this.bridge
          .startDownload({
            title: meta.title,
            imdbId: this.currentRoute.imdbId,
            type: this.currentRoute.type,
            season: Number.isFinite(season) ? season : undefined,
            episode: Number.isFinite(episode) ? episode : undefined,
            poster: meta.poster,
            streamUrl: target.stream.url,
            infoHash: target.stream.infoHash,
            fileIdx: target.stream.fileIdx,
            filenameHint: target.stream.behaviorHints?.filename ?? target.displayTitle,
          })
          .catch(() => {
            el.disabled = false;
            el.innerHTML = SE_ICONS.download;
          });
      });
    }

    for (const el of Array.from(this.cardEl.querySelectorAll<HTMLElement>('[data-play-idx]'))) {
      el.addEventListener('mouseenter', () => {
        const idx = Number(el.dataset.playIdx);
        const item = this.response?.streams?.[idx];
        if (!item?.stream.url) return;
        const policy = classifyStreamProbePolicy(item.stream);
        if (policy === 'torbox-hint-only' || policy === 'skip-uncached') return;
        this.clearHoverTimer();
        this.hoverTimer = window.setTimeout(() => {
          this.hoverTimer = null;
          void this.bridge.prewarmStream(item.stream, { userInitiated: false });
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
    if (this.annotateTimer !== null) {
      window.clearTimeout(this.annotateTimer);
      this.annotateTimer = null;
    }
    this.unsubStreamsUpdated?.();
    this.unsubStreamsUpdated = null;
    window.removeEventListener('hashchange', this.onRouteChange);
    window.removeEventListener('popstate', this.onRouteChange);
    window.removeEventListener('se:routechange', this.onRouteChange);
    window.removeEventListener('keydown', this.onKeyDown);
    setOverlaySlotVar('--se-stream-picker-open', '0');
    this.host.remove();
  }
}
