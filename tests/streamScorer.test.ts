import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  buildStremioPlayerHashUrl,
  classifyStreamProbePolicy,
  classifySubtitleHintTier,
  detectCachedDebrid,
  detectMajorStreamingWebDlPlatform,
  encodeZlibStoredBytes,
  getStreamUniqueId,
  isDebridResolverUrl,
  isTorBoxStream,
  matchesPreferredLanguage,
  parseSeeders,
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

  it('round-trips encodeZlibStoredBytes with standard RFC 1950 inflate for small and multi-block payloads', () => {
    const small = Buffer.from(JSON.stringify({ url: 'https://example.com/movie.mkv', title: 'Arabic العربية' }), 'utf8');
    const smallZlib = encodeZlibStoredBytes(small);
    expect(smallZlib[0]).toBe(0x78);
    expect(inflateSync(Buffer.from(smallZlib)).toString('utf8')).toBe(small.toString('utf8'));

    // Multi-block (>65535 bytes) payload
    const large = Buffer.from('A'.repeat(70_000) + 'END', 'utf8');
    const largeZlib = encodeZlibStoredBytes(large);
    expect(inflateSync(Buffer.from(largeZlib)).toString('utf8')).toBe(large.toString('utf8'));
  });

  it('builds a valid zlib-encoded Stremio Web player hash URL with streamTransport before metaTransport', () => {
    const addonUrl = 'https://torrentio.strem.fun/manifest.json';
    const hash = buildStremioPlayerHashUrl({
      stream: {
        name: 'Torrentio 1080p',
        infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        fileIdx: 2,
        addonTransportUrl: addonUrl,
      },
      type: 'series',
      imdbId: 'tt12343534',
      videoId: 'tt12343534:1:15',
    });

    expect(hash.startsWith('#/player/')).toBe(true);
    const parts = hash.slice('#/player/'.length).split('/');
    expect(parts.length).toBe(6);

    // Segment 0: zlib+base64 encoded stream JSON
    const streamBytes = Buffer.from(decodeURIComponent(parts[0]), 'base64');
    const inflated = JSON.parse(inflateSync(streamBytes).toString('utf8')) as Record<string, unknown>;
    expect(inflated.name).toBe('Torrentio 1080p');
    expect(inflated.infoHash).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(inflated.fileIdx).toBe(2);

    // Segment 1: streamTransportUrl, Segment 2: metaTransportUrl
    expect(decodeURIComponent(parts[1])).toBe(addonUrl);
    expect(decodeURIComponent(parts[2])).toBe('https://v3-cinemeta.strem.io/manifest.json');
    expect(decodeURIComponent(parts[3])).toBe('series');
    expect(decodeURIComponent(parts[4])).toBe('tt12343534');
    expect(decodeURIComponent(parts[5])).toBe('tt12343534:1:15');
  });

  it('strips false Arabic Hint / Multi-Sub bonuses once header probe confirms no preferred subtitle', () => {
    const falseHintStream: StremioStreamRaw = {
      name: '[RD+] Torrentio 4K',
      title: 'Show.S01E01.2160p.WEB-DL.Arabic.Multi-Sub.mkv\n💾 5.0 GB',
      url: 'https://cdn.example/false-hint.mkv',
    };
    const verifiedSubStream: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Show.S01E01.1080p.WEB-DL.mkv\n💾 1.6 GB',
      url: 'https://cdn.example/real-sub.mkv',
    };
    const unprobedMultiStream: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Show.S01E01.1080p.WEB-DL.Multi-Sub.mkv\n💾 1.8 GB',
      url: 'https://cdn.example/unprobed-multi.mkv',
    };

    const probed = new Map<string, ProbedSubtitleTrack[]>([
      [getStreamUniqueId(falseHintStream, 0), [{ language: 'eng', codec: 'subrip', isAss: false }]],
      [getStreamUniqueId(verifiedSubStream, 1), [{ language: 'ara', codec: 'subrip', isAss: false }]],
    ]);

    const ranked = rankStreams([falseHintStream, verifiedSubStream, unprobedMultiStream], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
      probedSubtitlesById: probed,
    });

    expect(ranked[0].stream.url).toBe(verifiedSubStream.url);
    expect(ranked[1].stream.url).toBe(unprobedMultiStream.url);
    expect(ranked[2].stream.url).toBe(falseHintStream.url);
    expect(ranked[2].reasons.join(' ')).not.toContain('Hint');
  });

  it('always ranks verified embedded preferred subtitle above 4K + cached + bingeGroup without sub', () => {
    const top4kBingeNoSub: StremioStreamRaw = {
      name: '[RD+] Torrentio 4K',
      title: 'Show.S02E05.2160p.WEB-DL.HDR10.FLUX.mkv\n💾 6.2 GB',
      url: 'https://cdn.example/4k-no-sub.mkv',
      addonId: 'torrentio',
      behaviorHints: { bingeGroup: 'torrentio|flux|4k' },
    };
    const p2pVerifiedAr: StremioStreamRaw = {
      name: 'Torrentio 720p',
      title: 'Show.S02E05.720p.WEB-DL.mkv\n👤 25 💾 0.7 GB',
      infoHash: 'cccccccccccccccccccccccccccccccccccccccc',
      fileIdx: 0,
    };

    const probed = new Map<string, ProbedSubtitleTrack[]>([
      [getStreamUniqueId(top4kBingeNoSub, 0), [{ language: 'eng', codec: 'subrip', isAss: false }]],
      [getStreamUniqueId(p2pVerifiedAr, 1), [{ language: 'ara', codec: 'subrip', isAss: false }]],
    ]);

    const ranked = rankStreams([top4kBingeNoSub, p2pVerifiedAr], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
      probedSubtitlesById: probed,
      preferredBingeGroup: 'torrentio|flux|4k',
      preferredAddonId: 'torrentio',
    });

    expect(ranked[0].stream.infoHash).toBe(p2pVerifiedAr.infoHash);
    expect(ranked[0].hasVerifiedPreferredSub).toBe(true);
    expect(ranked[0].isHealthy).toBe(true);
  });

  it('never recommends an unprobed 1-seeder SD Multi/Arabic torrent over a probed cached 1080p stream without Arabic sub', () => {
    const cached1080NoSub: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.DDP5.1.H264-FLUX.mkv\n💾 4.1 GB',
      url: 'https://cdn.example/cached-1080.mkv',
    };
    const junkOneSeedSd: StremioStreamRaw = {
      name: 'Torrentio 480p',
      title: 'Movie.2025.480p.WEBRip.Multi.Arabic.Subs.mkv\n👤 1 💾 0.45 GB',
      infoHash: 'dddddddddddddddddddddddddddddddddddddddd',
      fileIdx: 0,
    };

    const probed = new Map<string, ProbedSubtitleTrack[]>([
      [getStreamUniqueId(cached1080NoSub, 0), [{ language: 'eng', codec: 'subrip', isAss: false }]],
    ]);

    const ranked = rankStreams([junkOneSeedSd, cached1080NoSub], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
      probedSubtitlesById: probed,
    });

    expect(ranked[0].stream.url).toBe(cached1080NoSub.url);
    expect(ranked[0].isHealthy).toBe(true);
    expect(ranked[1].stream.infoHash).toBe(junkOneSeedSd.infoHash);
    expect(ranked[1].isHealthy).toBe(false);
    expect(ranked[0].score - ranked[1].score).toBeGreaterThan(500);
  });

  it('ranks a high-seeder 1080p torrent above a 1-seeder 720p torrent even if the 1-seeder has verified Arabic subs', () => {
    const healthy1080: StremioStreamRaw = {
      name: 'Torrentio 1080p',
      title: 'Show.S01E03.1080p.WEB-DL.H264-NTb.mkv\n👤 120 💾 1.8 GB',
      infoHash: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      fileIdx: 0,
    };
    const dyingOneSeedWithSub: StremioStreamRaw = {
      name: 'Torrentio 720p',
      title: 'Show.S01E03.720p.WEBRip.Multi-Sub.mkv\n👤 1 💾 0.6 GB',
      infoHash: 'ffffffffffffffffffffffffffffffffffffffff',
      fileIdx: 0,
    };

    const probed = new Map<string, ProbedSubtitleTrack[]>([
      [getStreamUniqueId(healthy1080, 0), [{ language: 'eng', codec: 'subrip', isAss: false }]],
      [getStreamUniqueId(dyingOneSeedWithSub, 1), [{ language: 'ara', codec: 'subrip', isAss: false }]],
    ]);

    const ranked = rankStreams([healthy1080, dyingOneSeedWithSub], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
      probedSubtitlesById: probed,
    });

    expect(ranked[0].stream.infoHash).toBe(healthy1080.infoHash);
    expect(ranked[0].isHealthy).toBe(true);
    expect(ranked[1].stream.infoHash).toBe(dyingOneSeedWithSub.infoHash);
    expect(ranked[1].isHealthy).toBe(false);
  });

  it('classifies TorBox cached vs uncached streams accurately and never falls back to Direct HTTP', () => {
    const cachedTbTorrentio: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.mkv\n💾 2.4 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key123/hash/0/movie.mkv',
    };
    const cachedTbYourMedia: StremioStreamRaw = {
      name: 'TorBox (Your Media) 4K',
      title: 'Movie.2025.2160p.WEB-DL.mkv',
      url: 'https://stremio.torbox.app/stream/abc123',
    };
    const uncachedTbBracket: StremioStreamRaw = {
      name: '[TB] Comet 1080p',
      title: 'Movie.2025.1080p.BluRay.mkv',
      url: 'https://comet.elfhosted.com/playback/abcdef1234567890',
    };
    const uncachedTbArrow: StremioStreamRaw = {
      name: 'TB ⬇️ MediaFusion 1080p',
      title: 'Movie.2025.1080p.WEB-DL.mkv',
      url: 'https://mediafusion.elfhosted.com/streaming_provider/torbox/abcdef',
    };
    const uncachedTbNoBadgeUrl: StremioStreamRaw = {
      name: 'Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.mkv',
      url: 'https://torrentio.strem.fun/resolve/torbox/key123/hash/0/movie.mkv',
    };
    const directCdnNtb: StremioStreamRaw = {
      name: 'Direct CDN 1080p',
      title: 'Show.S01E01.1080p.WEB-DL.NTb.mkv\n💾 1.8 GB',
      url: 'https://cdn.example.com/videos/show-s01e01.mkv',
    };

    expect(isTorBoxStream(cachedTbTorrentio)).toBe(true);
    expect(classifyStreamProbePolicy(cachedTbTorrentio)).toBe('torbox-hint-only');
    expect(detectCachedDebrid(cachedTbTorrentio, `${cachedTbTorrentio.name} ${cachedTbTorrentio.title}`)).toEqual({
      isCached: true,
      isUncached: false,
      provider: 'TB+',
    });

    expect(isTorBoxStream(cachedTbYourMedia)).toBe(true);
    expect(classifyStreamProbePolicy(cachedTbYourMedia)).toBe('torbox-hint-only');
    expect(detectCachedDebrid(cachedTbYourMedia, cachedTbYourMedia.name!)).toEqual({
      isCached: true,
      isUncached: false,
      provider: 'TB+',
    });

    expect(isTorBoxStream(uncachedTbBracket)).toBe(true);
    expect(classifyStreamProbePolicy(uncachedTbBracket)).toBe('skip-uncached');
    expect(detectCachedDebrid(uncachedTbBracket, uncachedTbBracket.name!).isUncached).toBe(true);

    expect(isTorBoxStream(uncachedTbArrow)).toBe(true);
    expect(classifyStreamProbePolicy(uncachedTbArrow)).toBe('skip-uncached');

    expect(isTorBoxStream(uncachedTbNoBadgeUrl)).toBe(true);
    expect(classifyStreamProbePolicy(uncachedTbNoBadgeUrl)).toBe('skip-uncached');

    // Release group NTb on a genuine direct CDN must NOT be misclassified as TorBox or Debrid!
    expect(isTorBoxStream(directCdnNtb)).toBe(false);
    expect(isDebridResolverUrl(directCdnNtb.url, `${directCdnNtb.name} ${directCdnNtb.title}`)).toBe(false);
    expect(classifyStreamProbePolicy(directCdnNtb)).toBe('direct-fast');
  });

  it('uses debrid-throttled policy for cached non-TorBox Debrid and zero-slot addon subtitles hint', () => {
    const cachedRd: StremioStreamRaw = {
      name: '[RD+] Torrentio 1080p',
      title: 'Show.S01E01.1080p.WEB-DL.mkv\n💾 1.8 GB',
      url: 'https://torrentio.strem.fun/resolve/realdebrid/key/hash/0/show.mkv',
      subtitles: [{ id: 'sub-1', lang: 'ara', url: 'https://subs.example/ar.vtt' }],
    };
    expect(isTorBoxStream(cachedRd)).toBe(false);
    expect(classifyStreamProbePolicy(cachedRd)).toBe('debrid-throttled');

    const ranked = rankStreams([cachedRd], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
    });
    expect(ranked[0].hasPreferredSubHint).toBe(true);
    expect(ranked[0].subHintTier).toBe('explicit');
  });

  it('classifies subtitle hint tiers cleanly into explicit, likely, and none', () => {
    const explicitFlag: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.🇸🇦.mkv',
    };
    const explicitShahid: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Series.S01E01.1080p.SHAHID.WEB-DL.mkv',
    };
    const likelyNetflix: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Series.S01E01.1080p.NF.WEB-DL.DDP5.1.mkv',
    };
    const likelySubsPlease: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: '[SubsPlease] Anime - 04 (1080p).mkv',
    };
    const noHint: StremioStreamRaw = {
      name: '[TB+] Torrentio 4K',
      title: 'Movie.2025.2160p.BluRay.x265-SCENE.mkv',
    };

    expect(classifySubtitleHintTier(explicitFlag, `${explicitFlag.name} ${explicitFlag.title}`, 'ara').tier).toBe('explicit');
    expect(classifySubtitleHintTier(explicitShahid, `${explicitShahid.name} ${explicitShahid.title}`, 'ara').tier).toBe('explicit');
    expect(classifySubtitleHintTier(likelyNetflix, `${likelyNetflix.name} ${likelyNetflix.title}`, 'ara').tier).toBe('likely');
    expect(classifySubtitleHintTier(likelySubsPlease, `${likelySubsPlease.name} ${likelySubsPlease.title}`, 'ara').tier).toBe('likely');
    expect(classifySubtitleHintTier(noHint, `${noHint.name} ${noHint.title}`, 'ara').tier).toBe('none');
  });

  it('recognizes Netflix, Amazon, Apple TV+, Disney+, and Crunchyroll WEB-DL releases without Arabic in the filename and boosts them in Pass-1 ranking', () => {
    const samples: Array<{ title: string; expectedPlatform: string; expectedWebDl: boolean }> = [
      { title: 'Show.S01E01.2160p.NF.WEB-DL.DDP5.1.Atmos.H.265.mkv', expectedPlatform: 'Netflix', expectedWebDl: true },
      { title: 'Movie_2025_1080p_AMZN_WEB-DL_DDP5.1.mkv', expectedPlatform: 'Amazon', expectedWebDl: true },
      { title: 'Series.S02E03.2160p.ATVP.WEB-DL.HDR10.mkv', expectedPlatform: 'Apple TV+', expectedWebDl: true },
      { title: 'Series.S01E05.1080p.Apple.TV.WEB-DL.mkv', expectedPlatform: 'Apple TV+', expectedWebDl: true },
      { title: 'Movie.2025.2160p.DSNP.WEB-DL.DV.HDR.mkv', expectedPlatform: 'Disney+', expectedWebDl: true },
      { title: 'Movie.2025.1080p.Disney+.WEB-DL.mkv', expectedPlatform: 'Disney+', expectedWebDl: true },
      { title: 'Anime.S01E04.1080p.CR.WEB-DL.AAC2.0.H.264.mkv', expectedPlatform: 'Crunchyroll', expectedWebDl: true },
      { title: 'Anime_S01E04_1080p_CR_WEB-DL_AAC.mkv', expectedPlatform: 'Crunchyroll', expectedWebDl: true },
      { title: 'Show.S01E01.1080p.Prime.Video.WEB-DL.mkv', expectedPlatform: 'Amazon', expectedWebDl: true },
      { title: 'Show.S01E01.1080p.NFLX.WEBRip.x265.mkv', expectedPlatform: 'Netflix', expectedWebDl: false },
    ];

    for (const s of samples) {
      const detected = detectMajorStreamingWebDlPlatform(s.title);
      expect(detected).toEqual({ platform: s.expectedPlatform, isWebDl: s.expectedWebDl });

      const hint = classifySubtitleHintTier({ name: '[TB+] Torrentio', title: s.title }, s.title, 'ara');
      expect(hint.tier).toBe('likely');
      expect(hint.isMajorStreamingWebDl).toBe(s.expectedWebDl);
      expect(hint.reason).toContain(s.expectedPlatform);
    }

    // Must NOT false-positive on generic BluRay filenames with unrelated "CR" or "NF" substrings
    expect(detectMajorStreamingWebDlPlatform('The.Craft.2020.1080p.BluRay.x264-SCENE.mkv')).toBeNull();
    expect(detectMajorStreamingWebDlPlatform('Infamous.2020.1080p.BluRay.x265-SCENE.mkv')).toBeNull();
    expect(detectMajorStreamingWebDlPlatform('CR7.Documentary.2024.1080p.BluRay.mkv')).toBeNull();

    // Pass-1 ranking: Explicit Arabic > Streaming WEB-DL (Crunchyroll / ATVP / NF) > Plain BluRay
    const blurayPlain: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Movie.2025.1080p.BluRay.x265-SCENE.mkv\n💾 3.0 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key/h1/0/bluray.mkv',
    };
    const crWebDl: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Movie.2025.1080p.CR.WEB-DL.AAC2.0.H.264.mkv\n💾 2.8 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key/h2/0/cr.mkv',
    };
    const atvpWebDl: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Movie.2025.1080p.ATVP.WEB-DL.DDP5.1.H.264.mkv\n💾 2.8 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key/h3/0/atvp.mkv',
    };
    const explicitAr: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.Arabic.H.264.mkv\n💾 2.8 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key/h4/0/ar.mkv',
    };

    const ranked = rankStreams([blurayPlain, crWebDl, atvpWebDl, explicitAr], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
    });

    expect(ranked[0].stream.url).toBe(explicitAr.url);
    expect(ranked[ranked.length - 1].stream.url).toBe(blurayPlain.url);
    expect(ranked.find((r) => r.stream.url === crWebDl.url)?.subHintReason).toBe('Crunchyroll WEB-DL');
    expect(ranked.find((r) => r.stream.url === atvpWebDl.url)?.subHintReason).toBe('Apple TV+ WEB-DL');
  });

  it('parses comma-formatted and emoji seeder tags and prioritizes high-seeder streams on both cached Debrid and P2P', () => {
    expect(parseSeeders('👤 1,240 💾 3.2 GB')).toBe(1240);
    expect(parseSeeders('🌱 450 | 2.1 GB')).toBe(450);
    expect(parseSeeders('320 seeders · 1080p')).toBe(320);
    expect(parseSeeders('S: 88 | 1080p')).toBe(88);

    // Cached TorBox: 500-seeder 1080p MUST beat 1-seeder 4K NF WEB-DL!
    const lowSeed4kTb: StremioStreamRaw = {
      name: '[TB+] Torrentio 4K',
      title: 'Movie.2025.2160p.NF.WEB-DL.HDR10.mkv\n👤 1 💾 14.0 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key/h1/0/low-4k.mkv',
    };
    const highSeed1080Tb: StremioStreamRaw = {
      name: '[TB+] Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.H.264.mkv\n👤 500 💾 2.8 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key/h2/0/high-1080.mkv',
    };
    const zeroSeed4kTb: StremioStreamRaw = {
      name: '[TB+] Torrentio 4K',
      title: 'Movie.2025.2160p.WEB-DL.Arabic.mkv\n👤 0 💾 12.0 GB',
      url: 'https://torrentio.strem.fun/resolve/torbox/key/h3/0/zero-4k.mkv',
    };

    const rankedTb = rankStreams([lowSeed4kTb, zeroSeed4kTb, highSeed1080Tb], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
    });
    expect(rankedTb[0].stream.url).toBe(highSeed1080Tb.url);
    expect(rankedTb[0].seeders).toBe(500);

    // P2P: 600-seeder 1080p beats 10-seeder 4K
    const lowSeed4kP2p: StremioStreamRaw = {
      name: 'Torrentio 4K',
      title: 'Movie.2025.2160p.WEB-DL.HDR.mkv\n👤 10 💾 11.0 GB',
      infoHash: '1111111111111111111111111111111111111112',
      fileIdx: 0,
    };
    const highSeed1080P2p: StremioStreamRaw = {
      name: 'Torrentio 1080p',
      title: 'Movie.2025.1080p.WEB-DL.mkv\n👤 600 💾 2.4 GB',
      infoHash: '2222222222222222222222222222222222222223',
      fileIdx: 0,
    };
    const rankedP2p = rankStreams([lowSeed4kP2p, highSeed1080P2p], {
      preferredSubLang: 'ara',
      preferCachedDebrid: true,
      usingLibmpv: true,
    });
    expect(rankedP2p[0].stream.infoHash).toBe(highSeed1080P2p.infoHash);
  });
});


