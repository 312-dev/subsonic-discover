/**
 * Seeded playlists (a genre entry with "seeded", such as Roots): steered by a fixed list
 * of seed artists instead of the listener's taste, kept apart from their taste both ways.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { replenish } from '../src/bank/replenish.ts';
import { careerExcludedCount, musicBrainzStart } from '../src/bank/career.ts';
import { bankAdd, bankEntries } from '../src/bank/store.ts';
import { createApp } from '../src/app.ts';
import { upsertTrack } from '../src/catalog/store.ts';
import type { Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { openDb, type Db } from '../src/db.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import {
  buildPlaylists,
  type BuildInput,
  type GenrePlaylistSpec,
  type ReviewVerdict,
} from '../src/discovery/build.ts';
import type { Candidate } from '../src/discovery/candidates.ts';
import { describePlaylists, parsePlaylists } from '../src/discovery/playlist-specs.ts';
import type { DeezerTrack } from '../src/preview/deezer.ts';
import { knownArtists, librarySeeds, type Services } from '../src/refresh.ts';
import {
  addLocalPlay,
  countedArtistNames,
  loadHeard,
  registerSeededSongs,
  seededSongKeys,
  setTasteExcluded,
  tasteExcludedCount,
} from '../src/sources/listen-index.ts';
import { defaultVocabulary } from '../src/discovery/vocabulary.ts';
import {
  artistName,
  recordingMbid as worldRecording,
  startFakeWorld,
  trackId,
  trackTitle,
  worldEnv,
} from './helpers/fake-world.ts';
import { setLogSink } from '../src/log.ts';

setLogSink(() => undefined);

const defaults = { size: 20, minTracks: 15 };

export const ROOTS = {
  name: 'Roots',
  id: 'pl-roots',
  size: 20,
  genres: ['Classic Rock', 'Rock', 'Blues', 'Hard Rock', 'Metal', 'R&B and Soul'],
  eras: [
    { to: 1989, share: 0.85 },
    { from: 1990, max: 0.15 },
  ],
  seeded: {
    artists: ['Muddy Waters', 'Chuck Berry', 'Little Richard'],
    library: true,
    startedBy: 2000,
    styleCap: 0.5,
  },
  brief: 'older rock, blues and rock and roll; deep cuts over staples',
};

test('a seeded entry is read from the config and checked', () => {
  const vocabulary = defaultVocabulary();
  const [spec] = parsePlaylists([ROOTS], defaults, vocabulary);
  assert.equal(spec?.kind, 'genre');
  assert.deepEqual(spec?.kind === 'genre' ? spec.seeded : null, {
    artists: ['Muddy Waters', 'Chuck Berry', 'Little Richard'],
    library: true,
    startedBy: 2000,
    styleCap: 0.5,
  });
  assert.equal(spec?.name, 'Roots');
  const bad = (seeded: unknown) => () =>
    parsePlaylists([{ ...ROOTS, seeded }], defaults, vocabulary);
  assert.throws(bad({ artists: [] }), /"seeded.artists" must list/);
  assert.throws(bad({ artists: ['X'], styleCap: 2 }), /"seeded.styleCap"/);
  assert.throws(bad({ artists: ['X'], startedBy: 'old' }), /"seeded.startedBy"/);
  assert.throws(bad({ artists: ['X'], colour: 1 }), /"seeded.colour" is not a setting/);
  // Without "seeded" an entry is a taste-driven genre playlist as before.
  const [plain] = parsePlaylists([{ genre: 'Blues' }], defaults, vocabulary);
  assert.equal(plain?.kind === 'genre' ? plain.seeded : 'other', undefined);
});

const track = (n: number, artist = `Artist ${n}`): Track => ({
  id: `tr-${n}`,
  provider: 'itunes',
  providerTrackId: String(n),
  title: `Song ${n}`,
  artist,
  album: 'Album',
  albumId: `al-${n}`,
  artistId: `ar-${n}`,
  year: 1970,
  genre: null,
  trackNumber: 1,
  discNumber: 1,
  isrc: null,
  recordingMbid: `00000000-0000-4000-8000-00000000000${n}`,
  appleUrl: null,
  previewUrl: 'http://127.0.0.1:9/p.m4a',
  artworkUrl: null,
  storefront: 'us',
  matchKey: matchKey(artist, `Song ${n}`),
  source: 'test',
  createdAt: 0,
});

/** A committed cycle serving tr-1 in Roots and tr-2 in a taste-driven playlist. */
function serve(db: Db): void {
  upsertTrack(db, track(1));
  upsertTrack(db, track(2));
  db.prepare(
    "INSERT INTO cycles (id, started_at, finished_at, status) VALUES (1, 0, 1, 'committed')",
  ).run();
  const playlist = db.prepare(
    'INSERT INTO playlists (cycle_id, id, name, position) VALUES (1, ?, ?, ?)',
  );
  playlist.run('pl-roots', 'Roots', 0);
  playlist.run('pl-discover-blues', 'Discover: Blues', 1);
  const entry = db.prepare(
    'INSERT INTO playlist_entries (cycle_id, playlist_id, position, track_id) VALUES (1, ?, 0, ?)',
  );
  entry.run('pl-roots', 'tr-1');
  entry.run('pl-discover-blues', 'tr-2');
}

