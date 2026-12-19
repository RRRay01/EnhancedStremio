import {
  buildOfflineLibraryViewModel,
  extractEpisodeDisplayName,
  extractOfflineMovieTitle,
  formatEpisodeTag,
  formatStorageBytes,
  type OfflineFilterMode,
  type OfflineSeriesGroup,
} from '../shared/offlineGrouping';
import type { DownloadItem, DownloadListResponse } from '../shared/types';
import { escapeHtml, SE_ICONS } from './uiTheme';

export interface OfflineLibraryViewState {
  downloads: DownloadListResponse;
  activeOfflineFilePath: string | null;
  playError: string;
  searchQuery: string;
  filter: OfflineFilterMode;
  selectedSeriesKey: string | null;
}

export interface OfflineLibraryViewCallbacks {
  onSearchChanged: (query: string) => void;
  onFilterChanged: (filter: OfflineFilterMode) => void;
  onSelectSeries: (seriesKey: string | null) => void;
  onChooseDirectory: () => void;
  onOpenFolder: () => void;
  onPlayItem: (id: string) => void;
  onStopOffline: () => void;
  onPauseDownload: (id: string) => void;
  onResumeDownload: (id: string) => void;
  onCancelDownload: (id: string) => void;
  onDeleteDownload: (id: string) => void;
}

const POSTER_PLAY_ICON =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72L19 12 8 5.14z"/></svg>';

