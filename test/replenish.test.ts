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
import { bankEntries } from '../src/bank/store.ts';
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
}

function world(
  songs: Song[],
  playlists: Record<string, number[]>,
  artists: string[] = [],
  related: Record<number, number[]> = {},
) {
  const calls: string[] = [];
  const count = { deezer: 0, mb: 0, lb: 0, itunes: 0 };
  const dz = (song: Song): DeezerTrack => ({
    id: song.id,
    title: `song ${song.id}`,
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
      searchPlaylists: async (query: string) => {
        count.deezer += 1;
        calls.push(`playlists ${query}`);
        return playlists[query] ? [{ id: query.length, title: query, nb_tracks: 40 }] : [];
      },
      playlistTracks: async (id: number) => {
        count.deezer += 1;
        const query = Object.keys(playlists).find((key) => key.length === id) ?? '';
        return (playlists[query] ?? []).map((song) => dz(byId.get(song) as Song));
      },
      track: async (id: string) => {
        count.deezer += 1;
        return { ...dz(byId.get(Number(id)) as Song), isrc: `ISRC${id}` };
      },
      searchArtist: async (name: string) => {
        count.deezer += 1;
        const song = songs.find((entry) => entry.artist === name);
        return song && artists.includes(name) ? [{ id: song.id * 10, name }] : [];
      },
      artistTop: async (id: number) => {
        count.deezer += 1;
        return songs.filter((song) => song.id * 10 === id).map(dz);
      },
      artistRadio: async () => [],
      relatedArtists: async (id: number) => {
        count.deezer += 1;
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
        count.mb += 1;
        return new Map(
          isrcs.map((isrc) => {
            const song = byId.get(Number(isrc.slice(4))) as Song;
            return [
              isrc,
              [{ mbid: `mbid-${song.id}`, firstReleaseDate: `${song.year}`, credit: song.artist }],
            ];
          }),
        );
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
      topArtists: async () => [],
      artistMetadata: async () => [],
      topRecordings: async () => [],
    },
    itunes: { requestCount: 0 },
    resolver: {
      prefetch: async () => undefined,
      resolve: async (candidate: Candidate): Promise<Track> => ({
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
      }),
    },
  } as unknown as Services;
  return { services, calls, count };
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
    // The 2020s are asked first; the rock song is not Pop and is not banked.
    assert.equal(calls[0], 'playlists 2020s pop');
    assert.deepEqual(
      bankEntries(db).map((entry) => [entry.candidate.artist, entry.aim, entry.preview]),
      NEW.map((song) => [song.artist, 'pl-discover-pop', 'ok']),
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
    // playlist search and read, four track records, one MusicBrainz and one ListenBrainz call.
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
