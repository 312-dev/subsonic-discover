import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { Playlist, Track } from '../src/catalog/types.ts';
import {
  buildPlaylists,
  catalogSize,
  EARLIER_PICKS,
  ensureCountChanges,
  type BuildInput,
  type GenrePlaylistSpec,
} from '../src/discovery/build.ts';
import type { Candidate } from '../src/discovery/candidates.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { legacyGenrePlaylists } from '../src/discovery/playlist-specs.ts';
import {
  defaultDefinitions,
  defaultVocabulary,
  mergeDefinitions,
  Vocabulary,
} from '../src/discovery/vocabulary.ts';

const candidate = (artist: string, title: string, genre?: string): Candidate => ({
  artist,
  title,
  album: null,
  recordingMbid: null,
  isrcs: [],
  urlRels: [],
  tags: genre ? { recording: [{ tag: genre, count: 1, genre_mbid: 'g' }] } : undefined,
  year: null,
  source: 'test',
});

const trackFor = (c: Candidate): Track => ({
  id: `tr-${c.artist}-${c.title}`.replace(/\s+/g, ''),
  provider: 'itunes',
  providerTrackId: '1',
  title: c.title,
  artist: c.artist,
  album: 'Album',
  albumId: `al-${c.artist}`,
  artistId: `ar-${c.artist}`,
  year: 2020,
  genre: null,
  trackNumber: 1,
  discNumber: 1,
  isrc: null,
  recordingMbid: null,
  appleUrl: null,
  previewUrl: 'http://example.invalid/p.m4a',
  artworkUrl: null,
  storefront: 'us',
  matchKey: matchKey(c.artist, c.title),
  source: c.source,
  createdAt: 0,
});

/** Genre playlists from the older settings, as the config reads them. */
function legacy(
  settings: {
    mode: 'auto' | 'list';
    genres?: string[];
    count?: number;
    size?: number;
    minTracks?: number;
  },
  vocabulary: Vocabulary = defaultVocabulary(),
): GenrePlaylistSpec[] {
  return legacyGenrePlaylists(
    { genres: [], count: 0, size: 3, minTracks: 2, ...settings },
    vocabulary,
  );
}

function input(overrides: Partial<BuildInput> = {}): BuildInput {
  return {
    candidates: [],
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
      playlistSize: 5,
      maxPerArtist: 2,
      genrePlaylists: [],
      explorationPlaylist: false,
      earlierPicks: 3,
    },
    ...overrides,
  };
}

const pl = (id: string, trackIds: string[]): Playlist => ({ id, name: id, comment: '', trackIds });

test('song-count rule: an unchanged count is changed by trimming Earlier picks', () => {
  const playlists = [pl('pl-discover-weekly', ['a', 'b', 'c']), pl(EARLIER_PICKS.id, ['x', 'y'])];
  const count = ensureCountChanges(playlists, new Set(), 5, []);
  assert.equal(count, 4);
  assert.deepEqual(playlists[1]?.trackIds, ['x']);
});

test('song-count rule: a starred track in Earlier picks is not the one trimmed', () => {
  const playlists = [pl('pl-discover-weekly', ['a', 'b']), pl(EARLIER_PICKS.id, ['x', 'y'])];
  // y is starred, so removing it from the playlist would not change the catalog size.
  const count = ensureCountChanges(playlists, new Set(['y']), 4, []);
  assert.equal(count, 3);
  assert.deepEqual(playlists[1]?.trackIds, ['y']);
});

test('song-count rule: with an empty tail a spare earlier track is added', () => {
  const playlists = [pl('pl-discover-weekly', ['a', 'b']), pl(EARLIER_PICKS.id, [])];
  const count = ensureCountChanges(playlists, new Set(), 2, ['old']);
  assert.equal(count, 3);
  assert.deepEqual(playlists[1]?.trackIds, ['old']);
});

test('song-count rule: with no earlier tracks at all Discover Weekly loses its last track', () => {
  const playlists = [pl('pl-discover-weekly', ['a', 'b', 'c']), pl(EARLIER_PICKS.id, [])];
  const count = ensureCountChanges(playlists, new Set(), 3, []);
  assert.equal(count, 2);
  assert.deepEqual(playlists[0]?.trackIds, ['a', 'b']);
});

