/**
 * The replenisher, with fake Deezer, MusicBrainz, ListenBrainz and preview store: it works the
 * emptiest bucket first, banks only what the genre rules can place, stops at its budget, picks
 * up where it stopped, and verifies every AI proposal.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import type { ReviewClient } from '../src/ai-review.ts';
import { bankStock, decades, replenish, runReplenish } from '../src/bank/replenish.ts';
import { bankAdd, bankEntries } from '../src/bank/store.ts';
import { addLocalPlay } from '../src/sources/listen-index.ts';
import type { Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { openDb, tryLock } from '../src/db.ts';
import type { Candidate } from '../src/discovery/candidates.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { setLogSink } from '../src/log.ts';
import type { DeezerTrack } from '../src/preview/deezer.ts';
import { RefreshBusyError, type Services } from '../src/refresh.ts';

setLogSink(() => undefined);

/** A Deezer track by `artist` whose ISRC MusicBrainz knows, first released `year`. */
interface Song {
  id: number;
  artist: string;
  year: number;
  tag: string;
  title?: string;
}

function world(
  songs: Song[],
  playlists: Record<string, number[]>,
  artists: string[] = [],
  related: Record<number, number[]> = {},
  /** A song's year on its artist's earliest recording, when its ISRC's recording is a reissue. */
  earlier: Record<number, number> = {},
) {
  const calls: string[] = [];
  const count = { deezer: 0, mb: 0, lb: 0, itunes: 0, previews: 0 };
  /** Deezer requests per endpoint. */
  const byCall: Record<string, number> = {};
  const call = (name: string) => {
    count.deezer += 1;
    byCall[name] = (byCall[name] ?? 0) + 1;
  };
  const dz = (song: Song): DeezerTrack => ({
    id: song.id,
    title: song.title ?? `song ${song.id}`,
    artist: { id: song.id * 10, name: song.artist },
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
        call('searchPlaylists');
        calls.push(`playlists ${query}`);
        return playlists[query] ? [{ id: query.length, title: query, nb_tracks: 40 }] : [];
      },
      playlistTracks: async (id: number) => {
        call('playlistTracks');
        const query = Object.keys(playlists).find((key) => key.length === id) ?? '';
        // Deezer's playlist items carry the ISRC (artist top tracks do not).
        return (playlists[query] ?? []).map((song) => ({
          ...dz(byId.get(song) as Song),
          isrc: `ISRC${song}`,
        }));
      },
      track: async (id: string) => {
        call('track');
        return { ...dz(byId.get(Number(id)) as Song), isrc: `ISRC${id}` };
      },
      search: async (artist: string, title: string) => {
        call('search');
        const song = songs.find(
          (entry) => entry.artist === artist && (entry.title ?? `song ${entry.id}`) === title,
        );
        // Deezer's search results carry the ISRC.
        return song ? [{ ...dz(song), isrc: `ISRC${song.id}` }] : [];
      },
      searchArtist: async (name: string) => {
        call('searchArtist');
        const song = songs.find((entry) => entry.artist === name);
        return song && artists.includes(name) ? [{ id: song.id * 10, name }] : [];
      },
      artistTop: async (id: number) => {
        call('artistTop');
        const artist = byId.get(id / 10)?.artist;
        return songs.filter((song) => song.artist === artist).map(dz);
      },
      artistRadio: async () => [],
      relatedArtists: async (id: number) => {
        call('relatedArtists');
        return (related[id / 10] ?? []).map((song) => ({
          id: song * 10,
          name: (byId.get(song) as Song).artist,
          nb_fan: 1,
        }));
      },
    },
    mb: {
      get requestCount() {
        return count.mb;
      },
      recordingsByIsrc: async (isrcs: string[]) => {
        // As the real client: one search per 40 ISRCs, none for an empty list.
        count.mb += Math.ceil(isrcs.length / 40);
        return new Map(
          isrcs.map((isrc) => {
            const song = byId.get(Number(isrc.slice(4))) as Song;
            return [
              isrc,
              [
                {
                  mbid: `mbid-${song.id}`,
                  firstReleaseDate: `${song.year}`,
                  credit: song.artist,
                  artistMbids: [`artist-${song.id}`],
                },
              ],
            ];
          }),
        );
      },
      artistRecordings: async (artist: string, title: string) => {
        count.mb += 1;
        calls.push(`recordings ${artist} ${title}`);
        const song = byId.get(Number(artist.slice(7))) as Song;
        return [song.year, earlier[song.id]]
          .filter((year) => year !== undefined)
          .map((year) => ({
            mbid: `rec-${song.id}-${year}`,
            title,
            disambiguation: '',
            firstReleaseDate: `${year}`,
            lengthMs: null,
          }));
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
            const song = byId.get(Number(mbid.slice(5))) as Song;
            return [
              mbid,
              {
                artist: { name: song.artist },
                recording: {
                  name: song.title ?? `song ${song.id}`,
                  first_release_date: `${song.year}-01-01`,
                  length: 200_000,
                },
                tag: { recording: [{ tag: song.tag, count: 5, genre_mbid: 'g' }] },
              },
            ];
          }),
        );
      },
      topArtists: async () => [],
      artistMetadata: async () => [],
      topRecordings: async () => [],
    },
    itunes: { requestCount: 0 },
    resolver: {
      prefetch: async () => undefined,
      resolve: async (candidate: Candidate): Promise<Track> => {
        count.previews += 1;
        return {
          id: `tr-${candidate.recordingMbid}`,
          provider: 'deezer',
          providerTrackId: '1',
          title: candidate.title,
          artist: candidate.artist,
          album: 'Album',
          albumId: 'al',
          artistId: 'ar',
          year: candidate.year,
          genre: null,
          trackNumber: 1,
          discNumber: 1,
          isrc: null,
          recordingMbid: candidate.recordingMbid,
          appleUrl: null,
          previewUrl: 'https://cdn.example.invalid/p.mp3',
          artworkUrl: null,
          storefront: null,
          matchKey: matchKey(candidate.artist, candidate.title),
          source: candidate.source,
          createdAt: 0,
        };
      },
    },
  } as unknown as Services;
  return { services, calls, count, byCall };
}

