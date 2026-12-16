import { describe, expect, it } from 'vitest';
import {
  countCustomStremioAddons,
  decodeChromiumString,
  mergeStremioProfiles,
  snappyUncompress,
} from '../src/main/localStremioImporter';
import {
  classifyLibraryItems,
  normalizeAddons,
  normalizeUserSummary,
} from '../src/shared/libraryParser';

describe('classifyLibraryItems', () => {
  it('partitions datastoreGet array into watching, watchlist, and watched sorted by recency', () => {
    const rawItems = [
      {
        _id: 'tt0903747',
        name: 'Breaking Bad',
        type: 'series',
        poster: 'https://img.example/bb.jpg',
        removed: false,
        temp: false,
        _mtime: '2026-12-10T10:00:00.000Z',
        state: {
          lastWatched: '2026-12-12T20:00:00.000Z',
          timeOffset: 600_000,
          duration: 3_000_000,
          video_id: 'tt0903747:2:5',
          timesWatched: 0,
          flaggedWatched: 0,
        },
      },
      {
        _id: 'tt0133093',
        name: 'The Matrix',
        type: 'movie',
        removed: false,
        temp: false,
        _mtime: '2026-12-11T10:00:00.000Z',
        state: {
          lastWatched: '2026-12-11T12:00:00.000Z',
          timeOffset: 7_500_000,
          duration: 8_000_000, // 94% -> watched, not watching
          timesWatched: 1,
          flaggedWatched: 1,
        },
      },
      {
        _id: 'tt1160419',
        name: 'Dune',
        type: 'movie',
        removed: false,
        temp: false,
        _mtime: '2026-12-13T09:00:00.000Z',
        state: {
          timeOffset: 0,
          duration: 0,
          timesWatched: 0,
          flaggedWatched: 0,
        },
      },
      {
        _id: 'tt9999999',
        name: 'Removed Show',
        type: 'series',
        removed: true,
        temp: false,
        state: { timeOffset: 100_000, duration: 2_000_000 },
      },
      {
        _id: 'tt8888888',
        name: 'Temp Mid-Watch Movie',
        type: 'movie',
        removed: false,
        temp: true,
        _mtime: '2026-12-14T08:00:00.000Z',
        state: {
          lastWatched: '2026-12-14T08:00:00.000Z',
          timeOffset: 1_200_000,
          duration: 6_000_000, // 20% -> watching, NOT in permanent watchlist
          timesWatched: 0,
          flaggedWatched: 0,
        },
      },
    ];

    const result = classifyLibraryItems(rawItems);
    expect(result.totalItems).toBe(4);
    expect(result.watching.map((i) => i.id)).toEqual(['tt8888888', 'tt0903747']);
    expect(result.watching[1].state.season).toBe(2);
    expect(result.watching[1].state.episode).toBe(5);
    expect(result.watching[1].state.progressPercent).toBe(20);

    // Watchlist excludes removed & temp items, sorted by _mtime desc
    expect(result.watchlist.map((i) => i.id)).toEqual(['tt1160419', 'tt0133093', 'tt0903747']);

    // Watched includes completed movie
    expect(result.watched.map((i) => i.id)).toEqual(['tt0133093']);
  });

  it('also accepts Stremio Web library_recent object container', () => {
    const libraryRecent = {
      uid: 'user-1',
      items: {
        tt1160419: {
          _id: 'tt1160419',
          name: 'Dune',
          type: 'movie',
          removed: false,
          temp: false,
          state: { timeOffset: 0, duration: 0, timesWatched: 0 },
        },
      },
    };

    const result = classifyLibraryItems(libraryRecent);
    expect(result.watchlist.map((i) => i.id)).toEqual(['tt1160419']);
    expect(result.watching).toEqual([]);
  });
});

describe('normalizeAddons & normalizeUserSummary', () => {
  it('extracts safe addon summaries without leaking transport URLs', () => {
    const raw = [
      {
        transportUrl: 'https://torrentio.example/apikey=SECRET/manifest.json',
        manifest: {
          id: 'com.stremio.torrentio',
          name: 'Torrentio',
          version: '0.0.14',
          description: 'Streams',
          types: ['movie', 'series'],
        },
      },
    ];

    const addons = normalizeAddons(raw);
    expect(addons).toEqual([
      {
        id: 'com.stremio.torrentio',
        name: 'Torrentio',
        version: '0.0.14',
        description: 'Streams',
        types: ['movie', 'series'],
      },
    ]);
    expect(JSON.stringify(addons)).not.toContain('SECRET');
  });

  it('normalizes user profile summary cleanly', () => {
    expect(
      normalizeUserSummary({ _id: 'u1', email: 'a@b.com', fullname: 'Alice' }),
    ).toEqual({
      id: 'u1',
      email: 'a@b.com',
      avatar: undefined,
      fullname: 'Alice',
    });
  });
});

describe('LevelDB / Chromium decoders', () => {
  it('decodes UTF-8 (0x01) and UTF-16LE (0x00) Chromium LocalStorage strings', () => {
    const utf8Buf = Buffer.concat([Buffer.from([0x01]), Buffer.from('profile', 'utf8')]);
    const utf16Buf = Buffer.concat([Buffer.from([0x00]), Buffer.from('library_recent', 'utf16le')]);

    expect(decodeChromiumString(utf8Buf)).toBe('profile');
    expect(decodeChromiumString(utf16Buf)).toBe('library_recent');
  });

  it('decompresses a valid Snappy literal + copy block', () => {
    // Uncompressed: "abcabcabc" (len 9)
    // Varint len = 0x09
    // Literal tag for 3 bytes: ((3-1) << 2) | 0 = 0x08, then 'a','b','c'
    // Copy-1 tag: len=6 -> ((6-4)<<2) | 1 = 0x09, offset=3 -> 0x03
    const compressed = Buffer.from([0x09, 0x08, 0x61, 0x62, 0x63, 0x09, 0x03]);
    expect(snappyUncompress(compressed).toString('utf8')).toBe('abcabcabc');
  });
});

describe('guest account addon transfer helpers', () => {
  const officialCinemeta = {
    transportUrl: 'https://v3-cinemeta.strem.io/manifest.json',
    manifest: { id: 'com.linvo.cinemeta', name: 'Cinemeta' },
    flags: { official: true },
  };
  const customTorrentio = {
    transportUrl: 'https://torrentio.strem.fun/manifest.json',
    manifest: { id: 'com.stremio.torrentio.addon', name: 'Torrentio' },
    flags: {},
  };
  const customSubsource = {
    transportUrl: 'https://subsource.example/manifest.json',
    manifest: { id: 'org.subsource.addon', name: 'SubSource' },
  };

  it('distinguishes custom user addons from built-in official Stremio addons', () => {
    expect(countCustomStremioAddons([officialCinemeta])).toBe(0);
    expect(countCustomStremioAddons([officialCinemeta, customTorrentio, customSubsource])).toBe(2);
  });

  it('merges guest addons from local Stremio into an existing guest profile without duplicates', () => {
    const existingGuest = {
      auth: null,
      addons: [officialCinemeta],
      settings: { interfaceLanguage: 'eng' },
    };
    const importedGuest = {
      auth: null,
      addons: [officialCinemeta, customTorrentio, customSubsource],
      settings: { interfaceLanguage: 'ara' },
    };

    const merged = mergeStremioProfiles(existingGuest, importedGuest);
    expect(merged.addedAddons).toBe(2);
    expect(merged.totalAddons).toBe(3);
    expect(merged.profile.auth).toBeNull();
    expect(merged.profile.settings).toEqual({ interfaceLanguage: 'eng' });
  });
});
