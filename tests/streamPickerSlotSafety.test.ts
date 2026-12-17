import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractEmbeddedSubtitleTracksFromMpvTrackList } from '../src/main/mpvController';
import { SettingsStore } from '../src/main/settingsStore';
import { StreamPickerService } from '../src/main/streamPickerService';
import type { StremioDataService } from '../src/main/stremioDataService';
import type { StremioLibrarySnapshot, StremioStreamRaw } from '../src/shared/types';

function encodeVintSize(len: number): Buffer {
  if (len < 127) return Buffer.from([0x80 | len]);
  return Buffer.from([0x40 | ((len >> 8) & 0x3f), len & 0xff]);
}

function ebmlEl(idBytes: number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), encodeVintSize(payload.length), payload]);
}

function buildMinimalMkvWithSub(lang: string, codecId = 'S_TEXT/ASS'): Buffer {
  const trackEntry = ebmlEl(
    [0xae],
    Buffer.concat([
      ebmlEl([0x83], Buffer.from([0x11])), // TrackType = subtitle (17)
      ebmlEl([0x86], Buffer.from(codecId, 'utf8')), // CodecID
      ebmlEl([0x22, 0xb5, 0x9c], Buffer.from(lang, 'utf8')), // Language
    ]),
  );
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], trackEntry);
  const segment = ebmlEl([0x18, 0x53, 0x80, 0x67], tracks);
  const ebmlHeader = ebmlEl([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x86, 0x81, 0x01]));
  return Buffer.concat([ebmlHeader, segment]);
}

