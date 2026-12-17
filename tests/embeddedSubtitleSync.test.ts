import { describe, expect, it } from 'vitest';
import {
  buildMediaEpisodeKey,
  embeddedTrackIdsMatch,
  isRealEmbeddedSubtitleTrack,
  parseStrictEmbeddedTrackSid,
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

  it('strictly distinguishes real embedded tracks from external addon subtitles', () => {
    // Genuine embedded tracks
    expect(isRealEmbeddedSubtitleTrack({ id: 'EMBEDDED_1', origin: 'EMBEDDED', lang: 'ara' })).toBe(true);
    expect(isRealEmbeddedSubtitleTrack({ id: 2, embedded: true, lang: 'eng' })).toBe(true);
    expect(isRealEmbeddedSubtitleTrack({ id: '3', lang: 'ara' })).toBe(true);

    // External addon tracks that might appear in merged React menu props must be REJECTED
    expect(
      isRealEmbeddedSubtitleTrack({
        id: '12345',
        origin: 'OPENSUBTITLES',
        url: 'https://subs.example.com/12345.vtt',
        lang: 'ara',
      }),
    ).toBe(false);
    expect(isRealEmbeddedSubtitleTrack({ id: 'sub-99', origin: 'SUBSOURCE', lang: 'ara' })).toBe(false);
    expect(isRealEmbeddedSubtitleTrack({ id: 'https://subdl.com/sub/99.srt', lang: 'ara' })).toBe(false);
    expect(isRealEmbeddedSubtitleTrack({ id: '1', external: true, origin: 'EMBEDDED' })).toBe(false);
    expect(isRealEmbeddedSubtitleTrack({ id: '1', origin: 'EXCLUSIVE', lang: 'ara' })).toBe(false);
  });

  it('parses only strict embedded track IDs and matches EMBEDDED_N with N', () => {
    expect(parseStrictEmbeddedTrackSid(3)).toBe(3);
    expect(parseStrictEmbeddedTrackSid('3')).toBe(3);
    expect(parseStrictEmbeddedTrackSid('EMBEDDED_3')).toBe(3);
    expect(parseStrictEmbeddedTrackSid('embedded_12')).toBe(12);

    // Rejects arbitrary external IDs/URLs that happen to end in digits
    expect(parseStrictEmbeddedTrackSid('opensubtitles-12345')).toBeNull();
    expect(parseStrictEmbeddedTrackSid('https://example.com/sub/99')).toBeNull();
    expect(parseStrictEmbeddedTrackSid('sub_1')).toBeNull();
    expect(parseStrictEmbeddedTrackSid(0)).toBeNull();
    expect(parseStrictEmbeddedTrackSid(-2)).toBeNull();

    expect(embeddedTrackIdsMatch('EMBEDDED_3', '3')).toBe(true);
    expect(embeddedTrackIdsMatch('EMBEDDED_3', 3)).toBe(true);
    expect(embeddedTrackIdsMatch('EMBEDDED_3', 'EMBEDDED_4')).toBe(false);
    expect(embeddedTrackIdsMatch('EMBEDDED_3', 'opensubtitles-3')).toBe(false);
  });
});

