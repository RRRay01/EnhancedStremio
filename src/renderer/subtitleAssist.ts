import {
  rankSubtitleTracks,
  type RankedSubtitleTrack,
} from '../shared/subtitleRanker';
import type { AnimeUpscalePreset, AppSettings, EnhancedBridgeAPI, MediaContext } from '../shared/types';
import type { PlaybackTracker } from './playbackTracker';
import type { SubtitleFixer } from './subtitleFixer';

const PREFS_STORAGE_KEY = 'se_sub_series_prefs_v1';
const MAX_SAVED_SERIES_PREFS = 200;

interface SeriesSubPref {
  kind: 'embedded' | 'external';
  origin?: string;
  updatedAt: number;
}

const ANIME_PRESET_CYCLE: AnimeUpscalePreset[] = ['off', 'mode_a', 'mode_aa', 'mode_b', 'mode_ca'];
const ANIME_PRESET_LABELS: Record<AnimeUpscalePreset, string> = {
  off: 'Off',
  mode_a: 'Mode A (Fast)',
  mode_aa: 'Mode A+A (Quality)',
  mode_b: 'Mode B (Soft/Deblur)',
  mode_ca: 'Mode C+A (Denoise)',
};

function isEditableTarget(e: KeyboardEvent): boolean {
  for (const node of e.composedPath()) {
    if (node instanceof HTMLElement) {
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 1. Smart Auto-Pick Best Subtitle on Play (embedded preferred-lang first, then release-matched external).
 * 2. One-key `V` subtitle cycling with a crisp 2.5s toast + instant `Auto-Sync` button.
 * 3. Per-series remembered subtitle provider preference.
 * 4. Enriches Stremio's native `Subtitles Variants` menu rows with release/format/`#1 Best`/`Tried` badges.
 * 5. Anime4K auto-enable for anime + `Ctrl+Shift+U` quick-cycle hotkey.
 */
export class SubtitleAssist {
  private settings: AppSettings;
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly toastEl: HTMLDivElement;
  private toastTimer: number | null = null;

  private currentMediaKey = '';
  private currentMedia: MediaContext | null = null;
  private autoPickedForMedia = false;
  private readonly triedTrackIds = new Set<string>();
  private autoPickPollTimer: number | null = null;
  private activeAnimePreset: AnimeUpscalePreset = 'off';

  private onRunAutoSync?: () => Promise<void>;

  constructor(
    private readonly bridge: EnhancedBridgeAPI,
    private readonly tracker: PlaybackTracker,
    private readonly subtitleFixer: SubtitleFixer,
    initialSettings: AppSettings,
  ) {
    this.settings = initialSettings;
    this.activeAnimePreset = initialSettings.player.animeUpscalePreset;

    this.host = document.createElement('div');
    this.host.id = 'se-subtitle-assist-toast';
    Object.assign(this.host.style, {
      position: 'fixed',
      left: '24px',
      bottom: '92px',
      zIndex: '2147483645',
      pointerEvents: 'none',
    });

    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; }
        .toast {
          pointer-events: auto;
          display: none;
          align-items: center;
          gap: 10px;
          padding: 9px 14px;
          border-radius: 11px;
          background: rgba(15, 14, 24, 0.94);
          border: 1px solid rgba(167, 139, 250, 0.45);
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
          color: #f4f4f8;
          font-size: 12.5px;
          backdrop-filter: blur(10px);
        }
        .toast.visible { display: inline-flex; }
        .badge {
          font-size: 10px;
          font-weight: 700;
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(123, 91, 245, 0.28);
          color: #d8c8ff;
          border: 1px solid rgba(167, 139, 250, 0.4);
          white-space: nowrap;
        }
        .text {
          font-weight: 600;
          color: #ffffff;
          max-width: 340px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .btn {
          border: 1px solid rgba(255, 255, 255, 0.16);
          background: rgba(255, 255, 255, 0.08);
          color: #f4f4f8;
          border-radius: 7px;
          padding: 4px 9px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
          white-space: nowrap;
        }
        .btn:hover { background: rgba(123, 91, 245, 0.55); border-color: rgba(167, 139, 250, 0.7); }
      </style>
      <div class="toast" id="toast"></div>
    `;
    this.toastEl = this.shadow.getElementById('toast') as HTMLDivElement;
  }

  setOnRunAutoSync(cb: () => Promise<void>): void {
    this.onRunAutoSync = cb;
  }

  mount(): void {
    document.documentElement.appendChild(this.host);

    document.addEventListener('fullscreenchange', () => {
      const target = document.fullscreenElement || document.documentElement;
      if (this.host.parentElement !== target) {
        target.appendChild(this.host);
      }
    });

    window.addEventListener('keydown', this.handleKeyDown, true);

    this.tracker.on('media', (snap) => {
      this.onMediaChanged(snap.media, snap.isPlayerRoute);
    });
    this.tracker.on('state', (snap) => {
      if (!snap.isPlayerRoute) {
        this.clearAutoPickPoll();
        this.currentMediaKey = '';
      }
    });
  }

  updateSettings(next: AppSettings): void {
    this.settings = next;
    if (!next.player.animeUpscaleAutoForAnime) {
      this.activeAnimePreset = next.player.animeUpscalePreset;
    } else if (this.currentMedia) {
      void this.syncAnimeUpscaleForMedia(this.currentMedia);
    }
  }

  private onMediaChanged(media: MediaContext | null, isPlayerRoute: boolean): void {
    this.clearAutoPickPoll();
    this.currentMedia = media;
    if (!media || !isPlayerRoute) {
      this.currentMediaKey = '';
      return;
    }

    const key = `${media.rawId}:${media.season ?? 0}:${media.episode ?? 0}`;
    if (key === this.currentMediaKey) return;
    this.currentMediaKey = key;
    this.autoPickedForMedia = false;
    this.triedTrackIds.clear();

    // Auto-apply Anime4K for anime if enabled
    void this.syncAnimeUpscaleForMedia(media);

    // Poll briefly for Stremio Web's subtitle tracks to finish loading, then Smart Auto-Pick
    if (this.settings.subtitles.smartAutoPick) {
      let attempts = 0;
      this.autoPickPollTimer = window.setInterval(() => {
        attempts++;
        if (attempts > 20 || this.autoPickedForMedia) {
          this.clearAutoPickPoll();
          return;
        }
        const ranked = this.getRankedPreferredTracks();
        if (ranked.length > 0) {
          this.autoPickedForMedia = true;
          this.clearAutoPickPoll();
          const best = ranked[0];
          const currentSelected = this.subtitleFixer.getActiveSelectedSubtitleId();
          if (currentSelected !== best.track.id) {
            this.subtitleFixer.selectSubtitleTrack(best.track.kind, best.track.id);
          }
          this.showToast(
            'AUTO SUB',
            `${best.displayLabel} (1/${ranked.length})`,
            ranked.length > 1,
            best.track.kind === 'external',
          );
        }
      }, 650);
    }
  }

  private clearAutoPickPoll(): void {
    if (this.autoPickPollTimer !== null) {
      clearInterval(this.autoPickPollTimer);
      this.autoPickPollTimer = null;
    }
  }

  private async syncAnimeUpscaleForMedia(media: MediaContext): Promise<void> {
    if (!this.settings.player.useLibmpv) return;
    if (!this.settings.player.animeUpscaleAutoForAnime) return;

    const isAnime = Boolean(media.malId || media.kitsuId || media.anilistId);
    const targetPreset: AnimeUpscalePreset = isAnime
      ? this.settings.player.animeUpscalePreset === 'off'
        ? 'mode_a'
        : this.settings.player.animeUpscalePreset
      : 'off';

    if (targetPreset !== this.activeAnimePreset) {
      const res = await this.bridge.mpvSetAnimeUpscale(targetPreset);
      if (res.ok) {
        this.activeAnimePreset = res.preset;
        if (isAnime && res.preset !== 'off') {
          this.showToast('ANIME4K GPU', `Auto-enabled ${ANIME_PRESET_LABELS[res.preset]}`, false, false);
        }
      }
    }
  }

  async cycleAnimeUpscalePreset(): Promise<void> {
    if (!this.settings.player.useLibmpv) return;
    const idx = ANIME_PRESET_CYCLE.indexOf(this.activeAnimePreset);
    const next = ANIME_PRESET_CYCLE[(idx + 1) % ANIME_PRESET_CYCLE.length];
    const res = await this.bridge.mpvSetAnimeUpscale(next);
    if (res.ok) {
      this.activeAnimePreset = res.preset;
      this.showToast('ANIME4K GPU', ANIME_PRESET_LABELS[res.preset], false, false);
    }
  }

  getRankedPreferredTracks(): RankedSubtitleTrack[] {
    const all = this.subtitleFixer.getAvailableSubtitleTracks();
    if (all.length === 0) return [];
    const pref = this.loadSeriesPref(this.currentMedia?.imdbId);
    const ranked = rankSubtitleTracks(all, {
      preferredLang: this.settings.streamPicker.preferredSubLang || 'ara',
      activeReleaseText: document.title || '',
      rememberedKind: pref?.kind,
      rememberedOrigin: pref?.origin,
      triedIds: this.triedTrackIds,
    });
    const preferredOnly = ranked.filter((r) => r.isPreferredLang);
    return preferredOnly.length > 0 ? preferredOnly : ranked;
  }

  cycleNextSubtitle(): void {
    const currentId = this.subtitleFixer.getActiveSelectedSubtitleId();
    if (currentId) {
      this.triedTrackIds.add(currentId);
    }
    const ranked = this.getRankedPreferredTracks();
    if (ranked.length === 0) {
      this.showToast('SUBTITLES', 'No subtitles available yet', false, false);
      return;
    }

    // Pick highest-ranked untried track; if all tried, reset and wrap around
    let next = ranked.find((r) => r.track.id !== currentId && !r.isTried);
    if (!next) {
      this.triedTrackIds.clear();
      const fresh = this.getRankedPreferredTracks();
      next = fresh.find((r) => r.track.id !== currentId) ?? fresh[0];
    }
    if (!next) return;

    this.subtitleFixer.selectSubtitleTrack(next.track.kind, next.track.id);
    if (this.currentMedia?.imdbId) {
      this.saveSeriesPref(this.currentMedia.imdbId, {
        kind: next.track.kind,
        origin: next.track.origin,
        updatedAt: Date.now(),
      });
    }

    const pos = Math.max(1, ranked.findIndex((r) => r.track.id === next!.track.id) + 1);
    this.showToast(
      `SUB ${pos}/${ranked.length}`,
      next.displayLabel,
      ranked.length > 1,
      next.track.kind === 'external',
    );
  }

  /**
   * Annotates Stremio's native `Subtitles Variants` list items with extracted
   * release/format/`#1 Best`/`Tried` badges so identical provider rows are distinguishable.
   */
  annotateNativeSubtitleVariants(menuContainer: Element): void {
    const ranked = this.getRankedPreferredTracks();
    if (ranked.length === 0) return;

    // Match variant rows inside Stremio's Subtitles Variants column
    const variantButtons = Array.from(
      menuContainer.querySelectorAll<HTMLElement>('[class*="variant-option"], [class*="track-option"], [class*="subtitles-option"]'),
    );
    if (variantButtons.length === 0) return;

    const byOrigin = new Map<string, RankedSubtitleTrack[]>();
    for (const r of ranked) {
      const key = (r.track.origin ?? (r.track.kind === 'embedded' ? 'embedded' : 'external')).toLowerCase();
      const arr = byOrigin.get(key) ?? [];
      arr.push(r);
      byOrigin.set(key, arr);
    }
    const usedIds = new Set<string>();

    for (const btn of variantButtons) {
      if (btn.querySelector('.se-sub-variant-badge')) continue;
      const text = (btn.textContent || '').toLowerCase();
      let match: RankedSubtitleTrack | undefined;

      for (const [originKey, list] of byOrigin.entries()) {
        if (text.includes(originKey.replace(' subtitles', ''))) {
          match = list.find((r) => !usedIds.has(r.track.id));
          if (match) break;
        }
      }
      if (!match) continue;
      usedIds.add(match.track.id);

      const badge = document.createElement('span');
      badge.className = 'se-sub-variant-badge';
      const parts: string[] = [];
      if (ranked[0]?.track.id === match.track.id) parts.push('#1 Best');
      for (const t of match.tags.slice(0, 2)) {
        if (t !== 'Embedded') parts.push(t);
      }
      if (match.isTried) parts.push('Tried');
      if (parts.length === 0) continue;

      badge.textContent = parts.join(' · ');
      Object.assign(badge.style, {
        display: 'inline-block',
        marginLeft: '6px',
        padding: '1px 6px',
        borderRadius: '999px',
        fontSize: '10px',
        fontWeight: '700',
        background: match.isTried
          ? 'rgba(255,255,255,0.08)'
          : ranked[0]?.track.id === match.track.id
            ? 'rgba(34, 197, 94, 0.25)'
            : 'rgba(123, 91, 245, 0.26)',
        color: match.isTried ? '#9ca3af' : ranked[0]?.track.id === match.track.id ? '#86efac' : '#d8c8ff',
        border: '1px solid rgba(255,255,255,0.12)',
        verticalAlign: 'middle',
      });
      btn.appendChild(badge);
    }
  }

  private showToast(badge: string, text: string, showNext: boolean, showSync: boolean): void {
    this.toastEl.innerHTML = '';
    const b = document.createElement('span');
    b.className = 'badge';
    b.textContent = badge;
    const t = document.createElement('span');
    t.className = 'text';
    t.textContent = text;
    this.toastEl.append(b, t);

    if (showNext) {
      const nextBtn = document.createElement('button');
      nextBtn.className = 'btn';
      nextBtn.type = 'button';
      nextBtn.textContent = 'Next (V)';
      nextBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.cycleNextSubtitle();
      });
      this.toastEl.appendChild(nextBtn);
    }

    if (showSync && this.onRunAutoSync) {
      const syncBtn = document.createElement('button');
      syncBtn.className = 'btn';
      syncBtn.type = 'button';
      syncBtn.textContent = '⚡ Auto-Sync';
      syncBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.onRunAutoSync?.();
      });
      this.toastEl.appendChild(syncBtn);
    }

    this.toastEl.classList.add('visible');
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, 3200);
  }

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (isEditableTarget(e)) return;
    if (!this.tracker.getSnapshot().isPlayerRoute) return;

    // Ctrl+Shift+U -> Cycle Anime4K GPU upscaling preset
    if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'u') {
      e.preventDefault();
      void this.cycleAnimeUpscalePreset();
      return;
    }

    // Plain `V` -> Cycle next best preferred-language subtitle
    if (!e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      this.cycleNextSubtitle();
    }
  };

  private loadSeriesPref(imdbId?: string): SeriesSubPref | null {
    if (!imdbId) return null;
    try {
      const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
      if (!raw) return null;
      const map = JSON.parse(raw) as Record<string, SeriesSubPref>;
      return map[imdbId] ?? null;
    } catch {
      return null;
    }
  }

  private saveSeriesPref(imdbId: string, pref: SeriesSubPref): void {
    try {
      const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
      const map = raw ? (JSON.parse(raw) as Record<string, SeriesSubPref>) : {};
      map[imdbId] = pref;
      const entries = Object.entries(map)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, MAX_SAVED_SERIES_PREFS);
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      // Ignore storage errors
    }
  }
}
