import { describe, expect, it } from 'vitest';
import {
  extractSubtitleMetadataTags,
  rankSubtitleTracks,
  type SubtitleTrackCandidate,
} from '../src/shared/subtitleRanker';

describe('subtitleRanker', () => {
  const sampleTracks: SubtitleTrackCandidate[] = [
    {
      id: 'ext-1',
      kind: 'external',
      lang: 'ara',
      origin: 'SubSource Subtitles',
      url: 'https://subsource.net/dl/Movie.2025.1080p.BluRay.HI.srt',
    },
    {
      id: 'ext-2',
      kind: 'external',
      lang: 'ara',
      origin: 'SubSource Subtitles',
      url: 'https://subsource.net/dl/Movie.2025.1080p.WEB-DL.SubsPlease.ass',
    },
    {
      id: 'emb-1',
      kind: 'embedded',
      lang: 'ara',
      label: 'Arabic (Saudi)',
      codec: 'ass',
      isAss: true,
    },
    {
      id: 'ext-eng',
      kind: 'external',
      lang: 'eng',
      origin: 'OpenSubtitles',
      url: 'https://opensubtitles.org/en.srt',
    },
  ];

  it('extracts human-readable release and format tags', () => {
    const tags = extractSubtitleMetadataTags(sampleTracks[1]);
    expect(tags).toContain('ASS');
    expect(tags).toContain('WEB-DL');
    expect(tags).toContain('SUBSPLEASE');
  });

  it('ranks embedded preferred-language ASS first, then release-matched external', () => {
    const ranked = rankSubtitleTracks(sampleTracks, {
      preferredLang: 'ara',
      activeReleaseText: 'Jujutsu Kaisen 1080p WEB-DL SubsPlease',
    });
    expect(ranked[0].track.id).toBe('emb-1');
    expect(ranked[1].track.id).toBe('ext-2');
    expect(ranked[2].track.id).toBe('ext-1');
    expect(ranked[3].track.id).toBe('ext-eng');
  });

  it('demotes already-tried tracks when cycling', () => {
    const ranked = rankSubtitleTracks(sampleTracks, {
      preferredLang: 'ara',
      activeReleaseText: 'Movie 1080p WEB-DL SubsPlease',
      triedIds: new Set(['emb-1']),
    });
    expect(ranked[0].track.id).toBe('ext-2');
    expect(ranked.find((r) => r.track.id === 'emb-1')?.isTried).toBe(true);
  });

  it('penalizes machine-translated subs, source mismatches, and wrong episode numbers', () => {
    const candidates: SubtitleTrackCandidate[] = [
      {
        id: 'wrong-ep',
        kind: 'external',
        lang: 'ara',
        origin: 'SubSource',
        url: 'https://subsource.net/dl/Show.S01E03.1080p.WEB-DL.FLUX.srt',
      },
      {
        id: 'auto-tl',
        kind: 'external',
        lang: 'ara',
        origin: 'OpenSubtitles',
        label: 'Arabic (Machine Translated)',
        url: 'https://opensubtitles.org/Show.S01E02.1080p.WEB-DL.MTL.srt',
      },
      {
        id: 'bluray-mismatch',
        kind: 'external',
        lang: 'ara',
        origin: 'SubSource',
        url: 'https://subsource.net/dl/Show.S01E02.1080p.BluRay.srt',
      },
      {
        id: 'clean-match',
        kind: 'external',
        lang: 'ara',
        origin: 'SubSource',
        url: 'https://subsource.net/dl/Show.S01E02.1080p.WEB-DL.FLUX.srt',
      },
    ];

    const ranked = rankSubtitleTracks(candidates, {
      preferredLang: 'ara',
      activeReleaseText: 'Show.S01E02.1080p.WEB-DL.FLUX.mkv',
    });

    expect(ranked[0].track.id).toBe('clean-match');
    expect(ranked[1].track.id).toBe('bluray-mismatch');
    expect(ranked.findIndex((r) => r.track.id === 'auto-tl')).toBeGreaterThan(1);
    expect(ranked.findIndex((r) => r.track.id === 'wrong-ep')).toBeGreaterThan(1);
  });
});
