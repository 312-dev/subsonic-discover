/**
 * Playlists left out of taste (SD_TASTE_EXCLUDE_PLAYLISTS): the songs of a playlist on the
 * library server, such as a background playlist, do not count as recent listens of
 * their artists, so they do not qualify an artist for Release Radar; they still count as
 * heard. A listen and a playlist song match by recording MBID when both have one, else by
 * artist and title.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import {
  artistListenCounts,
  loadHeard,
  setTasteExcluded,
  syncListenIndex,
} from '../src/sources/listen-index.ts';
import type { ListenBrainzClient } from '../src/sources/listenbrainz.ts';
import type { LbListen } from '../src/sources/listenbrainz-types.ts';
import {
  artistName,
  RECENT_PLAYS,
  startFakeWorld,
  trackId,
  worldEnv,
} from './helpers/fake-world.ts';

const today = () => new Date().toISOString().slice(0, 10);

test('a background playlist does not qualify its artist for Release Radar, and its songs stay heard', async () => {
  // With a library server, New Releases takes artists in the library: one song of each.
  const world = await startFakeWorld({
    owned: [
      [7, 3],
      [8, 3],
    ],
    heard: [],
  });
  const dataDir = mkdtempSync(path.join(tmpdir(), 'sd-taste-'));
  try {
    world.recentPlays = [7, 8];
    world.freshReleases = [7, 8].map((artist) => ({ artist, date: today() }));
    // Every recent listen of artist 7 is a song of the background playlist.
    world.libraryPlaylists = [
      {
        name: 'Background',
        songs: Array.from({ length: RECENT_PLAYS }, (_, k) => ({
          artist: artistName(7),
          title: `Interlude 7-${k}`,
        })),
      },
    ];
    writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ playlists: [{ name: 'Release Radar', id: 'pl-radar', newReleases: {} }] }),
    );
    const app = createApp(
      loadConfig(
        worldEnv(world, dataDir, {
          SD_LIBRARY_URL: `${world.url}/library`,
          SD_LIBRARY_USER: 'me',
          SD_LIBRARY_PASSWORD: 'library-pass',
          SD_TASTE_EXCLUDE_PLAYLISTS: 'background, Not There',
        }),
      ),
      { background: false, walkOptions: { pauseMs: 0, failurePauseMs: 0 } },
    );
    try {
      await app.refresh.start('first');
      const radar = app.catalog.playlist('pl-radar')?.trackIds ?? [];
      assert.ok(
        radar.includes(`tr-${trackId(8, 1)}`),
        'artist 8 is played outside the background playlist',
      );
      assert.ok(
        !radar.includes(`tr-${trackId(7, 1)}`),
        'artist 7 is only played from the background playlist',
      );
      // Still heard: the background songs are never offered as previews.
      assert.ok(loadHeard(app.db).has(`t:${matchKey(artistName(7), 'Interlude 7-0')}`));
    } finally {
      await app.close();
      app.db.close();
    }
  } finally {
    await world.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

const DAY = 86_400;
const NOW = 1_800_000_000;
const listen = (daysAgo: number, title: string, recording: string | null): LbListen => ({
  listened_at: NOW - daysAgo * DAY,
  track_metadata: {
    artist_name: 'Band',
    track_name: title,
    mbid_mapping: { artist_mbids: ['band-mbid'], recording_mbid: recording },
  },
});

test('a listen matches a playlist song by recording MBID when both have one, else by artist and title', async () => {
  const db = openDb(':memory:');
  const history = [
    listen(1, 'Lullaby', 'rec-lullaby'),
    listen(2, 'Lullaby', 'rec-lullaby-live'),
    listen(3, 'Night Song', null),
    listen(4, 'Daytime', 'rec-day'),
  ];
  const lb = {
    listenCount: async () => history.length,
    listens: async (_user: string, maxTs: number | null) =>
      history.filter((l) => maxTs === null || l.listened_at < maxTs),
  } as unknown as ListenBrainzClient;
  await syncListenIndex(db, lb, 'u', {
    pauseMs: 0,
    failurePauseMs: 0,
    recentDays: 30,
    now: () => NOW * 1000,
  });
  const band = () => {
    const counted = artistListenCounts(db, 'u', 30, NOW * 1000);
    assert.ok(counted.ready);
    return counted.counts.get('m:band-mbid')?.window ?? 0;
  };
  assert.equal(band(), 4);
  setTasteExcluded(db, [
    // By MBID: the studio recording only, not the live one of the same title.
    { artist: 'Band', title: 'Lullaby', recordingMbid: 'rec-lullaby' },
    // The listen has no MBID: by name.
    { artist: 'Band', title: 'Night Song', recordingMbid: 'rec-night' },
  ]);
  assert.equal(band(), 2, 'the live Lullaby and Daytime still count');
  setTasteExcluded(db, [{ artist: 'Band', title: 'Daytime' }]);
  assert.equal(band(), 3, 'a song without an MBID matches by name; a new list replaces the old');
  setTasteExcluded(db, []);
  assert.equal(band(), 4);
});