test('song-count rule: only rebuilt playlists change, and none is emptied for it', () => {
  // A Friday run rebuilt only the one-track new releases list; the rest were carried over.
  const playlists = [
    pl('pl-discover-weekly', ['a', 'b', 'c']),
    pl('pl-release-radar', ['n']),
    pl(EARLIER_PICKS.id, ['x', 'y']),
  ];
  const count = ensureCountChanges(playlists, new Set(), 6, [], (id) => id === 'pl-release-radar');
  assert.equal(count, 6);
  assert.deepEqual(
    playlists.map((playlist) => playlist.trackIds),
    [['a', 'b', 'c'], ['n'], ['x', 'y']],
  );
  // With two tracks the rebuilt list gives one up.
  const two = [pl('pl-discover-weekly', ['a']), pl('pl-release-radar', ['n', 'm'])];
  assert.equal(
    ensureCountChanges(two, new Set(), 3, [], (id) => id === 'pl-release-radar'),
    2,
  );
  assert.deepEqual(two[1]?.trackIds, ['n']);
});

test('song-count rule: a count that already differs is left alone', () => {
  const playlists = [pl('pl-discover-weekly', ['a', 'b']), pl(EARLIER_PICKS.id, ['x'])];
  assert.equal(ensureCountChanges(playlists, new Set(), 10, []), 3);
  assert.equal(catalogSize(playlists, new Set(['z'])), 4);
});

test('buildPlaylists always changes the count against the previous cycle', async () => {
  for (let previous = 1; previous <= 12; previous += 1) {
    const candidates = Array.from({ length: 6 }, (_, index) =>
      candidate(`Artist ${index}`, `Song ${previous}-${index}`),
    );
    const previousTracks = Array.from({ length: 6 }, (_, index) =>
      trackFor(candidate(`Old ${index}`, `Old ${index}`)),
    );
    const result = await buildPlaylists(
      input({ candidates, previousTracks, previousSongCount: previous }),
    );
    assert.notEqual(result.songCount, previous, `count stayed at ${previous}`);
    assert.equal(result.songCount, catalogSize(result.playlists, new Set()));
  }
});

test('Discover Weekly keeps at most maxPerArtist per artist and only resolves what it needs', async () => {
  const resolved: string[] = [];
  const candidates = [
    candidate('A', '1'),
    candidate('A', '2'),
    candidate('A', '3'),
    candidate('B', '1'),
    candidate('C', '1'),
    candidate('D', '1'),
    candidate('E', '1'),
  ];
  const result = await buildPlaylists(
    input({
      candidates,
      resolve: async (c) => {
        resolved.push(`${c.artist}${c.title}`);
        return trackFor(c);
      },
    }),
  );
  const weekly = result.playlists[0]?.trackIds ?? [];
  assert.equal(weekly.length, 5);
  assert.ok(!resolved.includes('A3'), 'a third track by A was resolved');
  assert.ok(!resolved.includes('E1'), 'resolution continued past a full playlist');
});

test('a candidate without a preview is dropped and the next one fills its slot', async () => {
  const candidates = [candidate('A', '1'), candidate('B', '1'), candidate('C', '1')];
  const result = await buildPlaylists(
    input({
      candidates,
      resolve: async (c) => (c.artist === 'B' ? null : trackFor(c)),
      options: { ...input().options, playlistSize: 2 },
    }),
  );
  assert.deepEqual(result.playlists[0]?.trackIds, [
    trackFor(candidates[0] as Candidate).id,
    trackFor(candidates[2] as Candidate).id,
  ]);
});