test('a Roots play or star is kept but reaches neither taste nor ListenBrainz', async () => {
  // A stand-in ListenBrainz that records the "love" feedback sent to it.
  const loved: string[] = [];
  const lb = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      if (request.url === '/1/feedback/recording-feedback') {
        loved.push((JSON.parse(body) as { recording_mbid: string }).recording_mbid);
      }
      response.setHeader('Content-Type', 'application/json');
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => lb.listen(0, '127.0.0.1', resolve));
  const lbUrl = `http://127.0.0.1:${(lb.address() as AddressInfo).port}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-seeded-'));
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ playlists: [ROOTS, { genre: 'Blues' }] }),
  );
  const app = createApp(
    loadConfig({
      SD_DATA_DIR: dir,
      SD_USER: 'u',
      SD_PASSWORD: 'p',
      SD_PORT: '0',
      SD_HOST: '127.0.0.1',
      SD_LOG_LEVEL: 'error',
      SD_LISTENBRAINZ_USER: 'tester',
      SD_LISTENBRAINZ_TOKEN: 'test-token',
      SD_LISTENBRAINZ_API: lbUrl,
      SD_LISTENBRAINZ_LOVE_ON_STAR: 'true',
    }),
    { background: false },
  );
  try {
    serve(app.db);
    app.catalog.reload();
    const port = await app.listen();
    for (const method of ['scrobble', 'star']) {
      for (const id of ['tr-1', 'tr-2']) {
        const response = await fetch(
          `http://127.0.0.1:${port}/rest/${method}?u=u&p=p&c=phone&f=json&id=${id}`,
        );
        await response.arrayBuffer();
      }
    }
    // The love is sent without waiting for it.
    for (let wait = 0; wait < 50 && loved.length === 0; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const plays = app.db.prepare('SELECT track_id FROM plays ORDER BY track_id').all();
    assert.deepEqual(
      plays.map((row) => row.track_id),
      ['tr-1', 'tr-2'],
    );
    const heard = loadHeard(app.db);
    assert.equal(heard.has(`l:${matchKey('Artist 1', 'Song 1')}`), false);
    assert.equal(heard.has(`l:${matchKey('Artist 2', 'Song 2')}`), true);
    const stars = app.db.prepare('SELECT track_id FROM stars ORDER BY track_id').all();
    assert.deepEqual(
      stars.map((row) => row.track_id),
      ['tr-1', 'tr-2'],
      'a starred Roots song is still saved',
    );
    assert.deepEqual(loved, [track(2).recordingMbid], 'only the taste-driven song is loved');
  } finally {
    lb.close();
    await app.close();
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Roots songs are left out of taste and survive the library's exclusion list", () => {
  const db = openDb(':memory:');
  serve(db);
  registerSeededSongs(db, new Set(['pl-roots']));
  // Reading SD_TASTE_EXCLUDE_PLAYLISTS replaces its own songs and keeps Roots's.
  setTasteExcluded(db, [{ artist: 'Library', title: 'Song' }]);
  setTasteExcluded(db, []);
  assert.equal(tasteExcludedCount(db), 0, 'counts only the configured playlists');
  assert.deepEqual(seededSongKeys(db), new Set([matchKey('Artist 1', 'Song 1')]));
  // Its listens (scrobbled to ListenBrainz by the client itself) are not counted.
  db.prepare(
    "INSERT INTO artist_listens (artist, listened_at, recording, song) VALUES ('n:artist 1', 1, NULL, ?)",
  ).run(matchKey('Artist 1', 'Song 1'));
  assert.deepEqual(countedArtistNames(db), new Set());
  // A listen of a Roots song (scrobbled to ListenBrainz by some other client) does not
  // make its artist known; a listen of another of that artist's songs does.
  const heard = new Set([`t:${matchKey('Artist 1', 'Song 1')}`]);
  const isKnown = knownArtists(heard, new Set(), null, seededSongKeys(db));
  assert.equal(isKnown('Artist 1'), false);
  heard.add(`t:${matchKey('Artist 1', 'Other Song')}`);
  assert.equal(knownArtists(heard, new Set(), null, seededSongKeys(db))('Artist 1'), true);
  db.close();
});

// Builds -------------------------------------------------------------------------------

const song = (artist: string, tag: string, year: number, title = 'song'): Candidate => ({
  artist,
  title,
  album: null,
  recordingMbid: `mbid-${artist}-${title}`,
  isrcs: [],
  urlRels: [],
  tags: { recording: [{ tag, count: 3, genre_mbid: 'g' }] },
  year,
  firstReleaseYear: year,
  lengthMs: null,
  source: `bank:${matchKey(artist, title)}`,
});

const trackOf = (c: Candidate): Track => ({
  ...track(0, c.artist),
  id: `tr-${c.artist}-${c.title}`,
  title: c.title,
  year: c.year,
  recordingMbid: c.recordingMbid,
  matchKey: matchKey(c.artist, c.title),
});

const rootsList = (
  size: number,
  styleCap: number | null = 0.5,
): Extract<GenrePlaylistSpec, { kind: 'genre' }> => ({
  kind: 'genre',
  id: 'pl-roots',
  name: 'Roots',
  genres: ['Classic Rock', 'Rock', 'Blues', 'Hard Rock', 'Metal'],
  years: null,
  size,
  minTracks: 1,
  shared: false,
  color: null,
  seeds: 5,
  tagRadio: true,
  seeded: { artists: ['Seed'], library: false, startedBy: 2000, styleCap },
});

const bluesList: GenrePlaylistSpec = {
  kind: 'genre',
  id: 'pl-discover-blues',
  name: 'Discover: Blues',
  genres: ['Blues'],
  years: null,
  size: 3,
  minTracks: 1,
  shared: false,
  color: null,
  seeds: 5,
  tagRadio: true,
};

