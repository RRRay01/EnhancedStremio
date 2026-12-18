import {
  buildOfflineLibraryViewModel,
  extractEpisodeDisplayName,
  formatEpisodeTag,
  formatStorageBytes,
  type OfflineFilterMode,
} from '../shared/offlineGrouping';
import type { DownloadItem, DownloadListResponse } from '../shared/types';
import { escapeHtml, SE_ICONS } from './uiTheme';

export interface OfflineLibraryViewState {
  downloads: DownloadListResponse;
  activeOfflineFilePath: string | null;
  playError: string;
  searchQuery: string;
  filter: OfflineFilterMode;
}

export interface OfflineLibraryViewCallbacks {
  onSearchChanged: (query: string) => void;
  onFilterChanged: (filter: OfflineFilterMode) => void;
  onChooseDirectory: () => void;
  onOpenFolder: () => void;
  onPlayItem: (id: string) => void;
  onStopOffline: () => void;
  onPauseDownload: (id: string) => void;
  onResumeDownload: (id: string) => void;
  onCancelDownload: (id: string) => void;
  onDeleteDownload: (id: string) => void;
}

function renderPosterThumb(poster: string | undefined, title: string, isSeries: boolean): string {
  const icon = isSeries ? SE_ICONS.tv : SE_ICONS.film;
  if (poster) {
    return `
      <div class="off-poster-wrap">
        <img
          class="off-poster-img"
          src="${escapeHtml(poster)}"
          alt="${escapeHtml(title)}"
          referrerpolicy="no-referrer"
          loading="lazy"
          onerror="this.style.display='none';this.nextElementSibling.style.display='flex';"
        />
        <div class="off-poster-fallback" style="display:none;" aria-hidden="true">
          ${icon}
          <span>${escapeHtml(title.slice(0, 28))}</span>
        </div>
      </div>
    `;
  }
  return `
    <div class="off-poster-wrap">
      <div class="off-poster-fallback" aria-hidden="true">
        ${icon}
        <span>${escapeHtml(title.slice(0, 28))}</span>
      </div>
    </div>
  `;
}