test('never repeat: tracks the accept check rejects are not offered, but may sit in Earlier picks', async () => {
  const offered = new Set([matchKey('A', '1')]);
  const candidates = [candidate('A', '1'), candidate('B', '1')];
  const previousTracks = [trackFor(candidate('A', '1'))];
  const result = await buildPlaylists(
    input({
      candidates,
      previousTracks,
      accept: (track, use) => use === 'earlier' || !offered.has(track.matchKey),
    }),
  );
  const weekly = result.playlists.find((playlist) => playlist.id === 'pl-discover-weekly');
  const earlier = result.playlists.find((playlist) => playlist.id === EARLIER_PICKS.id);
  assert.deepEqual(weekly?.trackIds, [trackFor(candidate('B', '1')).id]);
  assert.deepEqual(earlier?.trackIds, [trackFor(candidate('A', '1')).id]);
});

test('genre playlists in auto mode need the minimum and use expansion when short', async () => {
  const candidates = [
    candidate('W1', 'x'),
    candidate('J1', '1', 'jazz'),
    candidate('J2', '1', 'jazz'),
    candidate('R1', '1', 'rock'),
  ];
  const expanded: string[] = [];
  const result = await buildPlaylists(
    input({
      candidates,
      rankedGenres: ['Rock', 'Jazz'],
      expandGenre: async (bucket) => {
        expanded.push(bucket);
        return bucket === 'Jazz' ? [candidate('J3', '1', 'jazz')] : [];
      },
      options: {
        ...input().options,
        playlistSize: 1,
        genrePlaylists: legacy({ mode: 'auto', count: 2, minTracks: 2, size: 3 }),
      },
    }),
  );
  assert.deepEqual(result.genres, ['Jazz']);
  const jazz = result.playlists.find((playlist) => playlist.name === 'Discover: Jazz');
  assert.equal(jazz?.id, 'pl-discover-jazz');
  assert.equal(jazz?.trackIds.length, 3);
  assert.deepEqual(expanded, ['Rock', 'Jazz']);
});

test('genre playlists in list mode are published even when short, with stable ids; empty ones are not', async () => {
  const result = await buildPlaylists(
    input({
      candidates: [candidate('H1', '1', 'hip hop')],
      options: {
        ...input().options,
        playlistSize: 0,
        genrePlaylists: legacy({ mode: 'list', genres: ['hip hop', 'Classical'] }),
      },
    }),
  );
  assert.deepEqual(
    result.playlists.map((playlist) => [playlist.id, playlist.name, playlist.trackIds.length]),
    // Empty playlists (Discover Weekly with size 0, Classical, Earlier picks) are left out.
    [['pl-discover-hip-hop', 'Discover: Hip Hop', 1]],
  );
});

/** Real tags; the years are those of the reissues ListenBrainz names for these recordings. */
const REAL = JSON.parse(
  readFileSync(new URL('./fixtures/lb-genre-tags.json', import.meta.url), 'utf8'),
) as Record<string, { artist: string; title: string; tags: Candidate['tags'] }>;
const REISSUED: Array<[mbid: string, listenBrainzYear: number, appleYear: number]> = [
  ['eaaf5c69-b3f5-494f-bdb5-5bf0510a5cfc', 1990, 1976], // Hall & Oates, "Rich Girl"
  ['57151267-3479-4173-96d2-01761c0761b8', 1996, 1976], // Andrew Gold, "Lonely Boy"
  ['eb686af1-889a-4065-90b8-fec847e87a5e', 1990, 1980], // Michael McDonald, "I Keep Forgettin'"
];

async function eraPlaylists(cachedYear?: BuildInput['cachedYear']) {
  const candidates = REISSUED.map(([mbid, year]) => {
    const real = REAL[mbid];
    assert.ok(real, mbid);
    return { ...candidate(real.artist, real.title), recordingMbid: mbid, tags: real.tags, year };
  });
  const years = new Map(REISSUED.map(([mbid, , apple]) => [mbid, apple]));
  const result = await buildPlaylists(
    input({
      candidates,
      cachedYear: cachedYear ?? undefined,
      options: {
        ...input().options,
        playlistSize: 0,
        genrePlaylists: legacy({ mode: 'list', genres: ['Classic Rock', 'Pop'], size: 3 }),
      },
    }),
  );
  const size = (id: string) => result.playlists.find((p) => p.id === id)?.trackIds.length ?? 0;
  return { classic: size('pl-discover-classic-rock'), pop: size('pl-discover-pop'), years };
}

