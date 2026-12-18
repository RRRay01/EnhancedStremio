import type { NextEpisodeInfo, NextEpisodePreloadState } from '../shared/types';
import type { SkipSegmentService } from './skipSegmentService';
import type { StreamPickerService } from './streamPickerService';

interface CinemetaVideo {
  id?: string;
  season?: number;
  episode?: number;
  name?: string;
  title?: string;
  thumbnail?: string;
  released?: string;
}

interface CinemetaMetaResponse {
  meta?: {
    name?: string;
    videos?: CinemetaVideo[];
  };
}

export function findNextEpisodeFromVideos(
  imdbId: string,
  seriesTitle: string,
  currentSeason: number,
  currentEpisode: number,
  videos: readonly CinemetaVideo[],
  nowMs = Date.now(),
): NextEpisodeInfo | null {
  const valid = videos
    .filter(
      (v) =>
        typeof v.season === 'number' &&
        v.season > 0 &&
        typeof v.episode === 'number' &&
        v.episode > 0,
    )
    .sort((a, b) => a.season! - b.season! || a.episode! - b.episode!);

  for (const v of valid) {
    const isAfter =
      v.season! > currentSeason ||
      (v.season! === currentSeason && v.episode! > currentEpisode);
    if (!isAfter) continue;

    // Skip episodes that haven't aired yet
    if (v.released) {
      const airMs = Date.parse(v.released);
      if (Number.isFinite(airMs) && airMs > nowMs + 12 * 3600 * 1000) {
        return null;
      }
    }

    const season = v.season!;
    const episode = v.episode!;
    return {
      imdbId,
      seriesTitle,
      season,
      episode,
      videoId: `${imdbId}:${season}:${episode}`,
      episodeTitle: v.name ?? v.title,
      thumbnail: v.thumbnail,
      released: v.released,
    };
  }

  return null;
}

export class NextEpisodePreloader {
  private state: NextEpisodePreloadState = { status: 'idle' };
  private abortController: AbortController | null = null;
  private activeForKey = '';
  private readonly metaCache = new Map<string, { fetchedAt: number; meta: CinemetaMetaResponse['meta'] }>();

  constructor(
    private readonly streamPickerService: StreamPickerService,
    private readonly skipService: SkipSegmentService,
    private readonly onStateChanged: (state: NextEpisodePreloadState) => void,
  ) {}

  getState(): NextEpisodePreloadState {
    return { ...this.state };
  }

  private setState(next: NextEpisodePreloadState): void {
    this.state = next;
    this.onStateChanged({ ...next });
  }

  cancel(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.activeForKey = '';
    if (this.state.status !== 'idle') {
      this.setState({ status: 'idle' });
    }
  }

