import { describe, expect, it } from 'vitest';
import { normalizeMpvTrackList, parseMpvPropertyValue } from '../src/main/mpvController';
import { getMpvSlangList, normalizeSubtitleLanguageCode } from '../src/shared/streamScorer';
import {
  decideSubtitleAutoPick,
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

describe('decideSubtitleAutoPick', () => {
  const nonArabicEmbeddedOnly: SubtitleTrackCandidate[] = [
    { id: 'EMBEDDED_1', kind: 'embedded', lang: 'eng', label: 'English SDH', codec: 'hdmv_pgs_subtitle' },
    { id: 'EMBEDDED_2', kind: 'embedded', lang: 'fre', label: 'French', codec: 'hdmv_pgs_subtitle' },
  ];

  const externalArabicTracks: SubtitleTrackCandidate[] = [
    ...nonArabicEmbeddedOnly,
    {
      id: 'ext-ar-bluray',
      kind: 'external',
      lang: 'ara',
      origin: 'SubSource',
      url: 'https://subsource.net/The.Mentalist.S01E18.1080p.BluRay.srt',
    },
    {
      id: 'ext-ar-web',
      kind: 'external',
      lang: 'ara',
      origin: 'OpenSubtitles',
      url: 'https://opensubtitles.org/The.Mentalist.S01E18.WEB-DL.srt',
    },
  ];

  it('never picks non-preferred embedded tracks (eng/fre) when Arabic embedded is absent and external Arabic has not loaded yet', () => {
    const ranked = rankSubtitleTracks(nonArabicEmbeddedOnly, {
      preferredLang: 'ara',
      activeReleaseText: 'The.Mentalist.S01E18.1080p.BluRay.x265.mkv',
    });

    // With batch verify disabled: waits for external Arabic instead of selecting French/English
    const d1 = decideSubtitleAutoPick({
      ranked,
      embeddedLoaded: true,
      videoReady: true,
      hasAddonQueryContext: true,
      attempts: 15,
      alreadyPickedEmbedded: false,
      alreadyPickedExternal: false,
      alreadyVerifiedExternal: false,
      smartAutoPick: true,
      autoVerifyExternalBatch: false,
    });
    expect(d1.action).toBe('wait');

    // With batch verify enabled: triggers main-process addon fallback verify instead of selecting French/English
    const d2 = decideSubtitleAutoPick({
      ranked,
      embeddedLoaded: true,
      videoReady: true,
      hasAddonQueryContext: true,
      attempts: 15,
      alreadyPickedEmbedded: false,
      alreadyPickedExternal: false,
      alreadyVerifiedExternal: false,
      smartAutoPick: true,
      autoVerifyExternalBatch: true,
    });
    expect(d2).toEqual({ action: 'verify-external-batch', preferredExternalCount: 0 });
  });

  it('selects best release-matched external Arabic track when no embedded Arabic exists', () => {
    const ranked = rankSubtitleTracks(externalArabicTracks, {
      preferredLang: 'ara',
      activeReleaseText: 'The.Mentalist.S01E18.1080p.BluRay.x265.mkv',
    });

    // Batch verify enabled + video ready -> verifies all external Arabic tracks to pick synced winner
    const dVerify = decideSubtitleAutoPick({
      ranked,
      embeddedLoaded: true,
      videoReady: true,
      hasAddonQueryContext: true,
      attempts: 6,
      alreadyPickedEmbedded: false,
      alreadyPickedExternal: false,
      alreadyVerifiedExternal: false,
      smartAutoPick: true,
      autoVerifyExternalBatch: true,
    });
    expect(dVerify).toEqual({ action: 'verify-external-batch', preferredExternalCount: 2 });

    // Batch verify disabled -> picks the release-matched BluRay Arabic external track directly
    const dDirect = decideSubtitleAutoPick({
      ranked,
      embeddedLoaded: true,
      videoReady: true,
      hasAddonQueryContext: true,
      attempts: 6,
      alreadyPickedEmbedded: false,
      alreadyPickedExternal: false,
      alreadyVerifiedExternal: false,
      smartAutoPick: true,
      autoVerifyExternalBatch: false,
    });
    expect(dDirect.action).toBe('pick-external');
    if (dDirect.action === 'pick-external') {
      expect(dDirect.track.track.id).toBe('ext-ar-bluray');
    }
  });

  it('immediately prioritizes embedded Arabic (non-Forced) over external Arabic when present', () => {
    const ranked = rankSubtitleTracks(
      [
        ...externalArabicTracks,
        { id: 'EMBEDDED_9', kind: 'embedded', lang: 'ara', label: 'Arabic Forced', codec: 'ass' },
        { id: 'EMBEDDED_10', kind: 'embedded', lang: 'ara', label: 'Arabic', codec: 'ass', isAss: true },
      ],
      { preferredLang: 'ara' },
    );

    const decision = decideSubtitleAutoPick({
      ranked,
      embeddedLoaded: true,
      videoReady: true,
      hasAddonQueryContext: true,
      attempts: 1,
      alreadyPickedEmbedded: false,
      alreadyPickedExternal: true,
      alreadyVerifiedExternal: true,
      smartAutoPick: true,
      autoVerifyExternalBatch: true,
    });
    expect(decision.action).toBe('pick-embedded');
    if (decision.action === 'pick-embedded') {
      expect(decision.track.track.id).toBe('EMBEDDED_10');
    }
  });
});