describe('StreamPickerService TorBox & Debrid slot safety', () => {
  let tempDir: string;
  let server: http.Server;
  let baseUrl: string;
  let addonStreams: StremioStreamRaw[] = [];
  let mediaRequests: string[] = [];
  let maxConcurrentMediaRequests = 0;
  let currentMediaRequests = 0;
  const mkvAra = buildMinimalMkvWithSub('ara', 'S_TEXT/ASS');
  const mkvEng = buildMinimalMkvWithSub('eng', 'S_TEXT/UTF8');

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'se-slot-safety-'));
    addonStreams = [];
    mediaRequests = [];
    maxConcurrentMediaRequests = 0;
    currentMediaRequests = 0;

    server = http.createServer((req, res) => {
      const urlPath = req.url ?? '/';
      if (urlPath.startsWith('/addon/stream/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ streams: addonStreams }));
        return;
      }

      mediaRequests.push(urlPath);
      currentMediaRequests++;
      if (currentMediaRequests > maxConcurrentMediaRequests) {
        maxConcurrentMediaRequests = currentMediaRequests;
      }

      const payload = urlPath.includes('ara') ? mkvAra : mkvEng;
      setTimeout(() => {
        currentMediaRequests--;
        res.writeHead(206, {
          'Content-Type': 'video/x-matroska',
          'Content-Range': `bytes 0-${payload.length - 1}/${payload.length}`,
          'Content-Length': String(payload.length),
        });
        res.end(payload);
      }, 25);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createService(settingsStore: SettingsStore): StreamPickerService {
    const fakeDataService = {
      getStreamAddonEndpoints: () => [
        { id: 'mock-addon', name: 'MockAddon', transportUrl: `${baseUrl}/addon/manifest.json` },
      ],
    } as unknown as StremioDataService;

    return new StreamPickerService(
      tempDir,
      settingsStore,
      fakeDataService,
      () => true,
      undefined,
      undefined,
      undefined,
    );
  }

  it('makes ZERO HTTP requests to TorBox resolver URLs on Details open, manual probe, passive prewarm, and Continue Watching', async () => {
    const store = new SettingsStore(tempDir);
    // Even if user explicitly cranks lookups to max 30, TorBox must stay 0-slot protected!
    store.update({
      streamPicker: { ...store.get().streamPicker, maxProbeLookups: 30, autoProbeTopStreams: true },
    });

    addonStreams = Array.from({ length: 25 }, (_, i) => ({
      name: i < 15 ? `[TB+] Torrentio ${i === 0 ? '4K' : '1080p'}` : '[TB download] Torrentio 1080p',
      title: `Movie.2025.${i === 0 ? '2160p' : '1080p'}.WEB-DL.Release${i}.mkv\n💾 3.2 GB`,
      url: `${baseUrl}/resolve/torbox/secretkey/hash${i}/0/movie${i}.mkv`,
      behaviorHints: { filename: `Movie.2025.Release${i}.mkv`, videoSize: 3_200_000_000 + i },
    }));

    const svc = createService(store);
    try {
      const res = await svc.getRecommendedStreams({
        type: 'movie',
        imdbId: 'tt1234567',
        videoId: 'tt1234567',
        probeTop: false,
      });

      expect(res.streams.length).toBeGreaterThanOrEqual(20);
      expect(res.recommended?.debridProvider).toBe('TB+');
      expect(res.slotSafeSkippedCount).toBe(25);
      // ZERO TorBox resolver hits!
      expect(mediaRequests.length).toBe(0);

      // Even manual probe button must NOT hit TorBox resolver endpoints
      await svc.getRecommendedStreams({
        type: 'movie',
        imdbId: 'tt1234567',
        videoId: 'tt1234567',
        probeTop: true,
      });
      expect(mediaRequests.length).toBe(0);

      // Passive hover prewarm (userInitiated: false) must NOT hit TorBox
      const hoverPrewarm = await svc.prewarmStream(addonStreams[0]);
      expect(hoverPrewarm.ok).toBe(false);
      expect(mediaRequests.length).toBe(0);

      // Uncached TorBox prewarm must NEVER fire even with userInitiated: true
      const uncachedPrewarm = await svc.prewarmStream(addonStreams[20], undefined, 65536, {
        userInitiated: true,
      });
      expect(uncachedPrewarm.ok).toBe(false);
      expect(mediaRequests.length).toBe(0);

      // Continue Watching prewarm must NOT hit TorBox
      const snapshot: StremioLibrarySnapshot = {
        syncedAt: Date.now(),
        source: 'cloud',
        localStremioFound: false,
        hydratedFromLocal: false,
        user: null,
        watching: [
          {
            id: 'tt1234567',
            name: 'Test Movie',
            type: 'movie',
            removed: false,
            temp: false,
            state: {
              timeOffsetMs: 60_000,
              durationMs: 3_600_000,
              progressPercent: 2,
              videoId: 'tt1234567',
              timesWatched: 0,
              flaggedWatched: false,
            },
          },
        ],
        watchlist: [],
        watched: [],
        addons: [],
        totalItems: 1,
      };
      await svc.prewarmContinueWatching(snapshot);
      expect(mediaRequests.length).toBe(0);
    } finally {
      svc.dispose();
    }
  });

  it('learns embedded subtitles passively on play and immediately ranks verified TorBox stream #1 at 0 network hits', async () => {
    const store = new SettingsStore(tempDir);
    const targetUrl = `${baseUrl}/resolve/torbox/key/hash5/0/target.mkv`;
    addonStreams = [
      {
        name: '[TB+] Torrentio 4K',
        title: 'Show.S01E01.2160p.WEB-DL.mkv\n💾 5.0 GB',
        url: `${baseUrl}/resolve/torbox/key/hash0/0/4k.mkv`,
        behaviorHints: { filename: 'Show.S01E01.2160p.WEB-DL.mkv', videoSize: 5_000_000_000 },
      },
      {
        name: '[TB+] Torrentio 1080p',
        title: 'Show.S01E01.1080p.WEB-DL.mkv\n💾 1.8 GB',
        url: targetUrl,
        behaviorHints: { filename: 'Show.S01E01.1080p.WEB-DL.mkv', videoSize: 1_800_000_000 },
      },
    ];

    const svc = createService(store);
    try {
      const first = await svc.getRecommendedStreams({
        type: 'series',
        imdbId: 'tt9999999',
        videoId: 'tt9999999:1:1',
      });
      // Initially 4K wins because neither is verified yet, and 0 TorBox probes ran
      expect(first.recommended?.resolution).toBe('4K');
      expect(mediaRequests.length).toBe(0);

      // Simulate libmpv loading targetUrl and discovering an embedded Arabic ASS track
      const extracted = extractEmbeddedSubtitleTracksFromMpvTrackList([
        { id: 1, type: 'video', codec: 'h264' },
        { id: 2, type: 'audio', lang: 'jpn', codec: 'aac' },
        { id: 3, type: 'sub', lang: 'ar-SA', title: 'Arabic', codec: 'ass', external: false },
        { id: 4, type: 'sub', lang: 'eng', codec: 'subrip', external: true },
      ]);
      expect(extracted.ready).toBe(true);
      expect(extracted.tracks).toEqual([
        { language: 'ara', title: 'Arabic', codec: 'ass', isAss: true },
      ]);

      svc.recordPlayedStreamSubtitles(targetUrl, extracted.tracks);

      // Next lookup (even with a rotated TorBox token URL sharing filename+videoSize!)
      addonStreams[1] = {
        ...addonStreams[1],
        url: `${baseUrl}/resolve/torbox/rotated-token/hash5/0/target.mkv`,
      };
      const second = await svc.getRecommendedStreams({
        type: 'series',
        imdbId: 'tt9999999',
        videoId: 'tt9999999:1:1',
      });

      expect(mediaRequests.length).toBe(0);
      expect(second.recommended?.resolution).toBe('1080p');
      expect(second.recommended?.hasVerifiedPreferredSub).toBe(true);
      expect(second.recommended?.hasVerifiedPreferredAss).toBe(true);
    } finally {
      svc.dispose();
    }
  });

  it('throttles cached non-TorBox Debrid probes (concurrency <= 2, cap <= 4) and early-stops after finding verified preferred sub', async () => {
    const store = new SettingsStore(tempDir);
    store.update({
      streamPicker: { ...store.get().streamPicker, maxProbeLookups: 20, autoProbeTopStreams: true },
    });

    // 10 cached [RD+] streams; stream #0 has Arabic embedded subs
    addonStreams = Array.from({ length: 10 }, (_, i) => ({
      name: '[RD+] Torrentio 1080p',
      title: `Movie.2025.1080p.WEB-DL.SubsPlease.R${i}.mkv\n💾 1.5 GB`,
      url: `${baseUrl}/resolve/realdebrid/key/hash${i}/0/${i === 0 ? 'ara' : 'eng'}${i}.mkv`,
      behaviorHints: { filename: `Movie.R${i}.mkv`, videoSize: 1_500_000_000 + i },
    }));

    const svc = createService(store);
    try {
      const res = await svc.getRecommendedStreams({
        type: 'movie',
        imdbId: 'tt2222222',
        videoId: 'tt2222222',
      });

      expect(res.recommended?.hasVerifiedPreferredSub).toBe(true);
      // Concurrency must stay <= 2 and total probes must stay <= 4 (early-stops around 2!)
      expect(maxConcurrentMediaRequests).toBeLessThanOrEqual(2);
      expect(mediaRequests.length).toBeGreaterThanOrEqual(1);
      expect(mediaRequests.length).toBeLessThanOrEqual(4);
    } finally {
      svc.dispose();
    }
  });

  it('still probes direct non-Debrid CDN streams normally', async () => {
    const store = new SettingsStore(tempDir);
    addonStreams = [
      {
        name: 'Direct CDN 4K',
        title: 'Show.S01E01.2160p.mkv\n💾 4.0 GB',
        url: `${baseUrl}/videos/eng-4k.mkv`,
      },
      {
        name: 'Direct CDN 1080p',
        title: 'Show.S01E01.1080p.mkv\n💾 1.4 GB',
        url: `${baseUrl}/videos/ara-1080p.mkv`,
      },
    ];

    const svc = createService(store);
    try {
      const res = await svc.getRecommendedStreams({
        type: 'series',
        imdbId: 'tt3333333',
        videoId: 'tt3333333:1:1',
      });

      expect(mediaRequests.length).toBe(2);
      expect(res.recommended?.resolution).toBe('1080p');
      expect(res.recommended?.hasVerifiedPreferredSub).toBe(true);
    } finally {
      svc.dispose();
    }
  });

  it('migrates legacy 50 maxProbeLookups down to safe default 10 and clamps 0..30', () => {
    writeFileSync(
      join(tempDir, 'settings.json'),
      JSON.stringify({ streamPicker: { maxProbeLookups: 50 } }),
      'utf8',
    );
    const store = new SettingsStore(tempDir);
    expect(store.get().streamPicker.maxProbeLookups).toBe(10);

    const zeroed = store.update({
      streamPicker: { ...store.get().streamPicker, maxProbeLookups: 0 },
    });
    expect(zeroed.streamPicker.maxProbeLookups).toBe(0);

    const clamped = store.update({
      streamPicker: { ...store.get().streamPicker, maxProbeLookups: 99 },
    });
    expect(clamped.streamPicker.maxProbeLookups).toBe(30);
  });

  it('does not mark mpv track-list ready before video/audio demux tracks exist', () => {
    expect(extractEmbeddedSubtitleTracksFromMpvTrackList([]).ready).toBe(false);
    expect(
      extractEmbeddedSubtitleTracksFromMpvTrackList([
        { id: 1, type: 'sub', lang: 'eng', external: true },
      ]).ready,
    ).toBe(false);
  });
});
