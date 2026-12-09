/**
 * When the server counts a preview as played. A client's played report (scrobble with
 * submission) always counts. Otherwise the server measures from one now-playing report to the
 * next from the same user and client, and counts the first track when that reaches
 * SD_PLAYED_PERCENT of the preview (30 s). Stream requests, prefetch included, never count.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { createApp, type App } from '../src/app.ts';
import { upsertTrack } from '../src/catalog/store.ts';
import type { Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { isHeard, loadHeard } from '../src/sources/listen-index.ts';

const dirs: string[] = [];
const apps: App[] = [];
after(async () => {
  for (const app of apps) {
    await app.close();
    app.db.close();
  }
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const track = (n: number): Track => ({
  id: `tr-${n}`,
  provider: 'itunes',
  providerTrackId: String(n),
  title: `Song ${n}`,
  artist: `Artist ${n}`,
  album: 'Album',
  albumId: `al-${n}`,
  artistId: `ar-${n}`,
  year: 2020,
  genre: null,
  trackNumber: 1,
  discNumber: 1,
  isrc: null,
  recordingMbid: null,
  appleUrl: null,
  previewUrl: 'http://127.0.0.1:9/p.m4a',
  artworkUrl: null,
  storefront: 'us',
  matchKey: matchKey(`Artist ${n}`, `Song ${n}`),
  source: 'test',
  createdAt: 0,
});

/** A server with a clock the test moves, and its scrobble endpoint as a function. */
async function server(settings: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sd-played-'));
  dirs.push(dir);
  let now = 1_800_000_000_000;
  const app = createApp(
    loadConfig({
      SD_DATA_DIR: dir,
      SD_USER: 'u',
      SD_PASSWORD: 'p',
      SD_PORT: '0',
      SD_HOST: '127.0.0.1',
      ...settings,
    }),
    { background: false, now: () => now },
  );
  apps.push(app);
  for (const n of [1, 2, 3]) {
    upsertTrack(app.db, track(n));
  }
  const port = await app.listen();
  const call = async (method: string, query: string, client = 'phone') => {
    const response = await fetch(
      `http://127.0.0.1:${port}/rest/${method}?u=u&p=p&c=${client}&f=json&${query}`,
    );
    await response.arrayBuffer();
  };
  return {
    app,
    advance: (seconds: number) => {
      now += seconds * 1000;
    },
    nowPlaying: (n: number, client?: string) =>
      call('scrobble', `id=tr-${n}&submission=false`, client),
    played: (n: number) => call('scrobble', `id=tr-${n}`),
    stream: (n: number) => call('stream', `id=tr-${n}`),
    plays: (n: number) =>
      Number(
        app.db.prepare('SELECT COUNT(*) AS n FROM plays WHERE track_id = ?').get(`tr-${n}`)?.n,
      ),
    heard: (n: number) => isHeard(loadHeard(app.db), track(n)),
  };
}

test('a skip at 20 percent is not a play; leaving at 60 percent is, and counts as heard', async () => {
  const s = await server();
  await s.nowPlaying(1);
  s.advance(6);
  await s.nowPlaying(2);
  assert.equal(s.plays(1), 0, '6 of 30 seconds is below 50 percent');
  s.advance(18);
  await s.nowPlaying(3);
  assert.equal(s.plays(2), 1, '18 of 30 seconds is 60 percent');
  assert.equal(s.heard(2), true, 'a played track is never offered again');
  assert.equal(s.heard(1), false);
});

test('the threshold is a setting: 10 percent counts a short listen, 90 percent does not count 60', async () => {
  const low = await server({ SD_PLAYED_PERCENT: '10' });
  await low.nowPlaying(1);
  low.advance(4);
  await low.nowPlaying(2);
  assert.equal(low.plays(1), 1, '4 of 30 seconds is over 10 percent');

  const high = await server({ SD_PLAYED_PERCENT: '90' });
  await high.nowPlaying(1);
  high.advance(18);
  await high.nowPlaying(2);
  assert.equal(high.plays(1), 0, '18 of 30 seconds is under 90 percent');
  high.advance(28);
  await high.nowPlaying(3);
  assert.equal(high.plays(2), 1);
});

test('stream requests alone are not plays; prefetch never counts', async () => {
  const s = await server();
  await s.stream(1);
  await s.stream(2);
  s.advance(60);
  await s.stream(3);
  assert.deepEqual([s.plays(1), s.plays(2), s.plays(3)], [0, 0, 0]);
});

test("the client's played report counts with no now-playing, and once with one", async () => {
  const s = await server();
  await s.played(1);
  assert.equal(s.plays(1), 1);
  await s.nowPlaying(2);
  s.advance(29);
  await s.played(2);
  await s.nowPlaying(3);
  assert.equal(s.plays(2), 1, 'the report and the measured time are one play');
});

test('a start long after the last one is not a measured play; other clients are separate', async () => {
  const s = await server();
  await s.nowPlaying(1);
  s.advance(3 * 3600);
  await s.nowPlaying(2);
  assert.equal(s.plays(1), 0, 'stopped or paused for hours: the time is not listening');
  await s.nowPlaying(1, 'car');
  s.advance(20);
  await s.nowPlaying(3);
  assert.equal(s.plays(2), 1, 'the phone moved on after 20 s');
  assert.equal(s.plays(1), 0, 'the car has not moved on from track 1');
});

test('SD_PLAYED_PERCENT=0 counts any start', async () => {
  const s = await server({ SD_PLAYED_PERCENT: '0' });
  await s.nowPlaying(1);
  assert.equal(s.plays(1), 1);
});
