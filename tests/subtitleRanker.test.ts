import { describe, expect, it } from 'vitest';
import { normalizeMpvTrackList, parseMpvPropertyValue } from '../src/main/mpvController';
import { getMpvSlangList, normalizeSubtitleLanguageCode } from '../src/shared/streamScorer';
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

  it('ranks a full embedded preferred track above an external track even with release match and remembered origin', () => {
    const candidates: SubtitleTrackCandidate[] = [
      {
        id: 'ext-best',
        kind: 'external',
        lang: 'ara',
        origin: 'SubSource Subtitles',
        url: 'https://subsource.net/dl/Show.S01E05.1080p.WEB-DL.FLUX.ass',
      },
      {
        id: 'EMBEDDED_3',
        kind: 'embedded',
        lang: 'ara',
        label: 'Arabic',
        codec: 'subrip',
      },
    ];

    const ranked = rankSubtitleTracks(candidates, {
      preferredLang: 'ara',
      activeReleaseText: 'Show.S01E05.1080p.WEB-DL.FLUX.mkv',
      rememberedOrigin: 'SubSource Subtitles',
      rememberedKind: 'external',
    });

    expect(ranked[0].track.id).toBe('EMBEDDED_3');
    expect(ranked[0].track.kind).toBe('embedded');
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

describe('embedded subtitle language normalization', () => {
  it('normalizes regional BCP-47, ISO 639-1/3, and title-tagged codes to Stremio ISO 639-2', () => {
    expect(normalizeSubtitleLanguageCode('ar-SA')).toBe('ara');
    expect(normalizeSubtitleLanguageCode('ar-001')).toBe('ara');
    expect(normalizeSubtitleLanguageCode('arb')).toBe('ara');
    expect(normalizeSubtitleLanguageCode('ar')).toBe('ara');
    expect(normalizeSubtitleLanguageCode('und', 'Arabic (Saudi)')).toBe('ara');
    expect(normalizeSubtitleLanguageCode(undefined, 'العربية')).toBe('ara');
    expect(normalizeSubtitleLanguageCode('', 'عربى')).toBe('ara');
    expect(normalizeSubtitleLanguageCode('en-US')).toBe('eng');
    expect(normalizeSubtitleLanguageCode('pt-BR')).toBe('por');
  });

  it('builds a prioritized libmpv slang list for Arabic', () => {
    const slang = getMpvSlangList('ara').split(',');
    expect(slang[0]).toBe('ara');
    expect(slang).toContain('ar');
    expect(slang).toContain('arb');
    expect(slang).toContain('ar-sa');
  });

  it('normalizes embedded sub tracks in mpv track-list while leaving audio/video/external untouched', () => {
    const rawTracks = [
      { id: 1, type: 'video', lang: 'und' },
      { id: 1, type: 'audio', lang: 'en-US', title: 'English' },
      { id: 1, type: 'sub', lang: 'ar-SA', title: 'Arabic (Saudi)', external: false },
      { id: 2, type: 'sub', lang: 'arb', title: 'العربية' },
      { id: 3, type: 'sub', lang: 'und', title: 'Arabic' },
      { id: 4, type: 'sub', lang: 'ar-EG', title: 'External Arabic', external: true },
    ];

    const normalized = normalizeMpvTrackList(rawTracks) as Array<Record<string, unknown>>;
    expect(normalized[0].lang).toBe('und');
    expect(normalized[1].lang).toBe('en-US');
    expect(normalized[2].lang).toBe('ara');
    expect(normalized[3].lang).toBe('ara');
    expect(normalized[4].lang).toBe('ara');
    expect(normalized[5].lang).toBe('ar-EG');

    const parsed = parseMpvPropertyValue('track-list', JSON.stringify(rawTracks)) as Array<
      Record<string, unknown>
    >;
    expect(parsed[2].lang).toBe('ara');
    expect(parsed[4].lang).toBe('ara');
  });
});

