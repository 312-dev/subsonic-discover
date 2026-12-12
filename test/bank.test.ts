/**
 * The candidate bank: what it keeps, how the build draws from it, and that turning it off
 * (SD_BANK=off) leaves the refresh exactly as without it.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.ts';
import {
  bankAdd,
  bankEntries,
  bankExpire,
  bankRemove,
  bankSize,
  flagsOf,
} from '../src/bank/store.ts';
import type { Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { buildPlaylists, type GenrePlaylistSpec } from '../src/discovery/build.ts';
import type { Candidate } from '../src/discovery/candidates.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { setLogSink } from '../src/log.ts';
import { startFakeWorld, worldEnv } from './helpers/fake-world.ts';

setLogSink(() => undefined);

const candidate = (artist: string, year: number, more: Partial<Candidate> = {}): Candidate => ({
  artist,
  title: 'song',
  album: null,
  recordingMbid: `mbid-${artist}`,
  isrcs: [],
  urlRels: [],
  tags: { recording: [{ tag: 'pop', count: 3, genre_mbid: 'g' }] },
  year,
  firstReleaseYear: year,
  source: 'test',
  ...more,
});

test('a banked candidate keeps its first date, gains lanes and is flagged once', () => {
  const db = openDb(':memory:');
  assert.equal(bankAdd(db, [candidate('A', 2021)], 'genre-deezer:Pop', 'pl-pop', 1000), 1);
  assert.equal(bankAdd(db, [candidate('A', 2021)], 'bank-era:pl-pop', null, 2000), 0);
  const [entry] = bankEntries(db);
  assert.equal(entry?.firstSeen, 1000);
  assert.deepEqual(entry?.lanes, ['genre-deezer:Pop', 'bank-era:pl-pop']);
  assert.equal(entry?.aim, 'pl-pop');
  // Read back as a bank candidate, its tags and year intact for the genre rules.
  assert.equal(entry?.candidate.source, 'bank:a|song');
  assert.equal(entry?.candidate.firstReleaseYear, 2021);
  assert.deepEqual(flagsOf(candidate('B', 2020, { lengthMs: 40_000 })), { short: true });
  assert.deepEqual(flagsOf(candidate('B', 2020, { title: 'Song (Live)' })), { version: true });
  assert.deepEqual(
    flagsOf(
      candidate('B', 2020, {
        tags: { recording: [{ tag: 'christmas music', count: 2, genre_mbid: 'g' }] },
      }),
    ),
    { holiday: true },
  );
  assert.equal(bankRemove(db, ['a|song']), 1);
  bankAdd(db, [candidate('C', 2021)], 'lane', null, 0);
  assert.equal(bankExpire(db, 90, 91 * 86_400_000), 1);
  assert.equal(bankSize(db), 0);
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

const pop: GenrePlaylistSpec = {
  kind: 'genre',
  id: 'pl-discover-pop',
  name: 'Discover: Pop',
  genres: ['Pop'],
  years: null,
  size: 3,
  minTracks: 1,
  shared: false,
  color: null,
  seeds: 5,
  tagRadio: true,
};

async function build(
  pool: Candidate[],
  bank: Candidate[],
  fitOf?: (c: Candidate) => number | null,
) {
  const considered: Candidate[] = [];
  const result = await buildPlaylists({
    candidates: pool,
    bank,
    considered,
    ...(fitOf ? { fitOf } : {}),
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
      genrePlaylists: [pop],
      explorationPlaylist: false,
      earlierPicks: 0,
    },
  });
  return {
    list: result.playlists.find((entry) => entry.id === 'pl-discover-pop')?.trackIds ?? [],
    considered,
  };
}

const banked = (artist: string, year: number) =>
  candidate(artist, year, { source: `bank:${artist.toLowerCase()}|song` });

test('the bank fills what the week leaves, after the week, and is counted as considered', async () => {
  const { list, considered } = await build(
    [candidate('A', 2021)],
    [banked('X', 2022), banked('Y', 2023), banked('Z', 2024)],
  );
  assert.deepEqual(list, ['tr-A', 'tr-X', 'tr-Y']);
  assert.equal(considered.length, 4);
});

test('with fit scores, the best-scored candidates come first, banked or not', async () => {
  const fits: Record<string, number> = { A: 3, Z: 9, Y: 8 };
  const { list } = await build(
    [candidate('A', 2021)],
    [banked('X', 2022), banked('Y', 2023), banked('Z', 2024)],
    (c) => fits[c.artist] ?? null,
  );
  // Z 9, Y 8, then X unscored (5.5) before A 3.
  assert.deepEqual(list, ['tr-Z', 'tr-Y', 'tr-X']);
});

test('SD_BANK=off leaves the refresh as it was; on, an empty bank changes nothing and keeps the leftovers', async () => {
  const world = await startFakeWorld({ owned: [], heard: [] });
  const dirs = [
    mkdtempSync(path.join(tmpdir(), 'sd-bank-off-')),
    mkdtempSync(path.join(tmpdir(), 'sd-bank-on-')),
  ];
  try {
    const run = async (dir: string, extra: Record<string, string>) => {
      const app = createApp(loadConfig(worldEnv(world, dir, extra)), {
        background: false,
        walkOptions: { pauseMs: 0, failurePauseMs: 0 },
      });
      const stats = await app.refresh.start('test');
      const lists = app.catalog.playlists.map((entry) => [entry.id, entry.trackIds]);
      return { app, stats, lists };
    };
    const off = await run(dirs[0] as string, { SD_BANK: 'off' });
    const on = await run(dirs[1] as string, {});
    assert.deepEqual(on.lists, off.lists);
    assert.equal(off.stats.bank, undefined);
    assert.equal(bankSize(off.app.db), 0);
    assert.ok(on.stats.bank);
    assert.equal(on.stats.bank.offered, 0);
    assert.equal(bankSize(on.app.db), on.stats.bank.added);
    assert.ok(on.stats.bank.added > 0, 'the genre playlists left candidates to bank');
    // Nothing offered stays banked.
    const offered = new Set(
      (
        on.app.db.prepare('SELECT match_key FROM offered').all() as Array<{ match_key: string }>
      ).map((row) => row.match_key),
    );
    assert.ok(bankEntries(on.app.db).every((entry) => !offered.has(entry.key)));
    for (const { app } of [off, on]) {
      await app.close();
      app.db.close();
    }
  } finally {
    await world.close();
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a refresh replenishes first when a bucket is under target, unless told not to', async () => {
  const world = await startFakeWorld({ owned: [], heard: [] });
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-bank-before-'));
  try {
    writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ playlists: [{ genre: 'Rock' }] }),
    );
    const run = async (extra: Record<string, string>) => {
      const app = createApp(loadConfig(worldEnv(world, dir, { SD_BANK_BUDGET: '50', ...extra })), {
        background: false,
        walkOptions: { pauseMs: 0, failurePauseMs: 0 },
      });
      const stats = await app.refresh.start('test');
      await app.close();
      app.db.close();
      return stats;
    };
    const first = await run({});
    assert.ok(first.replenish, 'the empty bank was refilled first');
    assert.ok(first.replenish.durationMs >= 0);
    const second = await run({ SD_BANK_BEFORE_REFRESH: 'off' });
    assert.equal(second.replenish, undefined);
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