  private async fetchSeriesMeta(
    imdbId: string,
    signal: AbortSignal,
  ): Promise<CinemetaMetaResponse['meta'] | null> {
    const cached = this.metaCache.get(imdbId);
    if (cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
      return cached.meta ?? null;
    }

    const timeoutController = new AbortController();
    const onAbort = () => timeoutController.abort();
    if (signal.aborted) return null;
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => timeoutController.abort(), 6000);
    try {
      const res = await fetch(`https://v3-cinemeta.strem.io/meta/series/${encodeURIComponent(imdbId)}.json`, {
        signal: timeoutController.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const data = (await res.json()) as CinemetaMetaResponse;
      if (data.meta) {
        this.metaCache.delete(imdbId);
        this.metaCache.set(imdbId, { fetchedAt: Date.now(), meta: data.meta });
        while (this.metaCache.size > 32) {
          const oldest = this.metaCache.keys().next().value;
          if (oldest !== undefined) this.metaCache.delete(oldest);
          else break;
        }
      }
      return data.meta ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async preload(request: {
    imdbId: string;
    season: number;
    episode: number;
    seriesTitle?: string;
    currentBingeGroup?: string;
    currentAddonId?: string;
  }): Promise<NextEpisodePreloadState> {
    const forVideoId = `${request.imdbId}:${request.season}:${request.episode}`;
    if (
      this.activeForKey === forVideoId &&
      (this.state.status === 'resolving' ||
        this.state.status === 'preloading' ||
        this.state.status === 'ready')
    ) {
      return this.getState();
    }

    this.cancel();
    this.activeForKey = forVideoId;
    const controller = new AbortController();
    this.abortController = controller;

    this.setState({ status: 'resolving', forVideoId });

    try {
      const meta = await this.fetchSeriesMeta(request.imdbId, controller.signal);
      if (controller.signal.aborted) return this.getState();

      const nextEp = meta?.videos
        ? findNextEpisodeFromVideos(
            request.imdbId,
            request.seriesTitle || meta.name || request.imdbId,
            request.season,
            request.episode,
            meta.videos,
          )
        : {
            imdbId: request.imdbId,
            seriesTitle: request.seriesTitle || request.imdbId,
            season: request.season,
            episode: request.episode + 1,
            videoId: `${request.imdbId}:${request.season}:${request.episode + 1}`,
          };

      if (!nextEp) {
        this.setState({ status: 'none', forVideoId });
        return this.getState();
      }

      // Pre-warm IntroDB / AniSkip skip segments for the next episode in parallel
      void this.skipService
        .lookup({
          media: {
            rawId: nextEp.videoId,
            imdbId: nextEp.imdbId,
            type: 'series',
            season: nextEp.season,
            episode: nextEp.episode,
            title: nextEp.seriesTitle,
            episodeTitle: nextEp.episodeTitle,
          },
        })
        .catch(() => {});

      const pickerRes = await this.streamPickerService.getRecommendedStreams(
        {
          type: 'series',
          imdbId: nextEp.imdbId,
          videoId: nextEp.videoId,
          probeTop: false,
        },
        {
          preferredBingeGroup: request.currentBingeGroup,
          preferredAddonId: request.currentAddonId,
          signal: controller.signal,
          skipBackgroundWarmup: true,
        },
      );
      if (controller.signal.aborted) return this.getState();

      const best = pickerRes.recommended;
      if (!best) {
        this.setState({
          status: 'ready',
          forVideoId,
          nextEpisode: nextEp,
          playerHashUrl: `#/detail/series/${encodeURIComponent(nextEp.imdbId)}/${encodeURIComponent(nextEp.videoId)}`,
        });
        return this.getState();
      }

      this.setState({
        status: 'preloading',
        forVideoId,
        nextEpisode: nextEp,
        stream: best,
        playerHashUrl: best.playerHashUrl,
      });

      // Skip prewarming uncached Debrid links so we never queue background downloads
      if (best.isUncachedDebrid) {
        this.setState({
          status: 'ready',
          forVideoId,
          nextEpisode: nextEp,
          stream: best,
          bytesPreloaded: 0,
          playerHashUrl: best.playerHashUrl,
        });
        return this.getState();
      }

      // Warm up the next episode's torrent/HTTP stream directly into LocalStreamProxy RAM (2 blocks Head + Tail)
      const warm = await this.streamPickerService.prewarmStream(
        best.stream,
        controller.signal,
        8 * 1024 * 1024,
        { allowDuringPlayback: true, prefetchBlocks: 2, userInitiated: true },
      );
      if (controller.signal.aborted) return this.getState();

      this.setState({
        status: 'ready',
        forVideoId,
        nextEpisode: nextEp,
        stream: best,
        bytesPreloaded: warm.bytesPreloaded,
        playerHashUrl: best.playerHashUrl,
      });
      return this.getState();
    } catch (err) {
      if (controller.signal.aborted) return this.getState();
      this.setState({
        status: 'error',
        forVideoId,
        error: err instanceof Error ? err.message : String(err),
      });
      return this.getState();
    }
  }
}
