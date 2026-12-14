import { describe, expect, it } from 'vitest';
import {
  parseStremioAddonUrl,
  parseStremioPlayerHash,
  parseVideoId,
} from '../src/shared/mediaParser';

describe('parseVideoId', () => {
  it('parses IMDb series video IDs with season and episode', () => {
    expect(parseVideoId('tt0903747:1:5')).toEqual({
      rawId: 'tt0903747:1:5',
      imdbId: 'tt0903747',
      type: 'series',
      season: 1,
      episode: 5,
    });
  });

  it('parses URI-encoded IMDb series video IDs', () => {
    expect(parseVideoId('tt0903747%3A2%3A10')).toEqual({
      rawId: 'tt0903747:2:10',
      imdbId: 'tt0903747',
      type: 'series',
      season: 2,
      episode: 10,
    });
  });

  it('parses bare IMDb movie IDs', () => {
    expect(parseVideoId('tt0371746')).toEqual({
      rawId: 'tt0371746',
      imdbId: 'tt0371746',
      type: 'movie',
    });
  });

  it('parses Kitsu, MAL, and AniList episode IDs', () => {
    expect(parseVideoId('kitsu:7442:12')).toEqual({
      rawId: 'kitsu:7442:12',
      kitsuId: 7442,
      type: 'series',
      season: 1,
      episode: 12,
    });

    expect(parseVideoId('mal:16498:3')).toEqual({
      rawId: 'mal:16498:3',
      malId: 16498,
      type: 'series',
      season: 1,
      episode: 3,
    });

    expect(parseVideoId('anilist:16498:4')).toEqual({
      rawId: 'anilist:16498:4',
      anilistId: 16498,
      type: 'series',
      season: 1,
      episode: 4,
    });
  });

  it('returns null for invalid or empty strings', () => {
    expect(parseVideoId('')).toBeNull();
    expect(parseVideoId('not-a-valid-id')).toBeNull();
  });
});

describe('parseStremioPlayerHash', () => {
  it('detects non-player routes', () => {
    expect(parseStremioPlayerHash('#/detail/series/tt0903747')).toEqual({
      isPlayerRoute: false,
      media: null,
    });
    expect(parseStremioPlayerHash('')).toEqual({
      isPlayerRoute: false,
      media: null,
    });
  });

  it('extracts series episode metadata from full Stremio Web player hash', () => {
    const hash =
      '#/player/eJz%2Fstream/https%3A%2F%2Ftorrentio.strem.fun%2Fmanifest.json/https%3A%2F%2Fv3-cinemeta.strem.io%2Fmanifest.json/series/tt0903747/tt0903747%3A1%3A1';
    expect(parseStremioPlayerHash(hash)).toEqual({
      isPlayerRoute: true,
      media: {
        rawId: 'tt0903747:1:1',
        imdbId: 'tt0903747',
        type: 'series',
        season: 1,
        episode: 1,
      },
    });
  });

  it('extracts movie metadata from Stremio Web player hash', () => {
    const hash =
      '#/player/eJz%2Fstream/https%3A%2F%2Faddon.example%2Fmanifest.json/https%3A%2F%2Fv3-cinemeta.strem.io%2Fmanifest.json/movie/tt0371746/tt0371746';
    expect(parseStremioPlayerHash(hash)).toEqual({
      isPlayerRoute: true,
      media: {
        rawId: 'tt0371746',
        imdbId: 'tt0371746',
        type: 'movie',
      },
    });
  });

  it('extracts Kitsu anime episode metadata from player hash', () => {
    const hash =
      '#/player/streamBlob/https%3A%2F%2Faddon%2Fmanifest.json/https%3A%2F%2Fanime-kitsu.strem.fun%2Fmanifest.json/anime/kitsu%3A7442/kitsu%3A7442%3A7';
    expect(parseStremioPlayerHash(hash)).toEqual({
      isPlayerRoute: true,
      media: {
        rawId: 'kitsu:7442:7',
        kitsuId: 7442,
        type: 'series',
        season: 1,
        episode: 7,
      },
    });
  });

  it('supports slash-separated season and episode segments', () => {
    const hash = '#/player/stream/tt0903747/3/8';
    expect(parseStremioPlayerHash(hash)).toEqual({
      isPlayerRoute: true,
      media: {
        rawId: 'tt0903747:3:8',
        imdbId: 'tt0903747',
        type: 'series',
        season: 3,
        episode: 8,
      },
    });
  });
});

describe('parseStremioAddonUrl', () => {
  it('parses Cinemeta meta and stream URLs', () => {
    expect(parseStremioAddonUrl('https://v3-cinemeta.strem.io/meta/series/tt0903747.json')).toEqual({
      rawId: 'tt0903747',
      imdbId: 'tt0903747',
      type: 'series',
    });

    expect(
      parseStremioAddonUrl('https://torrentio.strem.fun/stream/series/tt0903747%3A1%3A2.json'),
    ).toEqual({
      rawId: 'tt0903747:1:2',
      imdbId: 'tt0903747',
      type: 'series',
      season: 1,
      episode: 2,
    });
  });
});