async function buildSeeded(
  specs: GenrePlaylistSpec[],
  bank: Candidate[],
  aims: Record<string, string>,
  more: Partial<BuildInput> = {},
) {
  const expanded: string[] = [];
  const result = await buildPlaylists({
    candidates: [],
    exploration: [],
    rankedGenres: [],
    previousGenres: [],
    previousTracks: [],
    pinnedIds: new Set(),
    previousSongCount: 0,
    resolve: async (c) => trackOf(c),
    accept: () => true,
    expandGenre: async (bucket) => {
      expanded.push(bucket);
      return [];
    },
    bank,
    aimOf: (c) => aims[c.artist] ?? null,
    week: 1,
    options: {
      playlistSize: 0,
      maxPerArtist: 2,
      genrePlaylists: specs,
      explorationPlaylist: false,
      earlierPicks: 0,
    },
    ...more,
  });
  const list = (id: string) =>
    (result.playlists.find((entry) => entry.id === id)?.trackIds ?? []).map(
      (trackId) => result.tracks.get(trackId)?.artist,
    );
  return { result, list, expanded };
}

test("a seeded playlist takes only the bank's songs aimed at it, and they stay its own", async () => {
  const bank = [
    song('Aimed Blues', 'blues', 1975),
    song('Aimed Rock', 'classic rock', 1972),
    song('Taste Blues', 'blues', 1976),
    song('Taste Rock', 'classic rock', 1974),
  ];
  const aims = {
    'Aimed Blues': 'pl-roots',
    'Aimed Rock': 'pl-roots',
    'Taste Blues': 'pl-discover-blues',
  };
  const { list, expanded } = await buildSeeded([rootsList(4, null), bluesList], bank, aims, {
    // The week's candidates (the listener's taste) never reach it.
    candidates: [song('Week Pick', 'blues', 1970)],
  });
  assert.deepEqual(list('pl-roots').sort(), ['Aimed Blues', 'Aimed Rock']);
  // The taste-driven playlist does not take the seeded playlist's songs.
  assert.deepEqual(list('pl-discover-blues').sort(), ['Taste Blues', 'Week Pick']);
  // Nothing is gathered for it from the listener's taste lanes.
  assert.deepEqual(expanded, ['Blues']);
});

test('a seeded playlist takes one song per artist', async () => {
  const bank = [
    song('Twice', 'blues', 1975, 'one'),
    song('Twice', 'blues', 1976, 'two'),
    song('Once', 'classic rock', 1972),
  ];
  const aims = { Twice: 'pl-roots', Once: 'pl-roots' };
  const { list } = await buildSeeded([rootsList(3, null)], bank, aims);
  assert.deepEqual(list('pl-roots').sort(), ['Once', 'Twice']);
});

test('no style area takes more than its cap; the list is published short instead', async () => {
  const blues = ['B1', 'B2', 'B3', 'B4', 'B5'].map((artist) => song(artist, 'blues', 1978));
  const bank = [...blues, song('Rock', 'classic rock', 1972)];
  const aims = Object.fromEntries(bank.map((c) => [c.artist, 'pl-roots']));
  const { list, result } = await buildSeeded([rootsList(4)], bank, aims);
  const got = list('pl-roots');
  assert.equal(got.length, 3, 'two blues (half of four) and the one rock song');
  assert.equal(got.filter((artist) => artist?.startsWith('B')).length, 2);
  assert.deepEqual(result.seededShort['Roots'], {
    size: 4,
    got: 3,
    styleHeld: 3,
    full: ['blues'],
  });
});

test("a seeded playlist's order is shuffled by the week, the same within a week", async () => {
  const bank = Array.from({ length: 12 }, (_, n) =>
    song(`Artist ${n}`, n % 2 ? 'blues' : 'classic rock', 1970 + n),
  );
  const aims = Object.fromEntries(bank.map((c) => [c.artist, 'pl-roots']));
  const week = async (n: number) =>
    (await buildSeeded([rootsList(4)], bank, aims, { week: n })).list('pl-roots');
  assert.deepEqual(await week(7), await week(7));
  const weeks = await Promise.all([1, 2, 3, 4].map(week));
  assert.ok(new Set(weeks.map((w) => w.join())).size > 1, 'different weeks, different picks');
  // Not simply the bank's order either.
  assert.ok(
    weeks.some(
      (w) =>
        w.join() !==
        bank
          .slice(0, 4)
          .map((c) => c.artist)
          .join(),
    ),
  );
});

test('the review cannot move a taste-driven song into a seeded playlist', async () => {
  const bank = [song('Aimed', 'blues', 1975), song('Taste', 'classic rock', 1975)];
  const aims = { Aimed: 'pl-roots', Taste: 'pl-discover-rock' };
  const rockList: GenrePlaylistSpec = {
    ...bluesList,
    id: 'pl-discover-rock',
    name: 'Discover: Classic Rock',
    genres: ['Classic Rock'],
  };
  const { list } = await buildSeeded([rootsList(3, null), rockList], bank, aims, {
    review: async (drafts) =>
      new Map<string, ReviewVerdict>(
        drafts.map((draft) => [
          draft.trackId,
          {
            // Both judged Blues: the taste song may not move into Roots.
            bucket: 'Blues',
            action: 'move',
            reason: 'test',
            confidence: 'high',
            fit: 8,
            cached: false,
          },
        ]),
      ),
  });
  assert.deepEqual(list('pl-roots'), ['Aimed']);
});

// The bank ------------------------------------------------------------------------------

interface WorldSong {
  id: number;
  artist: string;
  year: number;
  tag: string;
}

/**
 * Fake services for a seeded replenish: Deezer artists (ids), their related artists, radio,
 * top tracks in order, and albums (the career rule); MusicBrainz and ListenBrainz answer for
 * every song. Every outside call is recorded.
 */