test("the era rule uses the store's original year when ListenBrainz names a reissue", async () => {
  const before = await eraPlaylists();
  assert.deepEqual([before.classic, before.pop], [0, 3], 'reissue years leave them in Pop');
  const after = await eraPlaylists(
    (c) =>
      new Map(REISSUED.map(([mbid, , apple]) => [mbid, apple])).get(c.recordingMbid ?? '') ?? null,
  );
  assert.deepEqual([after.classic, after.pop], [3, 0], 'original years put them in Classic Rock');
  // A cache miss leaves the ListenBrainz year, and so the bucket, as it was.
  const miss = await eraPlaylists(() => null);
  assert.deepEqual([miss.classic, miss.pop], [0, 3]);
});

test('a genre playlist uses the configured vocabulary, user definitions included', async () => {
  const vocabulary = new Vocabulary(
    mergeDefinitions(
      defaultDefinitions(),
      [{ name: 'Shoegaze', tags: ['shoegaze'], before: 'Indie' }],
      'g',
    ),
  );
  const candidates = ['A', 'B', 'C'].map((artist) => candidate(artist, '1', 'shoegaze'));
  const result = await buildPlaylists(
    input({
      candidates,
      vocabulary,
      options: {
        ...input().options,
        playlistSize: 0,
        genrePlaylists: legacy({ mode: 'list', genres: ['Shoegaze'] }, vocabulary),
      },
    }),
  );
  assert.equal(result.playlists.find((p) => p.id === 'pl-discover-shoegaze')?.trackIds.length, 3);
});

/** A genre playlist definition, as the config builds one. */
const genrePlaylist = (
  genres: string[],
  extra: Partial<Extract<GenrePlaylistSpec, { kind: 'genre' }>> = {},
): Extract<GenrePlaylistSpec, { kind: 'genre' }> => ({
  kind: 'genre',
  id: `pl-discover-${genres[0]?.toLowerCase()}`,
  name: `Discover: ${genres[0]}`,
  genres,
  years: null,
  size: 3,
  minTracks: 1,
  shared: false,
  color: null,
  seeds: 5,
  tagRadio: true,
  ...extra,
});

async function genreRun(
  genrePlaylists: GenrePlaylistSpec[],
  candidates: Candidate[],
  more: Partial<BuildInput> = {},
) {
  const result = await buildPlaylists(
    input({
      candidates,
      ...more,
      options: { ...input().options, playlistSize: 0, genrePlaylists },
    }),
  );
  return new Map(
    result.playlists
      .filter((playlist) => playlist.id.startsWith('pl-discover-') || playlist.id.startsWith('pl-'))
      .filter((playlist) => playlist.trackIds.length > 0)
      .map((playlist) => [playlist.id, playlist.trackIds]),
  );
}

test('genre playlists and "my top genres" mix; auto skips genres a genre entry covers', async () => {
  const candidates = [
    candidate('R1', '1', 'rock'),
    candidate('R2', '1', 'rock'),
    candidate('J1', '1', 'jazz'),
    candidate('F1', '1', 'folk'),
  ];
  const lists = await genreRun(
    [genrePlaylist(['Rock']), { kind: 'auto', count: 1, size: 3, minTracks: 1 }],
    candidates,
    { rankedGenres: ['Rock', 'Jazz', 'Folk'] },
  );
  assert.deepEqual([...lists.keys()], ['pl-discover-rock', 'pl-discover-jazz']);
});

test('a track lands in the first playlist that wants it, unless a later one is shared', async () => {
  const candidates = [
    candidate('R1', '1', 'rock'),
    candidate('R2', '1', 'rock'),
    candidate('J1', '1', 'jazz'),
  ];
  const mix = (shared: boolean) =>
    genrePlaylist(['Rock', 'Jazz'], { id: 'pl-mix', name: 'Mix', shared });
  const exclusive = await genreRun([genrePlaylist(['Rock']), mix(false)], candidates);
  assert.equal(exclusive.get('pl-discover-rock')?.length, 2);
  assert.deepEqual(exclusive.get('pl-mix'), [trackFor(candidates[2] as Candidate).id]);
  const shared = await genreRun([genrePlaylist(['Rock']), mix(true)], candidates);
  assert.equal(shared.get('pl-discover-rock')?.length, 2);
  assert.equal(shared.get('pl-mix')?.length, 3, 'a shared playlist may repeat earlier tracks');
});

