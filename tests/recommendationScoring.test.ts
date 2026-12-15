import { describe, expect, it } from 'vitest';
import {
  buildTasteProfile,
  rankForTasteProfile,
  rankSimilarCandidates,
  type MetaCandidate,
} from '../src/shared/recommendationScoring';

describe('recommendationScoring', () => {
  it('ranks similar crime thrillers ahead of unrelated comedies and excludes the seed', () => {
    const seed: MetaCandidate = {
      id: 'tt0773262',
      type: 'series',
      name: 'Dexter',
      releaseInfo: '2006-2013',
      imdbRating: '8.6',
      genres: ['Crime', 'Drama', 'Mystery'],
      cast: ['Michael C. Hall', 'Jennifer Carpenter'],
    };

    const candidates: MetaCandidate[] = [
      seed,
      {
        id: 'tt0903747',
        type: 'series',
        name: 'Breaking Bad',
        releaseInfo: '2008-2013',
        imdbRating: '9.5',
        genres: ['Crime', 'Drama', 'Thriller'],
      },
      {
        id: 'tt0108778',
        type: 'series',
        name: 'Friends',
        releaseInfo: '1994-2004',
        imdbRating: '8.9',
        genres: ['Comedy', 'Romance'],
      },
      {
        id: 'tt2243973',
        type: 'series',
        name: 'Hannibal',
        releaseInfo: '2013-2015',
        imdbRating: '8.5',
        genres: ['Crime', 'Drama', 'Mystery'],
      },
    ];

    const ranked = rankSimilarCandidates(seed, candidates, 10);
    expect(ranked.map((r) => r.id)).not.toContain('tt0773262');
    expect(ranked[0].name).toBe('Hannibal');
    expect(ranked[1].name).toBe('Breaking Bad');
  });

  it('builds a weighted taste profile and filters out already-watched titles', () => {
    const profile = buildTasteProfile(
      [
        {
          weight: 3,
          meta: {
            id: 'tt12343534',
            type: 'series',
            name: 'Jujutsu Kaisen',
            genres: ['Animation', 'Action', 'Adventure'],
          },
        },
        {
          weight: 2,
          meta: {
            id: 'tt2560140',
            type: 'series',
            name: 'Attack on Titan',
            genres: ['Animation', 'Action', 'Drama'],
          },
        },
      ],
      new Set(['tt12343534', 'tt2560140']),
    );

    expect(profile.topGenres[0]).toBe('Animation');
    expect(profile.preferSeries).toBe(true);

    const recs = rankForTasteProfile(profile, [
      {
        id: 'tt12343534',
        type: 'series',
        name: 'Jujutsu Kaisen',
        genres: ['Animation', 'Action'],
        imdbRating: '8.6',
      },
      {
        id: 'tt9335498',
        type: 'series',
        name: 'Demon Slayer',
        genres: ['Animation', 'Action', 'Adventure'],
        imdbRating: '8.6',
      },
      {
        id: 'tt0460649',
        type: 'series',
        name: 'How I Met Your Mother',
        genres: ['Comedy', 'Romance'],
        imdbRating: '8.3',
      },
    ]);

    expect(recs.length).toBe(1);
    expect(recs[0].id).toBe('tt9335498');
  });

  it('handles case-insensitive genre weights and deduplicates repeated genres', () => {
    const profile = buildTasteProfile(
      [
        {
          weight: 3,
          meta: {
            id: 'tt0000001',
            type: 'series',
            name: 'Seed',
            genres: ['Sci-Fi', 'Action'],
          },
        },
      ],
      new Set(['tt0000001']),
    );
    const recs = rankForTasteProfile(profile, [
      {
        id: 'tt0000002',
        type: 'series',
        name: 'Lowercase Sci-fi Match',
        genres: ['sci-fi', 'SCI-FI'],
        imdbRating: '8.2',
      },
    ]);
    expect(recs.length).toBe(1);
    expect(recs[0].id).toBe('tt0000002');
  });
});
