/**
 * Fixed playlists: exact tracks resolved to previews once and kept, in the order written,
 * leaving out only what is owned or blocked.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Track } from '../src/catalog/types.ts';
import { openDb } from '../src/db.ts';
import type { FixedTrack } from '../src/discovery/build.ts';
import type { Candidate } from '../src/discovery/candidates.ts';
import { resolveFixed } from '../src/discovery/fixed.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { loadConfig } from '../src/config.ts';
import { notEarlierPicksSources } from '../src/refresh.ts';

const track = (artist: string, title: string, id = `tr-${artist}-${title}`): Track => ({
  id: id.replace(/\s+/g, ''),
  provider: 'itunes',
  providerTrackId: '1',
  title,
  artist,
  album: 'Hits',
  albumId: 'al-1',
  artistId: 'ar-1',
  year: 1999,
  genre: 'Rock',
  trackNumber: 1,
  discNumber: 1,
  isrc: null,
  recordingMbid: null,
  appleUrl: null,
  previewUrl: 'http://example.invalid/p.m4a',
  artworkUrl: null,
  storefront: 'us',
  matchKey: matchKey(artist, title),
  source: 'test',
  createdAt: 0,
});

const tracks: FixedTrack[] = [
  { artist: 'The Penguins', title: 'Earth Angel', year: 1954 },
  { artist: 'Nobody', title: 'Lost Song', year: null },
  { artist: 'Elvis Presley', title: 'Hound Dog', year: 1956 },
  { artist: 'Glenn Miller', title: 'In the Mood', year: null },
];
const spec = { id: 'pl-oldies', tracks };

/** A store with every listed song but "Lost Song", counting its lookups. */
function store() {
  const asked: string[] = [];
  return {
    asked,
    resolve: async (candidate: Candidate) => {
      // A listed song wants the original recording, never a remake (see `pickOriginal`).
      assert.equal(candidate.original, true);
      asked.push(candidate.title);
      return candidate.title === 'Lost Song' ? null : track(candidate.artist, candidate.title);
    },
  };
}

test('a fixed list keeps its order, skips a song with no preview and dates by the year given', async () => {
  const db = openDb(':memory:');
  const { resolve } = store();
  const outcome = await resolveFixed(db, spec, resolve, () => null, 1000);
  assert.deepEqual(
    outcome.tracks.map((t) => t.title),
    ['Earth Angel', 'Hound Dog', 'In the Mood'],
  );
  assert.deepEqual(outcome.skipped, [
    { artist: 'Nobody', title: 'Lost Song', reason: 'no preview' },
  ]);
  // The year written is the song's own; without one the store's year stays.
  assert.deepEqual(
    outcome.tracks.map((t) => t.year),
    [1954, 1956, 1999],
  );
  assert.ok(outcome.tracks.every((t) => t.source === 'fixed:pl-oldies'));
});

test('a resolved song is kept and not looked up again; a miss is tried again', async () => {
  const db = openDb(':memory:');
  const first = store();
  await resolveFixed(db, spec, first.resolve, () => null);
  assert.equal(first.asked.length, 4);
  // The store now has a different recording under each name: the kept one is still served.
  const second = {
    asked: [] as string[],
    resolve: async (candidate: Candidate) => {
      second.asked.push(candidate.title);
      return track(candidate.artist, candidate.title, `tr-other-${candidate.title}`);
    },
  };
  const outcome = await resolveFixed(db, spec, second.resolve, () => null);
  assert.deepEqual(second.asked, ['Lost Song']);
  assert.equal(outcome.lookedUp, 1);
  assert.equal(outcome.tracks.find((t) => t.title === 'Hound Dog')?.id, 'tr-ElvisPresley-HoundDog');
  assert.equal(outcome.tracks.length, 4);
});

test('owned and blocked songs are left out, and the rest keep their places', async () => {
  const db = openDb(':memory:');
  const { resolve } = store();
  const outcome = await resolveFixed(db, spec, resolve, (entry) =>
    entry.title === 'Earth Angel' ? 'owned' : entry.title === 'In the Mood' ? 'blocked' : null,
  );
  assert.deepEqual(
    outcome.tracks.map((t) => t.title),
    ['Hound Dog'],
  );
  assert.deepEqual(
    outcome.skipped.map((s) => `${s.title}: ${s.reason}`),
    ['Earth Angel: owned', 'Lost Song: no preview', 'In the Mood: blocked'],
  );
});

test('two listed songs that resolve to one recording are served once', async () => {
  const db = openDb(':memory:');
  const same = async () => track('The Chordettes', 'Mr. Sandman', 'tr-sandman');
  const outcome = await resolveFixed(
    db,
    {
      id: 'pl-x',
      tracks: [
        { artist: 'The Chordettes', title: 'Mr. Sandman', year: null },
        { artist: 'The Chordettes', title: 'Mister Sandman', year: null },
      ],
    },
    same,
    () => null,
  );
  assert.equal(outcome.tracks.length, 1);
  assert.equal(outcome.skipped[0]?.reason, 'same recording as an earlier track');
});

test('Earlier picks never draws from a fixed list', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-fixed-tail-'));
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        playlists: [
          { genre: 'Rock' },
          { name: 'Oldies', fixed: [{ artist: 'The Chords', title: 'Sh-Boom' }] },
        ],
      }),
    );
    const config = loadConfig({
      SD_DATA_DIR: dir,
      SD_USER: 'alice',
      SD_PASSWORD: 'sesame',
      SD_CONFIG_FILE: file,
    });
    const excluded = notEarlierPicksSources(config);
    assert.ok(excluded.has('pl-oldies'));
    assert.ok(excluded.has('pl-earlier-picks'));
    assert.equal(excluded.has('pl-discover-rock'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