function seededWorld(
  songs: WorldSong[],
  artists: Record<
    string,
    {
      id: number;
      related?: string[];
      radio?: number[];
      albums?: number[];
      /** MusicBrainz's begin year for the artist; 'fail' answers 503. */
      begins?: number | 'fail';
    }
  >,
) {
  const calls: string[] = [];
  const count = { deezer: 0, mb: 0, lb: 0 };
  const byCall: Record<string, number> = {};
  const call = (name: string, detail: string) => {
    count.deezer += 1;
    byCall[name] = (byCall[name] ?? 0) + 1;
    calls.push(`${name} ${detail}`);
  };
  const nameOf = (id: number) =>
    Object.entries(artists).find(([, entry]) => entry.id === id)?.[0] ?? '';
  const dz = (song: WorldSong): DeezerTrack => ({
    id: song.id,
    title: `song ${song.id}`,
    artist: { id: artists[song.artist]?.id ?? 0, name: song.artist },
    preview: 'https://cdn.example.invalid/p.mp3',
    link: `https://www.deezer.com/track/${song.id}`,
  });
  const byId = new Map(songs.map((song) => [song.id, song]));
  const services = {
    deezer: {
      get requestCount() {
        return count.deezer;
      },
      requestsByCall: byCall,
      searchPlaylists: async (query: string) => {
        call('searchPlaylists', query);
        return [];
      },
      playlistTracks: async () => [],
      track: async (id: string) => {
        call('track', id);
        return { ...dz(byId.get(Number(id)) as WorldSong), isrc: `ISRC${id}` };
      },
      search: async (artist: string, title: string) => {
        call('search', artist);
        const found = songs.find(
          (entry) => entry.artist === artist && title === `song ${entry.id}`,
        );
        // Deezer's search results carry the ISRC.
        return found ? [{ ...dz(found), isrc: `ISRC${found.id}` }] : [];
      },
      searchArtist: async (name: string) => {
        call('searchArtist', name);
        const entry = artists[name];
        return entry ? [{ id: entry.id, name }] : [];
      },
      artistTop: async (id: number, limit: number) => {
        call('artistTop', nameOf(id));
        return songs
          .filter((song) => song.artist === nameOf(id))
          .slice(0, limit)
          .map(dz);
      },
      artistRadio: async (id: number) => {
        call('artistRadio', nameOf(id));
        return (artists[nameOf(id)]?.radio ?? []).map((song) => dz(byId.get(song) as WorldSong));
      },
      relatedArtists: async (id: number) => {
        call('relatedArtists', nameOf(id));
        return (artists[nameOf(id)]?.related ?? []).map((name) => ({
          id: artists[name]?.id ?? 0,
          name,
          nb_fan: 1,
        }));
      },
      artistAlbums: async (id: number) => {
        call('artistAlbums', nameOf(id));
        return (artists[nameOf(id)]?.albums ?? []).map((year, n) => ({
          id: id * 100 + n,
          title: `album ${n}`,
          release_date: `${year}-05-01`,
        }));
      },
    },
    mb: {
      get requestCount() {
        return count.mb;
      },
      artistCareer: async (mbid: string) => {
        count.mb += 1;
        const name = mbid.replace(/^artist-/, '');
        calls.push(`mbArtist ${name}`);
        const begins = artists[name]?.begins;
        if (begins === 'fail') {
          throw new Error('HTTP 503 from musicbrainz');
        }
        return begins === undefined
          ? null
          : { begin: begins, earliestGroup: null, groupsComplete: true };
      },
      searchArtists: async (name: string) => {
        count.mb += 1;
        calls.push(`mbSearch ${name}`);
        return artists[name] ? [{ mbid: `artist-${name}`, name, score: 100 }] : [];
      },
      recordingsByIsrc: async (isrcs: string[]) => {
        count.mb += Math.ceil(isrcs.length / 40);
        return new Map(
          isrcs.map((isrc) => {
            const song = byId.get(Number(isrc.slice(4))) as WorldSong;
            return [
              isrc,
              [
                {
                  mbid: `mbid-${song.id}`,
                  firstReleaseDate: `${song.year}`,
                  credit: song.artist,
                  artistMbids: [`artist-${song.artist}`],
                },
              ],
            ];
          }),
        );
      },
      artistRecordings: async (artist: string, title: string) => {
        count.mb += 1;
        const song = byId.get(Number(title.slice(5))) as WorldSong;
        return [
          {
            mbid: `rec-${song.id}`,
            title,
            disambiguation: '',
            firstReleaseDate: `${song.year}`,
            lengthMs: null,
          },
        ];
      },
    },
    lb: {
      get requestCount() {
        return count.lb;
      },
      recordingMetadata: async (mbids: string[]) => {
        count.lb += 1;
        return Object.fromEntries(
          mbids.map((mbid) => {
            const song = byId.get(Number(mbid.slice(5))) as WorldSong;
            return [
              mbid,
              {
                artist: { name: song.artist },
                recording: {
                  name: `song ${song.id}`,
                  first_release_date: `${song.year}-01-01`,
                  length: 200_000,
                },
                tag: { recording: [{ tag: song.tag, count: 5, genre_mbid: 'g' }] },
              },
            ];
          }),
        );
      },
      // The listener's taste: a seeded playlist must never ask for it.
      topArtists: async () => {
        calls.push('listener topArtists');
        return [];
      },
      topRecordings: async () => {
        calls.push('listener topRecordings');
        return [];
      },
      artistMetadata: async () => [],
    },
    itunes: { requestCount: 0 },
    resolver: {
      prefetch: async () => undefined,
      resolve: async (candidate: Candidate): Promise<Track> => ({
        ...trackOf(candidate),
        id: `tr-${candidate.recordingMbid}`,
      }),
    },
  } as unknown as Services;
  return { services, calls, count, byCall };
}