function renderActiveQueueSection(activeItems: DownloadItem[]): string {
  if (activeItems.length === 0) return '';
  return `
    <section class="off-block">
      <div class="off-block-head">
        <h3 class="off-block-title">Download Queue</h3>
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

  const seriesHtml =
    vm.seriesGroups.length > 0
      ? `
        <section class="off-block">
          <div class="off-block-head">
            <h3 class="off-block-title">Series</h3>
            <span class="off-block-meta se-tabular">${vm.seriesGroups.length} show${vm.seriesGroups.length === 1 ? '' : 's'}</span>
          </div>
          <div class="off-series-grid">
            ${vm.seriesGroups
              .map((group) => {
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
                  <article class="off-series-card">
                    <div class="off-series-top">
                      ${renderPosterThumb(group.poster, group.title, true)}
                      <div class="off-series-meta">
                        <h4 class="off-card-title" title="${escapeHtml(group.title)}">${escapeHtml(group.title)}</h4>
                        <div class="off-card-sub se-tabular">${escapeHtml(metaLine)}</div>
                      </div>
                    </div>
                    <div class="off-ep-list">
                      ${group.episodes
                        .map((ep) => {
                          const isPlaying = state.activeOfflineFilePath === ep.filePath;
                          const epTag = formatEpisodeTag(ep);
                          const epName = extractEpisodeDisplayName(ep, group.title);
                          const epSize = formatStorageBytes(
                            Math.max(ep.bytesDownloaded || 0, ep.totalBytes || 0),
                          );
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
                  </article>
                `;
              })
              .join('')}
          </div>
        </section>
      `
      : '';

  const moviesHtml =
    vm.movieItems.length > 0
      ? `
        <section class="off-block">
          <div class="off-block-head">
            <h3 class="off-block-title">Movies &amp; Videos</h3>
            <span class="off-block-meta se-tabular">${vm.movieItems.length} video${vm.movieItems.length === 1 ? '' : 's'}</span>
          </div>
          <div class="off-movie-grid">
            ${vm.movieItems
              .map((item) => {
                const isPlaying = state.activeOfflineFilePath === item.filePath;
                const sizeText = formatStorageBytes(
                  Math.max(item.bytesDownloaded || 0, item.totalBytes || 0),
                );
                const metaText = [
                  sizeText,
                  item.subtitlePaths.length > 0
                    ? `${item.subtitlePaths.length} sub${item.subtitlePaths.length === 1 ? '' : 's'}`
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ');

                return `
                  <article class="off-movie-card ${isPlaying ? 'playing' : ''}">
                    ${renderPosterThumb(item.poster, item.title, false)}
                    <div class="off-movie-body">
                      <h4 class="off-card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</h4>
                      <div class="off-card-sub se-tabular">${escapeHtml(metaText)}</div>
                      <div class="off-card-actions">
                        ${
                          isPlaying
                            ? `<button class="btn compact" style="flex:1;" type="button" data-dl-stop-offline="1">Stop Offline</button>`
                            : `<button class="btn compact primary" style="flex:1;" type="button" data-dl-play="${escapeHtml(item.id)}">${SE_ICONS.play} Play Offline</button>`
                        }
                        <button class="btn compact danger icon-only" type="button" data-dl-delete="${escapeHtml(item.id)}" title="Delete file" aria-label="Delete ${escapeHtml(item.title)}">${SE_ICONS.trash}</button>
                      </div>
                    </div>
                  </article>
                `;
              })
              .join('')}
          </div>
        </section>
      `
      : '';

  return `${renderActiveQueueSection(vm.activeItems)}${seriesHtml}${moviesHtml}`;
}

export function renderOfflineLibraryView(
  container: HTMLElement,
  state: OfflineLibraryViewState,
  callbacks: OfflineLibraryViewCallbacks,
): void {
  const vm = buildOfflineLibraryViewModel(state.downloads.items, '', 'all');
  const summaryParts = [
    `${vm.completedCount} saved`,
    formatStorageBytes(vm.totalStoredBytes),
    vm.activeCount > 0 ? `${vm.activeCount} downloading` : '',
  ].filter(Boolean);

  const filters: Array<{ id: OfflineFilterMode; label: string }> = [
    { id: 'all', label: `All (${vm.completedCount + vm.activeCount})` },
    { id: 'movies', label: `Movies (${vm.movieCount})` },
    { id: 'series', label: `Series (${vm.seriesCount})` },
    { id: 'active', label: `Queue (${state.downloads.items.filter((i) => i.status !== 'completed' && i.status !== 'cancelled').length})` },
  ];

  container.innerHTML = `
    <div class="page-shell">
      <header class="page-head">
        <div class="page-head-main">
          <h2 class="page-title">Offline Library</h2>
          <div class="page-meta se-tabular">${escapeHtml(summaryParts.join(' · '))}</div>
        </div>
        <div class="row-wrap">
          <button class="btn" type="button" data-dl-choose-dir>${SE_ICONS.folder} Change Folder</button>
          <button class="btn" type="button" data-dl-open-folder>Open Folder</button>
        </div>
      </header>

      <div class="off-toolbar">
        <div class="segmented" role="tablist" aria-label="Filter offline library">
          ${filters
            .map(
              (f) =>
                `<button class="seg-btn ${state.filter === f.id ? 'active' : ''}" type="button" data-off-filter="${f.id}">${escapeHtml(f.label)}</button>`,
            )
            .join('')}
        </div>
        <div class="off-search-wrap">
          <span class="off-search-icon">${SE_ICONS.search}</span>
          <input
            class="input off-search-input"
            type="search"
            placeholder="Search saved movies or episodes..."
            value="${escapeHtml(state.searchQuery)}"
            data-off-search
            aria-label="Search offline videos"
          />
        </div>
      </div>

      <div class="off-dir-line se-mono" title="${escapeHtml(state.downloads.directory || 'Default Videos folder')}">
        Saved in ${escapeHtml(state.downloads.directory || 'Default Videos folder')}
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
  contentEl?.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('[data-dl-stop-offline]')) {
      callbacks.onStopOffline();
      return;
    }
    const playBtn = target.closest<HTMLButtonElement>('[data-dl-play]');
    if (playBtn?.dataset.dlPlay) {
      callbacks.onPlayItem(playBtn.dataset.dlPlay);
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
      return;
    }
    const deleteBtn = target.closest<HTMLButtonElement>('[data-dl-delete]');
    if (deleteBtn?.dataset.dlDelete) {
      callbacks.onDeleteDownload(deleteBtn.dataset.dlDelete);
    }
  });
}

export function updateOfflineLibraryContentOnly(
  container: HTMLElement,
  state: OfflineLibraryViewState,
): void {
  const contentEl = container.querySelector<HTMLElement>('[data-off-content]');
  if (contentEl) {
    contentEl.innerHTML = buildOfflineLibraryContentHtml(state);
  }
}