function setup(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-replenish-'));
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      playlists: [
        { genre: 'Pop', size: 2, years: { from: 2000 }, eras: [{ from: 2020, share: 0.5 }] },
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

const NEW = [1, 2, 3, 4].map((id) => ({ id, artist: `New ${id}`, year: 2021 + id, tag: 'pop' }));
const ROCK = { id: 9, artist: 'Rocker', year: 2022, tag: 'hard rock' };

test('decades covers a range by its decades, open ends bounded by 1950 and now', () => {
  assert.deepEqual(decades(1968, 1984), ['60s', '70s', '80s']);
  assert.deepEqual(decades(2020, null, new Date('2026-06-01')), ['2020s']);
  assert.equal(decades(null, 1969)[0], '50s');
});

test('the emptiest bucket is worked first; only what the rules can place is banked', async () => {
  const { dir, config, db } = setup();
  try {
    const { services, calls } = world([...NEW, ROCK], { '2020s pop': [1, 2, 3, 4, 9] });
    const before = bankStock(db, config);
    assert.deepEqual(
      before.map((row) => [row.era, row.artists, row.target]),
      [
        ['2020+', 0, 3],
        ['rest', 0, 3],
      ],
    );
    const stats = await replenish({ db, config, services }, { budget: 10_000 });
    // The 2020s are asked first; the rock song is not Pop and is not banked. The bucket wants
    // three artists, so the fourth song is banked without a preview lookup.
    assert.equal(calls[0], 'playlists 2020s pop');
    assert.deepEqual(
      bankEntries(db).map((entry) => [entry.candidate.artist, entry.aim, entry.preview]),
      NEW.map((song, index) => [song.artist, 'pl-discover-pop', index < 3 ? 'ok' : null]),
    );
    const after = bankStock(db, config);
    assert.equal(after.find((row) => row.era === '2020+')?.artists, 4);
    // Nothing in the 2000s was found: that bucket is left short when the lanes run out.
    assert.equal(stats.stoppedBy, 'lanes spent');
    assert.equal(stats.lanes['era-playlists']?.banked, 4);
    // A second run does not repeat a lane step that ran.
    calls.length = 0;
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.ok(!calls.includes('playlists 2020s pop'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the run stops at its request budget', async () => {
  const { dir, config, db } = setup();
  try {
    const { services, count } = world(NEW, { '2020s pop': [1, 2, 3, 4] });
    const stats = await replenish({ db, config, services }, { budget: 2 });
    assert.equal(stats.stoppedBy, 'budget');
    // A lane step that started finishes, so the budget can be passed by one step: here one
    // playlist search and read (its items carry their ISRCs, so no track record is read), one
    // MusicBrainz ISRC search, one ListenBrainz call, and one MusicBrainz search per song for
    // its first release (four).
    assert.equal(stats.lanes['era-playlists']?.steps, 1);
    assert.equal(count.deezer + count.mb + count.lb, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a replenish does not run beside a refresh', async () => {
  const { dir, config, db } = setup();
  try {
    assert.ok(tryLock(db, 'refresh', 'other-process', 60_000));
    const { services } = world(NEW, {});
    await assert.rejects(runReplenish({ db, config, services }), RefreshBusyError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI proposals are banked only when the catalogues confirm them, and the hit rate is reported', async () => {
  const { dir, config, db } = setup({ SD_AI_PROPOSE: 'on', SD_AI_WEB_SEARCH: 'off' });
  try {
    // No playlist lane finds anything; the proposer names one real and one invented artist.
    const { services } = world(NEW, {}, ['New 1']);
    const requests: Anthropic.MessageStreamParams[] = [];
    const client: ReviewClient = {
      messages: {
        stream: (params) => {
          requests.push(params);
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
                    name: 'submit_artists',
                    input: {
                      artists: [
                        { name: 'New 1', reason: 'fits' },
                        { name: 'Invented Band', reason: 'fits' },
                      ],
                    },
                  },
                ],
              }) as unknown as Anthropic.Message,
          };
        },
      },
    };
    const stats = await replenish(
      { db, config, services, reviewClient: client },
      { budget: 10_000 },
    );
    assert.ok(requests.length >= 1);
    const tool = (requests[0]?.tools as Array<{ name: string; strict?: boolean }>).find(
      (entry) => entry.name === 'submit_artists',
    );
    assert.equal(tool?.strict, true);
    assert.match(String(requests[0]?.messages[0]?.content), /Playlist: "Discover: Pop"/);
    assert.deepEqual(
      bankEntries(db).map((entry) => entry.candidate.artist),
      ['New 1'],
    );
    assert.equal(stats.proposed?.verified, 1);
    assert.ok((stats.proposed?.artists ?? 0) >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A bucket whose lane never runs dry but never adds to its own stock: the Pop 2000-2019 era's
 * one-step-out seeds on the artists banked for Pop in those years, and every artist it finds
 * is a 2012 hard rock act (banked for the Hard Rock playlist, aimed at Pop), so each step
 * leaves a fresh seed and the era stays empty.
 */
function stuckWorld(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-replenish-'));
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      playlists: [
        {
          genre: 'Pop',
          size: 2,
          years: { from: 2000 },
          eras: [
            { from: 2000, to: 2019, share: 0.5 },
            { from: 2020, share: 0.5 },
          ],
        },
        { genre: 'Hard Rock', size: 2, years: { from: 2010 } },
        { genre: 'Folk', size: 2 },
      ],
    }),
  );
  const config = loadConfig({
    SD_DATA_DIR: dir,
    SD_LISTENBRAINZ_USER: 'tester',
    SD_LOG_LEVEL: 'error',
    ...extraEnv,
  });
  const chain = Array.from({ length: 400 }, (_, index) => ({
    id: 100 + index,
    artist: `Chain ${index}`,
    year: 2012,
    tag: 'hard rock',
  }));
  const folk = [1, 2, 3].map((id) => ({ id, artist: `Folk ${id}`, year: 2022, tag: 'folk' }));
  const related = Object.fromEntries(chain.map((song) => [song.id, [song.id + 1]]));
  const { services } = world(
    [...chain, ...folk],
    { '2000s pop': [100], '2020s folk': [1, 2, 3] },
    chain.map((song) => song.artist),
    related,
  );
  return { dir, config, db: openDb(':memory:'), services };
}

test('a bucket that never fills does not keep the others from their turn', async () => {
  const { dir, config, db, services } = stuckWorld();
  try {
    await replenish({ db, config, services }, { budget: 400 });
    const folk = bankStock(db, config).find((row) => row.playlist === 'Discover: Folk');
    assert.ok((folk?.artists ?? 0) > 0, 'the Folk playlist was never worked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lane that runs without filling its bucket gives way to the next, up to the proposer', async () => {
  const { dir, config, db, services } = stuckWorld({
    SD_AI_PROPOSE: 'on',
    SD_AI_WEB_SEARCH: 'off',
  });
  try {
    const asked: string[] = [];
    const client: ReviewClient = {
      messages: {
        stream: (params) => {
          asked.push(String(params.messages[0]?.content));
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
                    name: 'submit_artists',
                    input: { artists: [] },
                  },
                ],
              }) as unknown as Anthropic.Message,
          };
        },
      },
    };
    const stats = await replenish({ db, config, services, reviewClient: client }, { budget: 400 });
    assert.ok(
      asked.some((text) => text.includes('first released 2000-2019')),
      `the proposer was never asked; lanes run: ${Object.keys(stats.lanes).join(', ')}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one-step-out looks up only songs that pass the cheap checks', async () => {
  // A 2020s Pop playlist seeds artist 1 (Seed); Deezer relates Seed to four artists, each of
  // them to two far artists (eight in all), each far artist with three top tracks: a new Pop
  // song, a live version and a song he blocked. Two far artists are banked already.
  const { dir, db } = setup();
  try {
    writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ playlists: [{ genre: 'Pop', size: 10, years: { from: 2020 } }] }),
    );
    const config = loadConfig({
      SD_DATA_DIR: dir,
      SD_LISTENBRAINZ_USER: 'tester',
      SD_LOG_LEVEL: 'error',
    });
    const seed: Song = { id: 1, artist: 'Seed', year: 2022, tag: 'pop' };
    const near = [2, 3, 4, 5].map((id) => ({ id, artist: `Near ${id}`, year: 2022, tag: 'pop' }));
    const far: Song[] = [];
    for (let index = 0; index < 8; index += 1) {
      const id = 10 + index * 3;
      const artist = `Far ${index}`;
      far.push(
        { id, artist, year: 2022, tag: 'pop', title: `new ${index}` },
        { id: id + 1, artist, year: 2022, tag: 'pop', title: `old ${index} (Live)` },
        { id: id + 2, artist, year: 2022, tag: 'pop', title: `blocked ${index}` },
      );
      db.prepare(
        "INSERT INTO blocklist (match_key, track_id, reason, created_at) VALUES (?, NULL, 'test', 0)",
      ).run(matchKey(artist, `blocked ${index}`));
    }
    const related: Record<number, number[]> = {
      1: [2, 3, 4, 5],
      2: [10, 13],
      3: [16, 19],
      4: [22, 25],
      5: [28, 31],
    };
    const artists = [seed, ...near].map((song) => song.artist);
    const { services, byCall } = world(
      [seed, ...near, ...far],
      { '2020s pop': [1] },
      artists,
      related,
    );
    // Far 6 and Far 7 are banked already: their songs add no artist to the stock.
    bankAdd(
      db,
      [6, 7].map((index) => ({
        artist: `Far ${index}`,
        title: 'older hit',
        album: null,
        recordingMbid: null,
        isrcs: [],
        urlRels: [],
        tags: { recording: [{ tag: 'pop', count: 5, genre_mbid: 'g' }] },
        year: 2021,
        firstReleaseYear: 2021,
        source: 'test',
      })),
      'bank-test',
      null,
    );
    const stats = await replenish({ db, config, services }, { budget: 10_000 });
    const lane = stats.lanes['one-step-out'];
    // Six new songs by six new artists; nothing else was worth a track record.
    assert.equal(lane?.banked, 6);
    assert.equal(byCall.track ?? 0, 6);
    assert.equal(byCall.artistTop, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('songs for a bucket already at its target are banked without a preview lookup', async () => {
  const { dir, db } = setup();
  try {
    writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ playlists: [{ genre: 'Hard Rock', size: 2, years: { from: 2010 } }] }),
    );
    const config = loadConfig({
      SD_DATA_DIR: dir,
      SD_LISTENBRAINZ_USER: 'tester',
      SD_LOG_LEVEL: 'error',
    });
    // One playlist read finds twelve hard rock artists; the bucket wants six.
    const songs = Array.from({ length: 12 }, (_, index) => ({
      id: index + 1,
      artist: `Rock ${index + 1}`,
      year: 2015,
      tag: 'hard rock',
    }));
    const { services, count } = world(songs, {
      '2010s hard rock': songs.map((song) => song.id),
    });
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.equal(bankEntries(db).length, 12);
    assert.equal(count.previews, 6);
    assert.equal(bankEntries(db).filter((entry) => entry.preview === null).length, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the lastfm lane runs first, keeps unknown and lesser-known songs, and skips ListenBrainz', async () => {
  const { dir, config: base, db } = setup();
  try {
    const config = {
      ...base,
      lastfm: { apiKey: 'test', skipKnown: true, maxPlaycount: 5_000_000 },
    };
    const seed: Song = { id: 50, artist: 'Loved', year: 2022, tag: 'pop', title: 'favourite' };
    const songs: Song[] = [
      seed,
      { id: 51, artist: 'Loved', year: 2023, tag: 'pop', title: 'another' },
      { id: 52, artist: 'Hitmaker', year: 2022, tag: 'pop', title: 'smash' },
      { id: 53, artist: 'Small A', year: 2022, tag: 'pop', title: 'quiet one' },
      { id: 54, artist: 'Small B', year: 2022, tag: 'pop', title: 'quiet two (Live)' },
      { id: 55, artist: 'Small C', year: 2021, tag: 'pop', title: 'quiet three' },
    ];
    addLocalPlay(db, 'Loved', 'favourite');
    const { services, count } = world(songs, {});
    const lastfmCalls: string[] = [];
    const lb = services.lb as unknown as Record<string, unknown>;
    lb.topRecordings = async () => [
      {
        artist_name: 'Loved',
        track_name: 'favourite',
        recording_mbid: 'mbid-50',
        release_name: null,
        release_mbid: null,
        caa_id: null,
        caa_release_mbid: null,
        listen_count: 40,
      },
    ];
    const track = (song: Song, playcount: number | null) => ({
      name: song.title as string,
      artist: song.artist,
      playcount,
      listeners: null,
      durationMs: null,
    });
    (services as { lastfm: unknown }).lastfm = {
      requestCount: 0,
      similarTracks: async (artist: string, title: string) => {
        lastfmCalls.push(`similar ${artist} - ${title}`);
        return [
          track(songs[1] as Song, 1000),
          track(songs[2] as Song, 9_000_000),
          track(songs[3] as Song, 120_000),
          track(songs[4] as Song, 50_000),
          track(songs[5] as Song, null),
        ];
      },
      similarArtists: async () => [],
      tagTopArtists: async () => [],
      artistTopTracks: async () => [],
      artistTopTags: async () => [{ name: 'pop', count: 100 }],
    };
    const lbBefore = () => count.lb;
    const stats = await replenish({ db, config, services }, { budget: 10_000 });
    assert.equal(Object.keys(stats.lanes)[0], 'lastfm');
    assert.equal(lastfmCalls[0], 'similar Loved - favourite');
    assert.deepEqual(
      bankEntries(db)
        .map((entry) => entry.candidate.artist)
        .sort(),
      ['Small A', 'Small C'],
    );
    assert.equal(stats.lanes.lastfm?.banked, 2);
    // ListenBrainz was asked once, for the listener's own top songs, never for the finds.
    assert.equal(lbBefore(), 1);
    // The funnel says where each returned song stopped.
    assert.deepEqual(stats.lastfmFunnel?.track, {
      steps: 1,
      returned: 5,
      known: 1,
      popular: 1,
      have: 1,
      limit: 0,
      notOnDeezer: 0,
      noRecording: 0,
      outside: 0,
      forBucket: 2,
      otherBucket: 0,
    });
    // The report names each Deezer endpoint the run used: one search per song kept.
    assert.equal(stats.calls.deezer.search, 2);
    assert.equal(typeof stats.waitMs.musicbrainz, 'number');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the rest bucket aims at the playlist's years no era owns", async () => {
  // Pop from 2000 with an era from 2020: its rest is 2000-2019, and nothing fills it.
  const { dir, config, db } = setup({ SD_AI_PROPOSE: 'on', SD_AI_WEB_SEARCH: 'off' });
  try {
    const { services } = world(NEW, {});
    const asked: string[] = [];
    const client: ReviewClient = {
      messages: {
        stream: (params) => {
          asked.push(String(params.messages[0]?.content));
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
                    name: 'submit_artists',
                    input: { artists: [] },
                  },
                ],
              }) as unknown as Anthropic.Message,
          };
        },
      },
    };
    await replenish({ db, config, services, reviewClient: client }, { budget: 10_000 });
    assert.ok(
      asked.some((text) => text.includes('first released 2000-2019')),
      asked.map((text) => text.split('\n')[1]).join('; '),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rest with no years of its own has no target, so the replenisher leaves it', async () => {
  const { dir, db } = setup();
  try {
    writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        playlists: [
          {
            genre: 'Pop',
            size: 4,
            eras: [
              { from: 2020, share: 0.5 },
              { to: 2019, max: 0.5 },
            ],
          },
        ],
      }),
    );
    const config = loadConfig({
      SD_DATA_DIR: dir,
      SD_LISTENBRAINZ_USER: 'tester',
      SD_LOG_LEVEL: 'error',
    });
    assert.deepEqual(
      bankStock(db, config).map((row) => [row.era, row.places, row.target]),
      [
        ['2020+', 2, 6],
        ['-2019', 0, 0],
        ['rest', 2, 0],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a song whose ISRC names a reissue's recording is banked by its first release", async () => {
  const { dir, config, db } = setup();
  try {
    // Found in a 2020s playlist: its ISRC's recording was first out in 2022 (a remaster), the
    // artist's earliest recording of the song in 2005. A song banked earlier, at its reissue's
    // 2023, is caught up by the same dating.
    const songs = [
      { id: 1, artist: 'Reissued', year: 2022, tag: 'pop' },
      { id: 2, artist: 'Banked', year: 2023, tag: 'pop' },
    ];
    const { services, calls } = world(songs, { '2020s pop': [1] }, [], {}, { 1: 2005, 2: 2001 });
    bankAdd(
      db,
      [
        {
          artist: 'Banked',
          title: 'song 2',
          album: null,
          recordingMbid: 'mbid-2',
          isrcs: ['ISRC2'],
          urlRels: [],
          tags: { recording: [{ tag: 'pop', count: 5, genre_mbid: 'g' }] },
          year: 2023,
          firstReleaseYear: 2023,
          source: 'bank-era-playlists',
        },
      ],
      'era-playlists',
      'pl-discover-pop',
    );
    const stats = await replenish({ db, config, services }, { budget: 10_000 });
    assert.deepEqual(
      bankEntries(db).map((entry) => [entry.candidate.artist, entry.candidate.firstReleaseYear]),
      [
        ['Banked', 2001],
        ['Reissued', 2005],
      ],
    );
    // Both count in the rest (2000 to 2019), none in 2020+.
    assert.deepEqual(
      bankStock(db, config).map((row) => [row.era, row.artists]),
      [
        ['2020+', 0],
        ['rest', 2],
      ],
    );
    assert.deepEqual(stats.firstRelease, { dated: 2, moved: 2 });
    // A dated song is not asked about again.
    calls.length = 0;
    await replenish({ db, config, services }, { budget: 10_000 });
    assert.ok(!calls.some((call) => call.startsWith('recordings ')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'a song whose first-release lookup failed is dated again by a later run',
  {
    todo: 'reproduces the S. Carey case (cycle 15): a failed lookup still marks the song dated',
  },
  async () => {
    const { dir, config, db } = setup();
    try {
      // As S. Carey's "In the Dirt": the ISRC's recording is the 2020 anniversary edition's,
      // the artist's earliest recording of it is from 2010. MusicBrainz answers the first
      // search for it with a 503 (the fill logged twelve such failures).
      const songs = [{ id: 1, artist: 'Anniversary', year: 2020, tag: 'pop' }];
      const { services } = world(songs, { '2020s pop': [1] }, [], {}, { 1: 2010 });
      const mb = services.mb as unknown as {
        artistRecordings: (artist: string, title: string) => Promise<unknown>;
      };
      const answer = mb.artistRecordings;
      let failures = 1;
      mb.artistRecordings = (artist, title) =>
        failures-- > 0 ? Promise.reject(new Error('HTTP 503')) : answer(artist, title);
      await replenish({ db, config, services }, { budget: 10_000 });
      assert.equal(bankEntries(db)[0]?.candidate.firstReleaseYear, 2020);
      await replenish({ db, config, services }, { budget: 10_000 });
      assert.equal(bankEntries(db)[0]?.candidate.firstReleaseYear, 2010);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
