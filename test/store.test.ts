import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bankAdd } from '../src/bank/store.ts';
import { Catalog, getTrackById, upsertTrack } from '../src/catalog/store.ts';
import type { Track } from '../src/catalog/types.ts';
import { openDb } from '../src/db.ts';
import { writeCache } from '../src/discovery/earlier-releases.ts';
import { matchKey } from '../src/discovery/normalize.ts';

test('a stored playlist with no tracks is not served', () => {
  const db = openDb(':memory:');
  db.prepare(
    "INSERT INTO cycles (id, started_at, finished_at, status) VALUES (1, 0, 1, 'committed')",
  ).run();
  db.prepare(
    "INSERT INTO playlists (cycle_id, id, name, position) VALUES (1, 'pl-earlier-picks', 'Earlier picks', 0)",
  ).run();
  const catalog = new Catalog(db);
  catalog.reload();
  assert.deepEqual(catalog.playlists, []);
  db.close();
});

test("a stored track takes its song's first-release year when the bank has dated it", () => {
  const db = openDb(':memory:');
  // As Rory Gallagher's "I Fall Apart" in cycle 15: served from another source with the 1989
  // year of the recording its ISRC names, while the bank holds the song dated by the artist's
  // earliest recording, 1971.
  const song = (artist: string, title: string, firstReleaseYear: number) => ({
    artist,
    title,
    album: null,
    recordingMbid: null,
    isrcs: [],
    urlRels: [],
    year: firstReleaseYear,
    firstReleaseYear,
    source: 'bank-era-playlists',
  });
  bankAdd(db, [song('Rory Gallagher', 'I Fall Apart', 1971)], 'era-playlists', null);
  writeCache(db, 'first-release-dated:rory gallagher|i fall apart', true, Date.now());
  // A banked song not yet dated carries only its recording's year: it is not used.
  bankAdd(db, [song('S. Carey', 'In the Dirt', 2020)], 'era-playlists', null);
  const track = (id: string, artist: string, title: string, year: number): Track => ({
    id,
    provider: 'deezer',
    providerTrackId: id,
    title,
    artist,
    album: 'Album',
    albumId: 'al',
    artistId: 'ar',
    year,
    genre: null,
    trackNumber: 1,
    discNumber: 1,
    isrc: null,
    recordingMbid: null,
    appleUrl: null,
    previewUrl: 'https://cdn.example.invalid/p.mp3',
    artworkUrl: null,
    storefront: null,
    matchKey: matchKey(artist, title),
    source: 'genre-deezer:Classic Rock',
    createdAt: 0,
  });
  upsertTrack(db, track('dz-1', 'Rory Gallagher', 'I Fall Apart (Remastered 2017)', 1989));
  upsertTrack(db, track('dz-2', 'S. Carey', 'In the Dirt', 2019));
  assert.equal(getTrackById(db, 'dz-1')?.year, 1971);
  assert.equal(getTrackById(db, 'dz-2')?.year, 2019);
  db.close();
});