test('a year range keeps only records of those years; too few tracks is no playlist', async () => {
  const dated = (artist: string, year: number) => ({ ...candidate(artist, '1', 'rock'), year });
  const candidates = [dated('A', 1972), dated('B', 1985), dated('C', 2001), dated('D', 1979)];
  const seventies = genrePlaylist(['Rock'], {
    id: 'pl-seventies',
    name: 'Seventies Rock',
    years: { from: 1970, to: 1979 },
  });
  const lists = await genreRun([seventies], candidates);
  assert.deepEqual(lists.get('pl-seventies'), [
    trackFor(candidates[0] as Candidate).id,
    trackFor(candidates[3] as Candidate).id,
  ]);
  const tooFew = await genreRun([{ ...seventies, minTracks: 3 }], candidates);
  assert.equal(tooFew.has('pl-seventies'), false);
});

test("a genre playlist's seeds and tag radio setting reach its expansion", async () => {
  const asked: unknown[] = [];
  await genreRun([genrePlaylist(['Rock'], { seeds: 2, tagRadio: false })], [], {
    expandGenre: async (bucket, options) => {
      asked.push([bucket, options]);
      return [];
    },
  });
  assert.deepEqual(asked, [['Rock', { seeds: 2, tagRadio: false }]]);
});

/** A fixed list as the config builds one, over the candidates' artists and titles. */
const fixedList = (id: string, songs: Candidate[]): GenrePlaylistSpec => ({
  kind: 'fixed',
  id,
  name: id,
  tracks: songs.map((c) => ({ artist: c.artist, title: c.title, year: null })),
  color: null,
  energyOrder: false,
});

test('a fixed list is served as written, and later playlists do not repeat its tracks', async () => {
  const songs = [candidate('Z', 'last'), candidate('A', 'first'), candidate('M', 'middle')];
  const spec = fixedList('pl-oldies', songs);
  const rock = genrePlaylist(['Rock'], { minTracks: 1 });
  const result = await buildPlaylists(
    input({
      candidates: [candidate('A', 'first', 'rock'), candidate('B', 'other', 'rock')],
      // Refused by the rules every other playlist follows (say, heard): the fixed list keeps it.
      accept: (track) => track.artist !== 'M',
      fixed: async (wanted) => wanted.tracks.map((t) => trackFor(candidate(t.artist, t.title))),
      options: {
        ...input().options,
        playlistSize: 0,
        genrePlaylists: [spec, rock],
        earlierPicks: 0,
      },
    }),
  );
  const oldies = result.playlists.find((p) => p.id === 'pl-oldies');
  assert.deepEqual(
    oldies?.trackIds,
    songs.map((c) => trackFor(c).id),
  );
  assert.equal(oldies?.comment, '30 second previews: a fixed list of songs you do not own');
  assert.ok(result.rebuilt.has('pl-oldies'));
  assert.deepEqual(result.playlists.find((p) => p.id === rock.id)?.trackIds, [
    trackFor(candidate('B', 'other')).id,
  ]);
});

test('the song-count rule never trims a fixed list', async () => {
  const songs = [candidate('A', '1'), candidate('B', '2'), candidate('C', '3')];
  const result = await buildPlaylists(
    input({
      // Same count as last time, with no other playlist to trim: the rule must leave it.
      previousSongCount: 3,
      fixed: async (wanted) => wanted.tracks.map((t) => trackFor(candidate(t.artist, t.title))),
      options: {
        ...input().options,
        playlistSize: 0,
        earlierPicks: 0,
        genrePlaylists: [fixedList('pl-oldies', songs)],
      },
    }),
  );
  assert.equal(result.playlists.find((p) => p.id === 'pl-oldies')?.trackIds.length, 3);
  assert.equal(result.songCount, 3);
});