function resolvePosterUrl(poster: string | undefined, imdbId: string | undefined): string | undefined {
  if (poster && /^https?:\/\//i.test(poster)) return poster;
  if (imdbId && /^tt\d+$/i.test(imdbId)) {
    return `https://images.metahub.space/poster/medium/${encodeURIComponent(imdbId)}/img`;
  }
  return undefined;
}

function renderPosterArt(
  poster: string | undefined,
  title: string,
  isSeries: boolean,
  imdbId?: string,
): string {
  const icon = isSeries ? SE_ICONS.tv : SE_ICONS.film;
  const resolvedPoster = resolvePosterUrl(poster, imdbId);
  if (resolvedPoster) {
    return `
      <img
        class="st-poster-img"
        src="${escapeHtml(resolvedPoster)}"
        alt="${escapeHtml(title)}"
        referrerpolicy="no-referrer"
        loading="lazy"
      />
      <div class="st-poster-fallback" style="display:none;" aria-hidden="true">
        ${icon}
        <span>${escapeHtml(title.slice(0, 36))}</span>
      </div>
    `;
  }
  return `
    <div class="st-poster-fallback" aria-hidden="true">
      ${icon}
      <span>${escapeHtml(title.slice(0, 36))}</span>
    </div>
  `;
}

function renderActiveQueueSection(activeItems: DownloadItem[]): string {
  if (activeItems.length === 0) return '';
  return `
    <section class="off-block">
      <div class="st-group-head">
        <h3 class="st-group-title">Download Queue</h3>
        <span class="off-block-meta se-tabular">${activeItems.length} item${activeItems.length === 1 ? '' : 's'}</span>
      </div>
      <div class="section">
        <div class="divider-list">
          ${activeItems
            .map((item) => {
              const pct =
                item.totalBytes > 0
                  ? Math.min(100, Math.round((item.bytesDownloaded / item.totalBytes) * 100))
                  : 0;
              const speedStr =
                item.status === 'downloading' && item.speedBytesPerSec > 0
                  ? `${formatStorageBytes(item.speedBytesPerSec)}/s`
                  : '';
              const etaStr =
                item.status === 'downloading' && item.etaSeconds
                  ? `${Math.floor(item.etaSeconds / 60)}m ${item.etaSeconds % 60}s left`
                  : '';
              const statusCls =
                item.status === 'downloading'
                  ? 'warn'
                  : item.status === 'error'
                    ? 'err'
                    : 'muted';
              const statusLabel =
                item.status === 'downloading'
                  ? `Downloading · ${pct}%`
                  : item.status === 'queued'
                    ? 'Queued'
                    : item.status === 'paused'
                      ? `Paused · ${pct}%`
                      : 'Failed';
              const statsLine = [
                `${formatStorageBytes(item.bytesDownloaded)}${item.totalBytes > 0 ? ` / ${formatStorageBytes(item.totalBytes)}` : ''}`,
                speedStr,
                etaStr,
              ]
                .filter(Boolean)
                .join(' · ');

              return `
                <div class="divider-row">
                  <div class="row" style="align-items:center;">
                    <div style="min-width:0; flex:1;">
                      <div class="lib-name" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
                      <div class="lib-sub se-tabular">${escapeHtml(statsLine)}</div>
                    </div>
                    <span class="se-status ${statusCls} se-tabular" style="flex-shrink:0;">${escapeHtml(statusLabel)}</span>
                    <div class="row-wrap" style="flex-shrink:0;">
                      ${
                        item.status === 'downloading' || item.status === 'queued'
                          ? `<button class="btn compact" type="button" data-dl-pause="${escapeHtml(item.id)}">${SE_ICONS.pause} Pause</button>`
                          : `<button class="btn compact primary" type="button" data-dl-resume="${escapeHtml(item.id)}">Resume</button>`
                      }
                      <button class="btn compact danger" type="button" data-dl-cancel="${escapeHtml(item.id)}">Cancel</button>
                    </div>
                  </div>
                  ${
                    item.error
                      ? `<div style="font-size:12px; color:var(--se-err-text); margin-top:6px; overflow-wrap:anywhere;">${escapeHtml(item.error)}</div>`
                      : ''
                  }
                  <div class="progress-track" style="margin-top:10px;">
                    <div class="progress-fill" style="width:${pct}%"></div>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    </section>
  `;
}

function renderSelectedSeriesDrawer(
  group: OfflineSeriesGroup,
  activeOfflineFilePath: string | null,
): string {
  const subNote =
    group.subtitleCount > 0
      ? `${group.subtitleCount} sub${group.subtitleCount === 1 ? '' : 's'}`
      : '';
  const metaLine = [
    `${group.episodes.length} episode${group.episodes.length === 1 ? '' : 's'}`,
    formatStorageBytes(group.totalBytes),
    subNote,
  ]
    .filter(Boolean)
    .join(' · ');

  return `
    <section class="off-series-drawer" aria-label="${escapeHtml(group.title)} episodes">
      <div class="off-series-drawer-head">
        <div class="off-series-drawer-thumb">
          ${renderPosterArt(group.poster, group.title, true, group.imdbId)}
        </div>
        <div style="min-width:0; flex:1;">
          <h3 class="off-series-drawer-title">${escapeHtml(group.title)}</h3>
          <div class="page-meta se-tabular" style="margin-top:3px;">${escapeHtml(metaLine)}</div>
        </div>
        <button class="btn compact" type="button" data-off-close-series aria-label="Close episodes list">
          ${SE_ICONS.close} Close
        </button>
      </div>
      <div class="off-ep-list">
        ${group.episodes
          .map((ep) => {
            const isPlaying = activeOfflineFilePath === ep.filePath;
            const epTag = formatEpisodeTag(ep);
            const epName = extractEpisodeDisplayName(ep, group.title);
            const epSize = formatStorageBytes(Math.max(ep.bytesDownloaded || 0, ep.totalBytes || 0));
            const epMeta = [
              epSize,
              ep.subtitlePaths.length > 0 ? `${ep.subtitlePaths.length} sub` : '',
            ]
              .filter(Boolean)
              .join(' · ');
            return `
              <div class="off-ep-row ${isPlaying ? 'playing' : ''}">
                <div class="off-ep-info">
                  <span class="off-ep-code se-mono">${escapeHtml(epTag || 'EP')}</span>
                  <span class="off-ep-name" title="${escapeHtml(ep.title)}">${escapeHtml(epName)}</span>
                  <span class="off-ep-size se-tabular">${escapeHtml(epMeta)}</span>
                </div>
                <div class="off-ep-actions">
                  ${
                    isPlaying
                      ? `<button class="btn compact" type="button" data-dl-stop-offline="1">Stop</button>`
                      : `<button class="btn compact primary" type="button" data-dl-play="${escapeHtml(ep.id)}">${SE_ICONS.play} Play</button>`
                  }
                  <button class="btn compact danger icon-only" type="button" data-dl-delete="${escapeHtml(ep.id)}" title="Delete episode" aria-label="Delete ${escapeHtml(ep.title)}">${SE_ICONS.trash}</button>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}

export function buildOfflineLibraryContentHtml(state: OfflineLibraryViewState): string {
  const vm = buildOfflineLibraryViewModel(
    state.downloads.items,
    state.searchQuery,
    state.filter,
  );
  const hasAnyRendered =
    vm.activeItems.length > 0 || vm.seriesGroups.length > 0 || vm.movieItems.length > 0;

  if (!hasAnyRendered) {
    const emptyText =
      state.downloads.items.length === 0
        ? 'No offline videos saved yet. Open any movie or episode and click Offline on the Recommended Stream card to save it here for instant local playback.'
        : state.searchQuery.trim()
          ? `No offline videos match "${state.searchQuery.trim()}".`
          : 'No offline videos in this category yet.';
    return `
      <div class="off-empty-state">
        <div class="off-empty-icon">${SE_ICONS.download}</div>
        <h3 class="off-empty-title">${state.downloads.items.length === 0 ? 'Your Offline Library is empty' : 'Nothing matching this view'}</h3>
        <p class="off-empty-copy">${escapeHtml(emptyText)}</p>
      </div>
    `;
  }

  const selectedSeries = state.selectedSeriesKey
    ? vm.seriesGroups.find((g) => g.key === state.selectedSeriesKey) ?? null
    : null;

  // Build unified Stremio-style 2:3 poster cards (Series + Movies together, identical to Stremio's native Library grid)
  const posterCards: string[] = [];

  for (const group of vm.seriesGroups) {
    const isSelected = selectedSeries?.key === group.key;
    const isPlayingAny = group.episodes.some((ep) => ep.filePath === state.activeOfflineFilePath);
    const firstEp = group.episodes[0];
    const singleEp = group.episodes.length === 1;
    const epBadge = `+${group.episodes.length}`;
    const subLabel = `${group.episodes.length} ep${group.episodes.length === 1 ? '' : 's'} · ${formatStorageBytes(group.totalBytes)}`;

    posterCards.push(`
      <article class="st-poster-card ${isSelected || isPlayingAny ? 'selected' : ''}" data-off-series-card="${escapeHtml(group.key)}">
        <div class="st-poster-frame">
          ${renderPosterArt(group.poster, group.title, true, group.imdbId)}
          <span class="st-badge-check" title="Saved offline" aria-hidden="true">${SE_ICONS.check}</span>
          <span class="st-badge-count se-tabular" title="${group.episodes.length} saved episodes">${escapeHtml(epBadge)}</span>
          ${
            singleEp && firstEp
              ? `<button class="st-poster-delete" type="button" data-dl-delete="${escapeHtml(firstEp.id)}" title="Delete ${escapeHtml(group.title)}" aria-label="Delete ${escapeHtml(group.title)}">${SE_ICONS.trash}</button>`
              : ''
          }
          <button
            class="st-play-circle ${isPlayingAny ? 'playing' : ''}"
            type="button"
            ${
              singleEp && firstEp && !isPlayingAny
                ? `data-dl-play="${escapeHtml(firstEp.id)}" aria-label="Play ${escapeHtml(group.title)}"`
                : isPlayingAny
                  ? `data-dl-stop-offline="1" aria-label="Stop ${escapeHtml(group.title)}"`
                  : `data-off-open-series="${escapeHtml(group.key)}" aria-label="View episodes for ${escapeHtml(group.title)}"`
            }
          >
            ${isPlayingAny ? SE_ICONS.pause : POSTER_PLAY_ICON}
          </button>
          <div class="st-poster-progress"><div class="st-poster-progress-fill" style="width:${isPlayingAny ? '100' : '100'}%;"></div></div>
        </div>
        <button class="st-poster-title-btn" type="button" data-off-open-series="${escapeHtml(group.key)}" title="${escapeHtml(group.title)}">
          <span class="st-poster-title">${escapeHtml(group.title)}</span>
          <span class="st-poster-sub se-tabular">${escapeHtml(subLabel)}</span>
        </button>
      </article>
    `);
  }

  for (const item of vm.movieItems) {
    const isPlaying = state.activeOfflineFilePath === item.filePath;
    const displayTitle = extractOfflineMovieTitle(item);
    const sizeText = formatStorageBytes(Math.max(item.bytesDownloaded || 0, item.totalBytes || 0));
    const subLabel = [
      sizeText,
      item.subtitlePaths.length > 0 ? `${item.subtitlePaths.length} sub` : '',
    ]
      .filter(Boolean)
      .join(' · ');

    posterCards.push(`
      <article class="st-poster-card ${isPlaying ? 'selected' : ''}">
        <div class="st-poster-frame">
          ${renderPosterArt(item.poster, displayTitle, false, item.imdbId)}
          <span class="st-badge-check" title="Saved offline" aria-hidden="true">${SE_ICONS.check}</span>
          <button class="st-poster-delete" type="button" data-dl-delete="${escapeHtml(item.id)}" title="Delete ${escapeHtml(displayTitle)}" aria-label="Delete ${escapeHtml(displayTitle)}">${SE_ICONS.trash}</button>
          <button
            class="st-play-circle ${isPlaying ? 'playing' : ''}"
            type="button"
            ${
              isPlaying
                ? `data-dl-stop-offline="1" aria-label="Stop ${escapeHtml(displayTitle)}"`
                : `data-dl-play="${escapeHtml(item.id)}" aria-label="Play ${escapeHtml(displayTitle)}"`
            }
          >
            ${isPlaying ? SE_ICONS.pause : POSTER_PLAY_ICON}
          </button>
          ${isPlaying ? '<div class="st-poster-progress"><div class="st-poster-progress-fill" style="width:100%;"></div></div>' : ''}
        </div>
        <button
          class="st-poster-title-btn"
          type="button"
          ${isPlaying ? 'data-dl-stop-offline="1"' : `data-dl-play="${escapeHtml(item.id)}"`}
          title="${escapeHtml(displayTitle)}"
        >
          <span class="st-poster-title">${escapeHtml(displayTitle)}</span>
          <span class="st-poster-sub se-tabular">${escapeHtml(subLabel)}</span>
        </button>
      </article>
    `);
  }

  const posterGridHtml =
    posterCards.length > 0
      ? `<div class="st-poster-grid">${posterCards.join('')}</div>`
      : '';

  const drawerHtml = selectedSeries
    ? renderSelectedSeriesDrawer(selectedSeries, state.activeOfflineFilePath)
    : '';

  return `${renderActiveQueueSection(vm.activeItems)}${drawerHtml}${posterGridHtml}`;
}

export function renderOfflineLibraryView(
  container: HTMLElement,
  state: OfflineLibraryViewState,
  callbacks: OfflineLibraryViewCallbacks,
): void {
  const vm = buildOfflineLibraryViewModel(state.downloads.items, '', 'all');
  const queueTotal = state.downloads.items.filter(
    (i) => i.status !== 'completed' && i.status !== 'cancelled',
  ).length;
  const summaryParts = [
    `${vm.completedCount} saved`,
    formatStorageBytes(vm.totalStoredBytes),
    vm.activeCount > 0 ? `${vm.activeCount} downloading` : '',
    state.downloads.directory || '',
  ].filter(Boolean);

  const filters: Array<{ id: OfflineFilterMode; label: string }> = [
    { id: 'all', label: `All (${vm.completedCount + queueTotal})` },
    { id: 'movies', label: `Movies (${vm.movieCount})` },
    { id: 'series', label: `Series (${vm.seriesCount})` },
    { id: 'active', label: `Queue (${queueTotal})` },
  ];

  container.innerHTML = `
    <div class="st-library-shell">
      <div class="st-filter-bar">
        <div class="st-filter-tabs" role="tablist" aria-label="Filter offline library">
          ${filters
            .map(
              (f) =>
                `<button class="st-filter-pill ${state.filter === f.id ? 'active' : ''}" type="button" data-off-filter="${f.id}">${escapeHtml(f.label)}</button>`,
            )
            .join('')}
        </div>
        <div class="st-filter-right">
          <div class="st-search-pill-wrap">
            <span class="st-search-pill-icon">${SE_ICONS.search}</span>
            <input
              class="st-search-pill-input"
              type="search"
              placeholder="Search offline..."
              value="${escapeHtml(state.searchQuery)}"
              data-off-search
              aria-label="Search offline videos"
            />
          </div>
          <button class="btn compact" type="button" data-dl-choose-dir>${SE_ICONS.folder} Folder</button>
          <button class="btn compact" type="button" data-dl-open-folder>Open</button>
        </div>
      </div>

      <div class="off-dir-line se-tabular" title="${escapeHtml(summaryParts.join(' · '))}">
        ${escapeHtml(summaryParts.join(' · '))}
      </div>

      ${
        state.playError
          ? `<div class="off-error-banner">${escapeHtml(state.playError)}</div>`
          : ''
      }

      <div class="off-content" data-off-content>
        ${buildOfflineLibraryContentHtml(state)}
      </div>
    </div>
  `;

  container.querySelector('[data-dl-choose-dir]')?.addEventListener('click', () => {
    callbacks.onChooseDirectory();
  });
  container.querySelector('[data-dl-open-folder]')?.addEventListener('click', () => {
    callbacks.onOpenFolder();
  });

  for (const btn of Array.from(container.querySelectorAll<HTMLButtonElement>('[data-off-filter]'))) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.offFilter as OfflineFilterMode | undefined;
      if (next) callbacks.onFilterChanged(next);
    });
  }

  const searchInput = container.querySelector<HTMLInputElement>('[data-off-search]');
  searchInput?.addEventListener('input', () => {
    callbacks.onSearchChanged(searchInput.value);
  });

  const contentEl = container.querySelector<HTMLElement>('[data-off-content]');
  if (contentEl) {
    contentEl.dataset.selectedSeriesKey = state.selectedSeriesKey ?? '';
    // CSP-safe poster fallback when image loading fails (inline onerror is blocked by CSP)
    contentEl.addEventListener(
      'error',
      (ev) => {
        const target = ev.target;
        if (target instanceof HTMLImageElement && target.classList.contains('st-poster-img')) {
          target.style.display = 'none';
          const fallback = target.nextElementSibling as HTMLElement | null;
          if (fallback?.classList.contains('st-poster-fallback')) {
            fallback.style.display = 'flex';
          }
        }
      },
      true,
    );
  }
  contentEl?.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('[data-off-close-series]')) {
      callbacks.onSelectSeries(null);
      return;
    }
    if (target.closest('[data-dl-stop-offline]')) {
      callbacks.onStopOffline();
      return;
    }
    const deleteBtn = target.closest<HTMLButtonElement>('[data-dl-delete]');
    if (deleteBtn?.dataset.dlDelete) {
      e.stopPropagation();
      callbacks.onDeleteDownload(deleteBtn.dataset.dlDelete);
      return;
    }
    const playBtn = target.closest<HTMLButtonElement>('[data-dl-play]');
    if (playBtn?.dataset.dlPlay) {
      e.stopPropagation();
      callbacks.onPlayItem(playBtn.dataset.dlPlay);
      return;
    }
    const openSeriesBtn = target.closest<HTMLElement>('[data-off-open-series]');
    if (openSeriesBtn?.dataset.offOpenSeries) {
      const key = openSeriesBtn.dataset.offOpenSeries;
      const currentSelected = contentEl.dataset.selectedSeriesKey || null;
      callbacks.onSelectSeries(currentSelected === key ? null : key);
      return;
    }
    const pauseBtn = target.closest<HTMLButtonElement>('[data-dl-pause]');
    if (pauseBtn?.dataset.dlPause) {
      callbacks.onPauseDownload(pauseBtn.dataset.dlPause);
      return;
    }
    const resumeBtn = target.closest<HTMLButtonElement>('[data-dl-resume]');
    if (resumeBtn?.dataset.dlResume) {
      callbacks.onResumeDownload(resumeBtn.dataset.dlResume);
      return;
    }
    const cancelBtn = target.closest<HTMLButtonElement>('[data-dl-cancel]');
    if (cancelBtn?.dataset.dlCancel) {
      callbacks.onCancelDownload(cancelBtn.dataset.dlCancel);
    }
  });
}

export function updateOfflineLibraryContentOnly(
  container: HTMLElement,
  state: OfflineLibraryViewState,
): void {
  const contentEl = container.querySelector<HTMLElement>('[data-off-content]');
  if (contentEl) {
    contentEl.dataset.selectedSeriesKey = state.selectedSeriesKey ?? '';
    contentEl.innerHTML = buildOfflineLibraryContentHtml(state);
  }
}