function seededSetup(seeded: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-seeded-bank-'));
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      playlists: [
        {
          name: 'Roots',
          id: 'pl-roots',
          size: 4,
          genres: ['Classic Rock', 'Blues'],
          seeded,
        },
      ],
    }),
  );
  const config = loadConfig({
    SD_DATA_DIR: dir,
    SD_LISTENBRAINZ_USER: 'tester',
    SD_LOG_LEVEL: 'error',
    ...extraEnv,
  });
  return { dir, config, db: openDb(':memory:') };
}

/** Seed (ids 1-12, a top ten and two deep cuts), its circle, and two artists from after 2000. */
const SEED_SONGS: WorldSong[] = [
  ...Array.from({ length: 12 }, (_, n) => ({
    id: n + 1,
    artist: 'Seed',
    year: 1970 + n,
    tag: 'classic rock',
  })),
  { id: 21, artist: 'Near', year: 1971, tag: 'classic rock' },
  { id: 31, artist: 'Far Old', year: 1973, tag: 'blues' },
  { id: 41, artist: 'Far New', year: 2012, tag: 'blues' },
  { id: 51, artist: 'Radio Old', year: 1975, tag: 'classic rock' },
  { id: 52, artist: 'Radio Old', year: 2015, tag: 'classic rock' },
  { id: 61, artist: 'Radio New', year: 2010, tag: 'blues' },
  { id: 71, artist: 'Listener Fav', year: 1974, tag: 'blues' },
];
const SEED_ARTISTS = {
  Seed: { id: 1000, related: ['Near'], radio: [1, 51, 52, 61] },
  Near: { id: 2000, related: ['Far Old', 'Far New', 'Seed'] },
  'Far Old': { id: 3000, albums: [1969, 1973] },
  'Far New': { id: 4000, albums: [2005, 2012], begins: 2004 },
  'Radio Old': { id: 5000, albums: [1968, 2015] },
  'Radio New': { id: 6000, albums: [2008], begins: 2007 },
  'Listener Fav': { id: 7000 },
};

