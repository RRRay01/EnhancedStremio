import { describe, expect, it } from 'vitest';
import {
  buildMediaEpisodeKey,
  resolveSubtitleDelayAction,
  shouldSkipAutoSyncForActiveTrack,
} from '../src/shared/subtitleDelayPolicy';

describe('Embedded subtitle sync isolation policy', () => {
  it('never writes external subtitle offsets to libmpv when Stremio HTML overlay handles them', () => {
    const action = resolveSubtitleDelayAction({
      activeSubKind: 'external',
      hasRetimedMpvSub: false,
      requestedDelaySec: 2.35,
    });

    expect(action).toEqual({
      delaySec: 2.35,
      applyExternalDelay: true,
      applyMpvSubDelay: false,
      fallbackToMpvIfExternalUnapplied: true,
    });
  });

  it('routes manual delay nudges on embedded subtitles exclusively to libmpv without touching external delay', () => {
    const action = resolveSubtitleDelayAction({
      activeSubKind: 'embedded',
      hasRetimedMpvSub: false,
      requestedDelaySec: -0.5,
    });

    expect(action).toEqual({
      delaySec: -0.5,
      applyExternalDelay: false,
      applyMpvSubDelay: true,
      fallbackToMpvIfExternalUnapplied: false,
    });
  });

  it('routes delay nudges on a retimed mpv track directly to libmpv', () => {
    const action = resolveSubtitleDelayAction({
      activeSubKind: 'none',
      hasRetimedMpvSub: true,
      requestedDelaySec: 0.75,
    });

    expect(action).toEqual({
      delaySec: 0.75,
      applyExternalDelay: false,
      applyMpvSubDelay: true,
      fallbackToMpvIfExternalUnapplied: false,
    });
  });

  it('always resets BOTH external and libmpv subtitle delays to 0 on reset', () => {
    const resetEmbedded = resolveSubtitleDelayAction({
      activeSubKind: 'embedded',
      hasRetimedMpvSub: false,
      requestedDelaySec: 0,
      isReset: true,
    });
    const resetExternal = resolveSubtitleDelayAction({
      activeSubKind: 'external',
      hasRetimedMpvSub: false,
      requestedDelaySec: -0,
    });

    expect(resetEmbedded).toEqual({
      delaySec: 0,
      applyExternalDelay: true,
      applyMpvSubDelay: true,
      fallbackToMpvIfExternalUnapplied: false,
    });
    expect(resetExternal).toEqual({
      delaySec: 0,
      applyExternalDelay: true,
      applyMpvSubDelay: true,
      fallbackToMpvIfExternalUnapplied: false,
    });
  });

  it('blocks automatic external subtitle sync whenever an embedded subtitle track is active', () => {
    expect(shouldSkipAutoSyncForActiveTrack('embedded')).toBe(true);
    expect(shouldSkipAutoSyncForActiveTrack('external')).toBe(false);
    expect(shouldSkipAutoSyncForActiveTrack('none')).toBe(false);
  });

  it('distinguishes episodes of the same series so subtitle state resets on episode switch', () => {
    const ep1 = buildMediaEpisodeKey({ rawId: 'tt0108778', season: 4, episode: 9 });
    const ep2 = buildMediaEpisodeKey({ rawId: 'tt0108778', season: 4, episode: 10 });
    const movie = buildMediaEpisodeKey({ rawId: 'tt15239678' });

    expect(ep1).toBe('tt0108778:4:9');
    expect(ep2).toBe('tt0108778:4:10');
    expect(ep1).not.toBe(ep2);
    expect(movie).toBe('tt15239678:0:0');
    expect(buildMediaEpisodeKey(null)).toBe('');
  });
});
