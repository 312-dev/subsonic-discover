/**
 * A fixed playlist end to end against local fakes, with no ListenBrainz user: the refresh
 * builds the fixed list alone, leaves out what the library holds, and serves the same list
 * the next week even after its songs were played and offered.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createApp, type App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { setLogSink } from '../src/log.ts';
import {
  artistName,
  startFakeWorld,
  trackTitle,
  worldEnv,
  type FakeWorld,
} from './helpers/fake-world.ts';

setLogSink(() => undefined);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let world: FakeWorld;
let app: App;
let base = '';
let dataDir = '';

const song = (a: number, r: number) => ({ artist: artistName(a), title: trackTitle(a, r) });

async function api(method: string, query = ''): Promise<Json> {
  const response = await fetch(
    `${base}/rest/${method}.view?u=alice&p=sesame&v=1.16.1&c=test&f=json${query ? `&${query}` : ''}`,
  );
  const body = (await response.json()) as Json;
  assert.equal(body['subsonic-response'].status, 'ok', JSON.stringify(body));
  return body['subsonic-response'];
}

async function listed(): Promise<string[]> {
  const lists = await api('getPlaylists');
  const playlist = (lists.playlists.playlist as Json[]).find((p) => p.name === 'Oldies');
  assert.ok(playlist, `no Oldies in ${JSON.stringify(lists.playlists)}`);
  const full = await api('getPlaylist', `id=${playlist.id}`);
  return (full.playlist.entry as Json[]).map((entry) => `${entry.artist}: ${entry.title}`);
}

before(async () => {
  // Artist 2's first recording is in the library.
  world = await startFakeWorld({ owned: [[2, 0]] });
  dataDir = mkdtempSync(path.join(tmpdir(), 'sd-fixed-'));
  writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      playlists: [
        {
          name: 'Oldies',
          fixed: [
            song(3, 1),
            song(2, 0),
            song(1, 1),
            // Filed under Apple's holiday genre: a fixed list asked for it, so it stays.
            song(4, 4),
            // The store has no preview for it.
            song(5, 5),
            { artist: 'Nobody', title: 'No Such Song' },
          ],
        },
      ],
    }),
  );
  const env = worldEnv(world, dataDir, {
    SD_LIBRARY_URL: `${world.url}/library`,
    SD_LIBRARY_USER: 'me',
    SD_LIBRARY_PASSWORD: 'library-pass',
  });
  delete env.SD_LISTENBRAINZ_USER;
  app = createApp(loadConfig(env), {
    background: false,
    walkOptions: { pauseMs: 0, failurePauseMs: 0 },
  });
  base = `http://127.0.0.1:${await app.listen()}`;
});

after(async () => {
  await app.close();
  app.db.close();
  await world.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('without a ListenBrainz user a refresh builds the fixed list alone, less owned songs', async () => {
  const stats = await app.refresh.start('test');
  assert.deepEqual(Object.keys(stats.playlists), ['Oldies']);
  assert.deepEqual(await listed(), [
    'Artist 3: Track 3-1',
    'Artist 1: Track 1-1',
    'Artist 4: Track 4-4',
  ]);
  // Nothing was asked of ListenBrainz.
  assert.equal(stats.requests.listenbrainz, 0);
});

test('the next refresh serves the same list after its songs were played and offered long ago', async () => {
  const before = await listed();
  for (const entry of app.catalog.songs) {
    await api('scrobble', `id=${entry.id}&time=${Date.now()}`);
  }
  app.db.prepare('UPDATE offered SET offered_at = 0').run();
  const searches = world.requests.filter((request) => request.startsWith('/search')).length;
  assert.ok((app.db.prepare('SELECT COUNT(*) AS n FROM plays').get()?.n as number) >= 3);
  const stats = await app.refresh.start('test');
  assert.deepEqual(stats.rebuilt, ['pl-oldies']);
  assert.deepEqual(await listed(), before);
  // Kept songs are not looked up again; only the misses are retried (the miss cache answers).
  assert.equal(world.requests.filter((request) => request.startsWith('/search')).length, searches);
});
