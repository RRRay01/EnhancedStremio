import { describe, expect, it } from 'vitest';
import {
  buildStremioPlayerHashUrl,
  detectCachedDebrid,
  getStreamUniqueId,
  matchesPreferredLanguage,
  rankStreams,
} from '../src/shared/streamScorer';
import type { ProbedSubtitleTrack, StremioStreamRaw } from '../src/shared/types';

describe('streamScorer', () => {
  it('matches Arabic and English language aliases accurately', () => {
    expect(matchesPreferredLanguage({ language: 'ara', title: '' }, 'ara')).toBe(true);
    expect(matchesPreferredLanguage({ language: 'ar-SA', title: '' }, 'ara')).toBe(true);
    expect(matchesPreferredLanguage({ language: 'und', title: 'العربية (Saudi Arabia)' }, 'ara')).toBe(true);
    expect(matchesPreferredLanguage({ language: 'eng', title: 'English' }, 'ara')).toBe(false);
    expect(matchesPreferredLanguage({ language: 'eng', title: 'Hearing Impaired' }, 'ara')).toBe(false);
    expect(matchesPreferredLanguage({ language: 'eng', title: 'Standard Commentary' }, 'ara')).toBe(false);
    expect(matchesPreferredLanguage({ language: 'und', title: 'Default Track 1' }, 'deu')).toBe(false);
    expect(matchesPreferredLanguage({ language: 'en', title: 'English' }, 'eng')).toBe(true);
  });

  it('does not misclassify WEB-DL-GROUP releases as uncached debrid', () => {
    const stream: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Show.S01E01.1080p.WEB-DL-GROUP.mkv',
      url: 'https://torrentio.strem.fun/resolve/realdebrid/example/show.mkv',
    };
    const res = detectCachedDebrid(stream, `${stream.name} ${stream.title}`);
    expect(res.isCached).toBe(true);
    expect(res.provider).toBe('RD+');
  });

  it('ranks verified embedded preferred-language ASS subtitles above everything else', () => {
    const s4kNoSub: StremioStreamRaw = {
      name: '[RD+] Torrentio 4K',
      title: 'Jujutsu.Kaisen.S01E14.2160p.HEVC.HDR.mkv\n👤 400 💾 4.2 GB',
      infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      fileIdx: 0,
    };
    const s1080ArAss: StremioStreamRaw = {
      name: 'Torrentio 1080p',
      title: '[SubsPlease] Jujutsu Kaisen - 14 (1080p).mkv\n👤 120 💾 1.4 GB',
      infoHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      fileIdx: 0,
    };

    const probed = new Map<string, ProbedSubtitleTrack[]>([
      [getStreamUniqueId(s4kNoSub, 0), [{ language: 'eng', codec: 'subrip', isAss: false }]],
      [
        getStreamUniqueId(s1080ArAss, 1),
        [
          { language: 'eng', codec: 'ass', isAss: true },
          { language: 'ara', title: 'Arabic', codec: 'ass', isAss: true },
        ],
      ],
    ]);

    const ranked = rankStreams([s4kNoSub, s1080ArAss], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
      probedSubtitlesById: probed,
    });

    expect(ranked[0].stream.infoHash).toBe(s1080ArAss.infoHash);
    expect(ranked[0].hasVerifiedPreferredSub).toBe(true);
    expect(ranked[0].hasVerifiedPreferredAss).toBe(true);
  });

  it('prefers cached debrid streams over uncached download or slow P2P streams', () => {
    const uncached: StremioStreamRaw = {
      name: '[RD download] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.mkv\n💾 2.1 GB',
      infoHash: '1111111111111111111111111111111111111111',
      fileIdx: 0,
    };
    const cached: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.mkv\n💾 2.1 GB',
      url: 'https://torrentio.strem.fun/resolve/realdebrid/example/movie.mkv',
    };
    const zeroSeed: StremioStreamRaw = {
      name: 'Torrentio 1080p',
      title: 'Movie.2025.1080p.BluRay.mkv\n👤 0 💾 3.5 GB',
      infoHash: '2222222222222222222222222222222222222222',
      fileIdx: 0,
    };

    const ranked = rankStreams([uncached, zeroSeed, cached], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
    });

    expect(ranked[0].isCachedDebrid).toBe(true);
    expect(ranked[0].debridProvider).toBe('RD+');
    // Uncached debrid triggers an instant wait/download screen so it must rank last behind P2P
    expect(ranked[2].stream.infoHash).toBe(uncached.infoHash);
  });

  it('keeps uncached debrid below cached RD+ even when uncached hints preferred subtitles', () => {
    const uncachedWithHint: StremioStreamRaw = {
      name: '[RD download] Torrentio 4K',
      title: 'Show.S01E02.2160p.WEB-DL.Arabic.Multi-Subs.mkv\n💾 4.8 GB',
      infoHash: '5555555555555555555555555555555555555555',
      fileIdx: 0,
    };
    const cachedClean: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Show.S01E02.1080p.WEB-DL.NTb.mkv\n💾 1.8 GB',
      url: 'https://torrentio.strem.fun/resolve/realdebrid/example/show.mkv',
    };

    const ranked = rankStreams([uncachedWithHint, cachedClean], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
    });

    expect(ranked[0].isCachedDebrid).toBe(true);
    expect(ranked[0].stream.url).toBe(cachedClean.url);
  });

  it('penalizes bloated 70GB remuxes and suspiciously tiny 1080p encodes vs clean WEB-DL', () => {
    const bloatedRemux: StremioStreamRaw = {
      name: '[RD+] Torrentio 4K',
      title: 'Movie.2025.2160p.REMUX.DV.mkv\n💾 74.5 GB',
      url: 'https://torrentio.strem.fun/resolve/realdebrid/example/remux.mkv',
    };
    const tinyEncode: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.mkv\n💾 0.11 GB',
      url: 'https://torrentio.strem.fun/resolve/realdebrid/example/tiny.mkv',
    };
    const cleanWebDl: StremioStreamRaw = {
      name: '[RD+] Torrentio 4K',
      title: 'Movie.2025.2160p.WEB-DL.HDR10.FLUX.mkv\n💾 12.4 GB',
      url: 'https://torrentio.strem.fun/resolve/realdebrid/example/clean.mkv',
    };

    const ranked = rankStreams([bloatedRemux, tinyEncode, cleanWebDl], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
    });

    expect(ranked[0].stream.url).toBe(cleanWebDl.url);
    expect(ranked[2].stream.url).toBe(tinyEncode.url);
  });

  it('gives continuity bonus for matching bingeGroup when picking next episode stream', () => {
    const otherGroup: StremioStreamRaw = {
      name: 'Torrentio 1080p',
      title: '[Ember] Show S01E15 1080p\n👤 180 💾 0.8 GB',
      infoHash: '3333333333333333333333333333333333333333',
      behaviorHints: { bingeGroup: 'torrentio|ember|1080p' },
    };
    const sameGroup: StremioStreamRaw = {
      name: 'Torrentio 1080p',
      title: '[SubsPlease] Show S01E15 1080p\n👤 110 💾 1.4 GB',
      infoHash: '4444444444444444444444444444444444444444',
      behaviorHints: { bingeGroup: 'torrentio|subsplease|1080p' },
    };

    const ranked = rankStreams([otherGroup, sameGroup], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
      preferredBingeGroup: 'torrentio|subsplease|1080p',
    });

    expect(ranked[0].stream.infoHash).toBe(sameGroup.infoHash);
  });

  it('builds a valid Stremio Web player hash URL', () => {
    const hash = buildStremioPlayerHashUrl({
      stream: {
        name: 'Torrentio 1080p',
        infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        fileIdx: 2,
      },
      type: 'series',
      imdbId: 'tt12343534',
      videoId: 'tt12343534:1:15',
    });

    expect(hash.startsWith('#/player/')).toBe(true);
    expect(hash).toContain('/series/tt12343534/tt12343534%3A1%3A15');
  });
});