test('a seeded bucket is worked only from its seeds; post-2000 careers are left out', async () => {
  const logs: string[] = [];
  setLogSink((line) => logs.push(line));
  const { dir, config, db } = seededSetup({ artists: ['Seed'], startedBy: 2000 });
  try {
    // The listener knows Near: SD_LASTFM_SKIP_KNOWN must not steer a seeded playlist.
    addLocalPlay(db, 'Near', 'old favourite');
    const { services, calls, byCall } = seededWorld(SEED_SONGS, SEED_ARTISTS);
    await replenish({ db, config, services }, { budget: 10_000 });
    const banked = bankEntries(db);
    assert.ok(banked.length > 0);
    assert.ok(banked.every((entry) => entry.aim === 'pl-roots'));
    const artists = new Set(banked.map((entry) => entry.candidate.artist));
    // Its circle, old careers only; a late recording by an old artist is fine.
    assert.ok(artists.has('Far Old'));
    assert.ok(artists.has('Radio Old'));
    assert.ok(!artists.has('Far New'), 'first release 2005');
    assert.ok(!artists.has('Radio New'), 'first release 2008');
    assert.ok(!artists.has('Listener Fav'));
    // The seed's own songs only as deep cuts: none of its Deezer top ten.
    const seedSongs = banked
      .filter((entry) => entry.candidate.artist === 'Seed')
      .map((entry) => entry.candidate.title)
      .sort();
    assert.deepEqual(seedSongs, ['song 11', 'song 12']);
    // Nothing about the listener's taste was read, and no era playlist was searched.
    assert.ok(!calls.some((line) => line.startsWith('listener ')), calls.join('\n'));
    assert.equal(byCall.searchPlaylists ?? 0, 0);
    // The career rule looks up only artists with no song found from 2000 or before (Radio
    // Old's 1975 song settles it), once each.
    assert.deepEqual(calls.filter((line) => line.startsWith('artistAlbums')).sort(), [
      'artistAlbums Far New',
      'artistAlbums Radio New',
    ]);
    // Each artist left out is logged with the year found.
    const excluded = logs.filter((line) => line.includes('career rule'));
    assert.ok(excluded.some((line) => line.includes('Far New') && line.includes('2005')));
    assert.ok(excluded.some((line) => line.includes('Radio New') && line.includes('2008')));
    // A second run asks Deezer for no album list again: the first release is kept for good.
    calls.length = 0;
    db.exec("DELETE FROM mb_cache WHERE key LIKE 'bank-lane:%'");
    db.exec('DELETE FROM candidate_bank');
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.equal(calls.filter((line) => line.startsWith('artistAlbums')).length, 0);
  } finally {
    setLogSink(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a seed is exempt from the career rule', async () => {
  const songs: WorldSong[] = [
    ...Array.from({ length: 12 }, (_, n) => ({
      id: n + 1,
      artist: 'Young Seed',
      year: 2004 + n,
      tag: 'blues',
    })),
  ];
  const { dir, config, db } = seededSetup({ artists: ['Young Seed'], startedBy: 2000 });
  try {
    const { services, calls } = seededWorld(songs, {
      'Young Seed': { id: 1000, albums: [2003] },
    });
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.deepEqual(
      bankEntries(db)
        .map((entry) => entry.candidate.title)
        .sort(),
      ['song 11', 'song 12'],
    );
    assert.ok(!calls.some((line) => line.startsWith('artistAlbums')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('library seeds are the library artists in its genres, by songs owned, not by plays', () => {
  const spec = rootsList(20);
  const seeds = librarySeeds(
    spec,
    [
      { name: 'Owned Blues', genre: 'Blues', tracks: 30, earliestYear: 1966 },
      { name: 'Owned Rock', genre: 'Classic Rock', tracks: 50, earliestYear: 1971 },
      { name: 'Owned Pop', genre: 'Pop', tracks: 90, earliestYear: 1980 },
      { name: 'Few Songs', genre: 'Hard Rock', tracks: 2, earliestYear: null },
      { name: 'No Genre', genre: null, tracks: 80, earliestYear: 1975 },
    ],
    defaultVocabulary(),
  );
  // Each with the earliest year of its songs in the library, for the career rule.
  assert.deepEqual(seeds, [
    { name: 'Owned Rock', earliestYear: 1971 },
    { name: 'Owned Blues', earliestYear: 1966 },
    { name: 'Few Songs', earliestYear: null },
  ]);
});

test('a library artist is a seed only when its career passes the rule', async () => {
  const logs: string[] = [];
  setLogSink((line) => logs.push(line));
  const { dir, config, db } = seededSetup({ artists: ['Seed'], library: true, startedBy: 2000 });
  try {
    const songs: WorldSong[] = [
      ...SEED_SONGS,
      ...Array.from({ length: 12 }, (_, n) => ({
        id: 101 + n,
        artist: 'Modern Band',
        year: 2009 + n,
        tag: 'blues',
      })),
      { id: 121, artist: 'Modern Friend', year: 2014, tag: 'blues' },
      ...Array.from({ length: 12 }, (_, n) => ({
        id: 131 + n,
        artist: 'Old Lib',
        year: 1966 + n,
        tag: 'blues',
      })),
      { id: 151, artist: 'Old Friend', year: 1974, tag: 'blues' },
    ];
    const { services, calls } = seededWorld(songs, {
      ...SEED_ARTISTS,
      'Modern Band': {
        id: 9100,
        related: ['Modern Friend'],
        radio: [121],
        albums: [2008],
        begins: 2007,
      },
      'Modern Friend': { id: 9200, related: [], albums: [2012] },
      'Old Lib': { id: 9300, related: [], radio: [151], albums: [1965] },
      'Old Friend': { id: 9400 },
    });
    // What the last refresh found in the library: Modern Band only with songs from 2009 on
    // (the library's own years cannot settle it), Old Lib with one from 1966.
    db.prepare('INSERT INTO mb_cache (key, value, checked_at) VALUES (?, ?, ?)').run(
      'seeded-library:pl-roots',
      JSON.stringify([
        { name: 'Modern Band', earliestYear: 2009 },
        { name: 'Old Lib', earliestYear: 1966 },
      ]),
      Date.now(),
    );
    await replenish({ db, config, services }, { budget: 10_000 });
    const artists = new Set(bankEntries(db).map((entry) => entry.candidate.artist));
    // Not used as a seed: only its career is looked up (the artist search and its albums);
    // no lane asks after it, and none of its songs or its circle's are banked.
    assert.deepEqual(
      calls.filter((line) => line.endsWith(' Modern Band')),
      [
        'searchArtist Modern Band',
        'artistAlbums Modern Band',
        'mbSearch Modern Band',
        'mbArtist Modern Band',
      ],
    );
    assert.ok(!artists.has('Modern Band'));
    assert.ok(!artists.has('Modern Friend'));
    assert.ok(logs.some((line) => line.includes('Modern Band') && line.includes('2008')));
    // An old library artist is a seed, settled by the library's year with no lookup.
    assert.ok(artists.has('Old Friend'));
    assert.ok(artists.has('Old Lib'), 'its deep cuts');
    assert.ok(!calls.includes('artistAlbums Old Lib'));
    // The album lookup is kept for good: a second run asks nothing again.
    calls.length = 0;
    db.exec("DELETE FROM mb_cache WHERE key LIKE 'bank-lane:%'");
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.deepEqual(
      calls.filter((line) => line.endsWith(' Modern Band')),
      [],
    );
  } finally {
    setLogSink(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a seeded playlist needs the bank and cannot be shared', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-seeded-config-'));
  try {
    const load = (entry: unknown, env: Record<string, string> = {}) => {
      writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ playlists: [entry] }));
      return loadConfig({ SD_DATA_DIR: dir, SD_LOG_LEVEL: 'error', ...env });
    };
    assert.throws(() => load(ROOTS, { SD_BANK: 'off' }), /needs the bank \(SD_BANK\)/);
    assert.throws(() => load({ ...ROOTS, shared: true }), /cannot be "shared"/);
    assert.equal(load(ROOTS).genrePlaylists.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-config describes a seeded playlist', () => {
  const [spec] = parsePlaylists([ROOTS], defaults, defaultVocabulary());
  assert.match(
    describePlaylists(spec ? [spec] : []),
    /Roots \(Classic Rock \+ .*; seeded: 3 artists and library artists, careers started by 2000, style cap 50%\)/,
  );
});

test('a seeded playlist never offers a library song or one already offered', async () => {
  // At the build: the refresh's check refuses an owned song (`accept`).
  const bank = [song('Owned', 'blues', 1975), song('Free', 'blues', 1976)];
  const aims = { Owned: 'pl-roots', Free: 'pl-roots' };
  const { list } = await buildSeeded([rootsList(2, null)], bank, aims, {
    accept: (track) => track.artist !== 'Owned',
  });
  assert.deepEqual(list('pl-roots'), ['Free']);
  // In the bank: a song offered before (in any playlist) is not banked for it.
  const { dir, config, db } = seededSetup({ artists: ['Seed'] });
  try {
    db.prepare(
      "INSERT INTO offered (match_key, track_id, cycle_id, offered_at) VALUES (?, 'tr-x', 1, 0)",
    ).run(matchKey('Far Old', 'song 31'));
    const { services } = seededWorld(SEED_SONGS, SEED_ARTISTS);
    await replenish({ db, config, services }, { budget: 10_000 });
    const keys = bankEntries(db).map((entry) => entry.key);
    assert.ok(keys.length > 0);
    assert.ok(!keys.includes(matchKey('Far Old', 'song 31')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Last.fm lane of a seeded playlist follows its seeds, known artists included', async () => {
  const { dir, config: base, db } = seededSetup({ artists: ['Seed', 'Other Seed'] });
  try {
    const config = {
      ...base,
      lastfm: { apiKey: 'test', skipKnown: true, maxPlaycount: 500_000 },
    };
    const songs: WorldSong[] = [
      ...SEED_SONGS,
      { id: 81, artist: 'Known', year: 1972, tag: 'blues' },
      { id: 82, artist: 'Hitmaker', year: 1972, tag: 'blues' },
      { id: 83, artist: 'Other Seed', year: 1969, tag: 'blues' },
    ];
    // The listener knows this artist; for a seeded playlist that does not matter.
    addLocalPlay(db, 'Known', 'another song');
    const { services } = seededWorld(songs, {
      ...SEED_ARTISTS,
      Known: { id: 8100 },
      Hitmaker: { id: 8200 },
      'Other Seed': { id: 8300 },
    });
    const asked: string[] = [];
    const top = (id: number, playcount: number) => ({
      name: `song ${id}`,
      artist: (songs.find((entry) => entry.id === id) as WorldSong).artist,
      playcount,
      listeners: null,
      durationMs: null,
    });
    (services as { lastfm: unknown }).lastfm = {
      requestCount: 0,
      similarArtists: async (artist: string) => {
        asked.push(`similar ${artist}`);
        return artist === 'Seed'
          ? [{ name: 'Known' }, { name: 'Hitmaker' }, { name: 'Other Seed' }]
          : [];
      },
      artistTopTracks: async (artist: string) => {
        asked.push(`top ${artist}`);
        return artist === 'Known'
          ? [top(81, 20_000)]
          : artist === 'Hitmaker'
            ? [top(82, 9_000_000)]
            : [top(83, 1000)];
      },
      similarTracks: async () => {
        asked.push('similarTracks');
        return [];
      },
      tagTopArtists: async () => {
        asked.push('tagTopArtists');
        return [];
      },
      artistTopTags: async () => [{ name: 'blues', count: 100 }],
    };
    const stats = await replenish({ db, config, services }, { budget: 10_000 });
    const artists = bankEntries(db).map((entry) => entry.candidate.artist);
    assert.ok(artists.includes('Known'), 'SD_LASTFM_SKIP_KNOWN does not steer it');
    assert.ok(!artists.includes('Hitmaker'), 'over SD_LASTFM_MAX_PLAYCOUNT');
    // Another seed is not followed as a similar artist: its songs come only as deep cuts.
    assert.ok(!asked.includes('top Other Seed'));
    assert.deepEqual(
      asked.filter((line) => line.startsWith('similar')),
      ['similar Seed', 'similar Other Seed'],
    );
    assert.equal(stats.lastfmFunnel?.seeded?.popular, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A refresh ------------------------------------------------------------------------------

test('a refresh serves the seeded songs, registers them, and keeps them out of Earlier picks', async () => {
  const world = await startFakeWorld({ heard: [], owned: [] });
  const dataDir = mkdtempSync(path.join(tmpdir(), 'sd-seeded-refresh-'));
  try {
    writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        playlists: [
          {
            name: 'Roots',
            id: 'pl-roots',
            genres: ['Blues'],
            size: 3,
            minTracks: 1,
            seeded: { artists: [artistName(39)] },
          },
        ],
      }),
    );
    const app = createApp(
      loadConfig(
        worldEnv(world, dataDir, {
          SD_BANK_BEFORE_REFRESH: 'off',
          SD_EARLIER_PICKS: '20',
        }),
      ),
      { background: false, walkOptions: { pauseMs: 0, failurePauseMs: 0 } },
    );
    try {
      const banked = (a: number): Candidate => ({
        artist: artistName(a),
        title: trackTitle(a, 1),
        album: null,
        recordingMbid: worldRecording(a, 1),
        isrcs: [],
        urlRels: [],
        tags: { recording: [{ tag: 'blues', count: 5, genre_mbid: 'g' }] },
        year: 1975,
        firstReleaseYear: 1975,
        lengthMs: 200_000,
        source: 'bank-test',
      });
      bankAdd(app.db, [1, 2, 3].map(banked), 'bank-deep-cuts', 'pl-roots');
      bankAdd(app.db, [banked(4)], 'bank-era-playlists', 'pl-discover-blues');
      await app.refresh.start('first');
      const served = (app.catalog.playlist('pl-roots')?.trackIds ?? []).sort();
      assert.deepEqual(served, [1, 2, 3].map((a) => `tr-${trackId(a, 1)}`).sort());
      assert.deepEqual(
        seededSongKeys(app.db),
        new Set([1, 2, 3].map((a) => matchKey(artistName(a), trackTitle(a, 1)))),
      );
      // Next week the bank has nothing new for it; last week's songs are not handed to
      // Earlier picks, a list of the listener's taste (without that rule they would be).
      await app.refresh.start('second');
      assert.equal(app.catalog.playlist('pl-roots'), undefined);
      const earlier = app.catalog.playlist('pl-earlier-picks')?.trackIds ?? [];
      assert.ok(!served.some((id) => earlier.includes(id)), earlier.join(', '));
    } finally {
      await app.close();
      app.db.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    await world.close();
  }
});

// The career rule's MusicBrainz check ------------------------------------------------------

/** A seed whose radio holds one later recording by `artist`, dated `year`. */
function careerWorld(
  artist: string,
  year: number,
  entry: { albums: number[]; begins?: number | 'fail' },
) {
  const songs: WorldSong[] = [
    ...Array.from({ length: 12 }, (_, n) => ({
      id: n + 1,
      artist: 'Seed',
      year: 1960 + n,
      tag: 'classic rock',
    })),
    { id: 201, artist, year, tag: 'blues' },
  ];
  return seededWorld(songs, {
    Seed: { id: 1000, radio: [201] },
    [artist]: { id: 2000, ...entry },
  });
}

test('an old artist Deezer lists only by later albums is kept when MusicBrainz dates it early', async () => {
  const { dir, config, db } = seededSetup({ artists: ['Seed'], startedBy: 2000 });
  try {
    // Deezer's earliest album is a 2004 reissue; MusicBrainz has the artist begin in 1951.
    const { services, calls } = careerWorld('Old Star', 2004, { albums: [2004], begins: 1951 });
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.ok(bankEntries(db).some((entry) => entry.candidate.artist === 'Old Star'));
    assert.equal(careerExcludedCount(db, 'pl-roots'), 0);
    // Matched by the MBID its recording carries: no name search.
    assert.ok(calls.includes('mbArtist Old Star'));
    assert.ok(!calls.includes('mbSearch Old Star'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an artist both Deezer and MusicBrainz start after the year is left out', async () => {
  const logs: string[] = [];
  setLogSink((line) => logs.push(line));
  const { dir, config, db } = seededSetup({ artists: ['Seed'], startedBy: 2000 });
  try {
    const { services } = careerWorld('New Act', 2012, { albums: [2011], begins: 2010 });
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.ok(!bankEntries(db).some((entry) => entry.candidate.artist === 'New Act'));
    assert.equal(careerExcludedCount(db, 'pl-roots'), 1);
    assert.ok(
      logs.some(
        (line) => line.includes('New Act') && line.includes('2011') && line.includes('2010'),
      ),
    );
  } finally {
    setLogSink(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('when MusicBrainz cannot be read the artist is kept and asked about again', async () => {
  const { dir, config, db } = seededSetup({ artists: ['Seed'], startedBy: 2000 });
  try {
    const { services, calls } = careerWorld('Unsure', 2004, { albums: [2004], begins: 'fail' });
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.ok(bankEntries(db).some((entry) => entry.candidate.artist === 'Unsure'));
    assert.equal(careerExcludedCount(db, 'pl-roots'), 0);
    const remembered = db
      .prepare("SELECT key FROM mb_cache WHERE key LIKE 'musicbrainz-career-start:%'")
      .all();
    assert.deepEqual(remembered, [], 'nothing remembered from a failed lookup');
    calls.length = 0;
    db.exec("DELETE FROM mb_cache WHERE key LIKE 'bank-lane:%'");
    db.exec('DELETE FROM candidate_bank');
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.ok(calls.includes('mbArtist Unsure'), 'asked again');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an exclusion stored under the Deezer-only rule is judged again', async () => {
  const { dir, config, db } = seededSetup({ artists: ['Seed'], startedBy: 2000 });
  try {
    // What the Deezer-only rule left in mb_cache for an old artist it got wrong.
    const put = db.prepare('INSERT INTO mb_cache (key, value, checked_at) VALUES (?, ?, 0)');
    put.run(
      'career-excluded:pl-roots:old star',
      JSON.stringify({ artist: 'Old Star', year: 2004 }),
    );
    put.run('deezer-first-release:2000', '2004');
    put.run('deezer-first-release-by-name:old star', '2004');
    assert.equal(careerExcludedCount(db, 'pl-roots'), 0, 'the old record is not counted');
    const { services, calls } = careerWorld('Old Star', 2004, { albums: [2004], begins: 1951 });
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.ok(calls.includes('mbArtist Old Star'), 'MusicBrainz is asked');
    assert.ok(bankEntries(db).some((entry) => entry.candidate.artist === 'Old Star'));
    const old = db
      .prepare("SELECT key FROM mb_cache WHERE key = 'career-excluded:pl-roots:old star'")
      .all();
    assert.deepEqual(old, [], 'the old record is cleared');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a name search settles an artist only when one result has its name and scores best', async () => {
  const db = openDb(':memory:');
  const looked: string[] = [];
  const mb = (results: Array<{ mbid: string; name: string; score: number }>) => ({
    searchArtists: async () => results,
    artistCareer: async (mbid: string) => {
      looked.push(mbid);
      return { begin: mbid === 'old' ? 1955 : 2012, earliestGroup: null, groupsComplete: true };
    },
  });
  // Namesakes: neither the old act nor the young one decides.
  const both = mb([
    { mbid: 'young', name: 'The Echoes', score: 100 },
    { mbid: 'old', name: 'Echoes', score: 98 },
  ]);
  assert.equal(await musicBrainzStart(db, both, { name: 'The Echoes', mbid: null }, 0), null);
  assert.deepEqual(looked, []);
  // A best match under another name does not count either.
  const other = mb([{ mbid: 'old', name: 'Echo Valley', score: 100 }]);
  assert.equal(await musicBrainzStart(db, other, { name: 'Echo', mbid: null }, 0), null);
  // One exact match, best scored: its begin year.
  const one = mb([
    { mbid: 'old', name: 'Night Riders', score: 100 },
    { mbid: 'x', name: 'Night Riders Tribute', score: 80 },
  ]);
  assert.equal(await musicBrainzStart(db, one, { name: 'Night Riders', mbid: null }, 0), 1955);
  db.close();
});
