/**
 * Era mixes, fit-ranked reviews and the short-track rule of the genre playlists.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { AiReviewer, describeRules, type ReviewClient } from '../src/ai-review.ts';
import type { Track } from '../src/catalog/types.ts';
import { openDb } from '../src/db.ts';
import {
  bucketStock,
  buildPlaylists,
  restYears,
  selectByEras,
  type BuildInput,
  type Era,
  type GenrePlaylistSpec,
  type ReviewDraft,
  type ReviewVerdict,
} from '../src/discovery/build.ts';
import type { Candidate } from '../src/discovery/candidates.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { parsePlaylists } from '../src/discovery/playlist-specs.ts';
import { defaultVocabulary } from '../src/discovery/vocabulary.ts';
import { setLogSink } from '../src/log.ts';

setLogSink(() => undefined);

const era = (from: number | null, to: number | null, share: number, max: number | null = null) =>
  ({ from, to, share, max }) satisfies Era;

interface Item {
  artist: string;
  year: number | null;
}
const items = (list: Array<[string, number | null]>): Item[] =>
  list.map(([artist, year]) => ({ artist, year }));
const pick = (list: Item[], size: number, eras: Era[], maxPerArtist = 1) =>
  selectByEras(
    list,
    size,
    eras,
    (item) => item.year,
    (item) => item.artist,
    maxPerArtist,
  ).map((item) => item.artist);

test("each era's share is filled first from its best, the rest from the best of all", () => {
  // Best first: three old records lead, the new ones come later.
  const list = items([
    ['A', 1985],
    ['B', 1990],
    ['C', 1995],
    ['D', 2021],
    ['E', 2022],
    ['F', 2023],
    ['G', 2010],
  ]);
  // 4 places, 75% from 2020 on: three new ones, then the best of the rest.
  assert.deepEqual(pick(list, 4, [era(2020, null, 0.75)]), ['A', 'D', 'E', 'F']);
});

test('an era that runs dry is topped up from the others, so the list is not short', () => {
  const list = items([
    ['A', 1985],
    ['B', 1990],
    ['C', 2021],
    ['D', 1995],
  ]);
  assert.deepEqual(pick(list, 4, [era(2020, null, 0.75)]), ['A', 'B', 'C', 'D']);
});

test("an era's max caps it, even when its records rank best", () => {
  const list = items([
    ['A', 1985],
    ['B', 1986],
    ['C', 1987],
    ['D', 2005],
    ['E', 2006],
    ['F', 2021],
  ]);
  // 5 places; at most 20% (one) from before 2000.
  assert.deepEqual(pick(list, 5, [era(2020, null, 0.2), era(null, 1999, 0, 0.2)]), [
    'A',
    'D',
    'E',
    'F',
  ]);
});

test('the artist cap holds across eras; a record of unknown year fills only the rest', () => {
  const list = items([
    ['A', 2021],
    ['A', 2022],
    ['B', null],
    ['C', 2023],
  ]);
  assert.deepEqual(pick(list, 3, [era(2020, null, 1)]), ['A', 'B', 'C']);
});

test('eras are read from the config and checked', () => {
  const vocabulary = defaultVocabulary();
  const defaults = { size: 20, minTracks: 15 };
  const [spec] = parsePlaylists(
    [
      {
        genre: 'Pop',
        eras: [
          { from: 2020, share: 0.75 },
          { to: 1999, max: 0.1 },
        ],
        brief: 'bright, current, hooks first',
      },
    ],
    defaults,
    vocabulary,
  );
  assert.equal(spec?.kind, 'genre');
  assert.deepEqual(spec?.kind === 'genre' ? spec.eras : null, [
    { from: 2020, to: null, share: 0.75, max: null },
    { from: null, to: 1999, share: 0, max: 0.1 },
  ]);
  assert.equal(spec?.kind === 'genre' ? spec.brief : null, 'bright, current, hooks first');
  const bad = (eras: unknown, message: RegExp) =>
    assert.throws(() => parsePlaylists([{ genre: 'Pop', eras }], defaults, vocabulary), message);
  bad(
    [
      { from: 2020, share: 0.75 },
      { from: 2010, share: 0.5 },
    ],
    /add up to more than 1/,
  );
  bad(
    [
      { from: 2010, share: 0.5 },
      { from: 2015, to: 2019, share: 0.2 },
    ],
    /overlap/,
  );
  bad([{ from: 2020 }], /needs "share", "max" or both/);
  bad([{ from: 2020, to: 2010, share: 0.5 }], /ends before it starts/);
  bad([{ from: 2020, share: 0.6, max: 0.5 }], /"max" is below its "share"/);
  assert.throws(
    () =>
      parsePlaylists(
        [{ genre: 'Pop', years: { from: 2000 }, eras: [{ to: 1999, share: 0.1 }] }],
        defaults,
        vocabulary,
      ),
    /outside "years"/,
  );
});

// Builds -------------------------------------------------------------------------------

const candidate = (artist: string, year: number, lengthMs: number | null = null): Candidate => ({
  artist,
  title: 'song',
  album: null,
  recordingMbid: `mbid-${artist}`,
  isrcs: [],
  urlRels: [],
  tags: { recording: [{ tag: 'pop', count: 3, genre_mbid: 'g' }] },
  year,
  firstReleaseYear: year,
  lengthMs,
  source: 'test',
});

const trackFor = (c: Candidate): Track => ({
  id: `tr-${c.artist}`,
  provider: 'itunes',
  providerTrackId: '1',
  title: c.title,
  artist: c.artist,
  album: 'Album',
  albumId: `al-${c.artist}`,
  artistId: `ar-${c.artist}`,
  year: c.year,
  genre: null,
  trackNumber: 1,
  discNumber: 1,
  isrc: null,
  recordingMbid: c.recordingMbid,
  appleUrl: null,
  previewUrl: 'http://example.invalid/p.m4a',
  artworkUrl: null,
  storefront: 'us',
  matchKey: matchKey(c.artist, c.title),
  source: c.source,
  createdAt: 0,
});

const popList = (size: number, extra: Partial<GenrePlaylistSpec> = {}): GenrePlaylistSpec =>
  ({
    kind: 'genre',
    id: 'pl-discover-pop',
    name: 'Discover: Pop',
    genres: ['Pop'],
    years: null,
    size,
    minTracks: 1,
    shared: false,
    color: null,
    seeds: 5,
    tagRadio: true,
    ...extra,
  }) as GenrePlaylistSpec;

async function build(
  candidates: Candidate[],
  spec: GenrePlaylistSpec,
  more: Partial<BuildInput> = {},
) {
  const result = await buildPlaylists({
    candidates,
    exploration: [],
    rankedGenres: [],
    previousGenres: [],
    previousTracks: [],
    pinnedIds: new Set(),
    previousSongCount: 0,
    resolve: async (c) => trackFor(c),
    accept: () => true,
    expandGenre: async () => [],
    options: {
      playlistSize: 0,
      maxPerArtist: 1,
      genrePlaylists: [spec],
      explorationPlaylist: false,
      earlierPicks: 0,
    },
    ...more,
  });
  return result.playlists.find((entry) => entry.id === 'pl-discover-pop')?.trackIds ?? [];
}

const pool = [
  candidate('A', 1984),
  candidate('B', 1986),
  candidate('C', 1999),
  candidate('D', 2012),
  candidate('E', 2021),
  candidate('F', 2022),
  candidate('G', 2023),
];

test('a playlist with eras fills each share first, in the order the candidates rank', async () => {
  assert.deepEqual(await build(pool, popList(4)), ['tr-A', 'tr-B', 'tr-C', 'tr-D']);
  assert.deepEqual(
    await build(pool, popList(4, { eras: [era(2020, null, 0.75), era(null, 1999, 0, 0.25)] })),
    ['tr-A', 'tr-E', 'tr-F', 'tr-G'],
  );
});

test('the expansion tops up an era the week could not fill', async () => {
  const asked: string[] = [];
  const list = await build(pool.slice(0, 4), popList(3, { eras: [era(2020, null, 0.67)] }), {
    expandGenre: async (bucket) => {
      asked.push(bucket);
      return [candidate('X', 2024), candidate('Y', 2025)];
    },
  });
  assert.deepEqual(asked, ['Pop']);
  assert.deepEqual(list, ['tr-A', 'tr-X', 'tr-Y']);
});

test('recordings shorter than 75 seconds are left out of genre playlists', async () => {
  const list = await build(
    [candidate('A', 2021, 41_000), candidate('B', 2021, 200_000), candidate('C', 2021)],
    popList(3),
  );
  assert.deepEqual(list, ['tr-B', 'tr-C']);
});

test('with a review, the best fits make the playlist, within its eras', async () => {
  const fits: Record<string, number> = { A: 9, B: 8, C: 2, D: 3, E: 4, F: 9, G: 7 };
  const seen: ReviewDraft[][] = [];
  const list = await build(pool, popList(3, { eras: [era(2020, null, 0.67)] }), {
    review: async (drafts) => {
      seen.push(drafts);
      return new Map<string, ReviewVerdict>(
        drafts.map((draft) => [
          draft.trackId,
          {
            bucket: 'Pop',
            action: 'keep',
            reason: 'test',
            confidence: 'high',
            fit: fits[draft.track.artist] ?? null,
            cached: false,
          },
        ]),
      );
    },
  });
  // Every candidate fits in a draft three times the size.
  assert.equal(seen[0]?.length, 7);
  // Two from 2020 on (the best two: F 9, G 7), then the best of the rest (A 9); best first.
  assert.deepEqual(list, ['tr-A', 'tr-F', 'tr-G']);
});

// The review's cache -----------------------------------------------------------------------

function fakeClient(): { client: ReviewClient; requests: Anthropic.MessageStreamParams[] } {
  const requests: Anthropic.MessageStreamParams[] = [];
  const client: ReviewClient = {
    messages: {
      stream: (params) => {
        requests.push(params);
        const line = String(params.messages[0]?.content).split('\n')[1] ?? '{}';
        const { id } = JSON.parse(line) as { id: string };
        return {
          finalMessage: async () =>
            ({
              id: 'msg',
              type: 'message',
              role: 'assistant',
              model: 'claude-opus-5-5',
              stop_reason: 'tool_use',
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'submit_verdicts',
                  input: {
                    verdicts: [
                      { id, action: 'keep', bucket: '', reason: 'ok', confidence: 'high', fit: 8 },
                    ],
                  },
                },
              ],
            }) as unknown as Anthropic.Message,
        };
      },
    },
  };
  return { client, requests };
}

test("a playlist's brief is part of what the request describes, so a new brief asks again", async () => {
  const db = openDb(':memory:');
  const settings = {
    model: 'claude-opus-5-5',
    webSearch: false,
    maxSearches: 0,
    effort: 'medium' as const,
  };
  const vocabulary = defaultVocabulary();
  const c = candidate('E', 2021);
  const draft: ReviewDraft = {
    trackId: 'tr-E',
    playlist: { id: 'pl-discover-pop', name: 'Discover: Pop', genres: ['Pop'] },
    bucket: 'Pop',
    track: trackFor(c),
    candidate: c,
    years: { confirmed: 2021, bound: 2021, source: 'first release' },
  };
  const listener = (brief: string) => [
    { name: 'Discover: Pop', genres: ['Pop'], brief },
    { name: 'Chill', genres: ['Pop'] },
  ];
  assert.match(
    describeRules(vocabulary, listener('bright and current')),
    /brief: bright and current/,
  );
  const first = fakeClient();
  const verdict = await new AiReviewer(db, first.client, settings, vocabulary).review(
    [draft],
    listener('bright and current'),
  );
  assert.equal(verdict.get('tr-E')?.fit, 8);
  const same = fakeClient();
  const cached = await new AiReviewer(db, same.client, settings, vocabulary).review(
    [draft],
    listener('bright and current'),
  );
  assert.equal(same.requests.length, 0);
  assert.equal(cached.get('tr-E')?.fit, 8);
  const changed = fakeClient();
  await new AiReviewer(db, changed.client, settings, vocabulary).review(
    [draft],
    listener('slow and late-night'),
  );
  assert.equal(changed.requests.length, 1);
  // The same recording drafted into another playlist is scored for that one.
  const elsewhere = fakeClient();
  await new AiReviewer(db, elsewhere.client, settings, vocabulary).review(
    [{ ...draft, playlist: { ...draft.playlist, id: 'pl-chill', name: 'Chill' } }],
    listener('slow and late-night'),
  );
  assert.equal(elsewhere.requests.length, 1);
});

test('the stock a playlist was filled from is counted in distinct artists, per era', async () => {
  const depth = new Map();
  await build(
    [...pool, candidate('E', 2024), { ...candidate('E', 2025), title: 'other' }],
    popList(2, { eras: [era(2020, null, 0.5)] }),
    { depth },
  );
  assert.deepEqual(depth.get('Discover: Pop'), {
    target: 6,
    artists: 7,
    banked: 0,
    candidates: 9,
    eras: [
      // E, F and G from 2020 on (E three times, one artist), against 3 for its one place.
      { era: '2020+', places: 1, target: 3, artists: 3, banked: 0, weeks: 3 },
      { era: 'rest', places: 1, target: 3, artists: 4, banked: 0, weeks: 4 },
    ],
    short: false,
  });
  const thin = new Map();
  await build(pool.slice(0, 3), popList(2, { eras: [era(2020, null, 0.5)] }), { depth: thin });
  assert.equal(thin.get('Discover: Pop')?.short, true);
  assert.equal(thin.get('Discover: Pop')?.eras[0]?.artists, 0);
});

test("a playlist's rest is its years less its eras and the years another playlist claims", () => {
  const vocabulary = defaultVocabulary();
  // The live setup: eras that cover every year, and an era gap Classic Rock claims.
  const specs = parsePlaylists(
    [
      {
        genre: 'Classic Rock',
        years: { from: 1965, to: 1991 },
        eras: [{ from: 1968, to: 1979, share: 0.7 }],
      },
      {
        genre: 'Hard Rock',
        years: { from: 1968 },
        eras: [
          { from: 2010, share: 0.45 },
          { from: 1985, to: 2009, share: 0.35 },
        ],
      },
      {
        genre: 'Pop',
        eras: [
          { from: 2020, share: 0.75 },
          { from: 2000, to: 2019, share: 0.15 },
          { to: 1999, max: 0.1 },
        ],
      },
      {
        genre: 'Folk',
        years: { from: 1960 },
        eras: [
          { from: 2010, share: 0.6 },
          { from: 1960, to: 1979, share: 0.25 },
        ],
      },
    ],
    { size: 20, minTracks: 15 },
    vocabulary,
  );
  const rest = (genre: string) => {
    const spec = specs.find((entry) => entry.kind === 'genre' && entry.genres[0] === genre);
    assert.ok(spec?.kind === 'genre');
    return restYears(spec, specs, vocabulary);
  };
  // Hard Rock before 1985 is Classic Rock's (it claims hard rock before 1990).
  assert.deepEqual(rest('Hard Rock'), []);
  assert.deepEqual(rest('Pop'), []);
  // Rock claims Classic Rock from 1990, but Rock has no playlist here.
  assert.deepEqual(rest('Classic Rock'), [
    { from: 1965, to: 1967 },
    { from: 1980, to: 1991 },
  ]);
  assert.deepEqual(rest('Folk'), [{ from: 1980, to: 2009 }]);
  // With a Rock playlist (the live Alternative), Rock takes Classic Rock from 1990.
  const withRock = [
    ...specs,
    ...parsePlaylists([{ genre: 'Rock' }], { size: 20, minTracks: 15 }, vocabulary),
  ];
  const classic = specs.find(
    (entry) => entry.kind === 'genre' && entry.genres[0] === 'Classic Rock',
  );
  assert.ok(classic?.kind === 'genre');
  assert.deepEqual(restYears(classic, withRock, vocabulary), [
    { from: 1965, to: 1967 },
    { from: 1980, to: 1989 },
  ]);
  // An empty rest wants no stock of its own.
  const hardRock = specs.find((entry) => entry.kind === 'genre' && entry.genres[0] === 'Hard Rock');
  assert.ok(hardRock?.kind === 'genre');
  const rows = bucketStock(hardRock, [], () => null, rest('Hard Rock'));
  assert.deepEqual(
    rows.map((row) => [row.era, row.places, row.target]),
    [
      ['2010+', 9, 27],
      ['1985-2009', 7, 21],
      ['rest', 4, 0],
    ],
  );
});
