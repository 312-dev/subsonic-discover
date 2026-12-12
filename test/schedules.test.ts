/**
 * Playlists on different schedules: Release Radar resets on Friday, the rest on the global
 * schedule (Monday). A run rebuilds only the playlists that are due and leaves the others as
 * they are, still served; start-up catches up each missed schedule on its own.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createApp, type App } from '../src/app.ts';
import { parsePlaylists } from '../src/discovery/playlist-specs.ts';
import { scheduleOfPlaylist } from '../src/discovery/schedules.ts';
import { defaultVocabulary } from '../src/discovery/vocabulary.ts';
import { describeSchedule, scheduleKey } from '../src/scheduler.ts';
import { loadConfig } from '../src/config.ts';
import { lastScheduleRun } from '../src/refresh.ts';
import { playlistComment } from '../src/subsonic/api.ts';
import { startFakeWorld, trackId, worldEnv, type FakeWorld } from './helpers/fake-world.ts';

const DAY = 86_400_000;
const RADAR = 'pl-release-radar';
const MONDAY_LISTS = ['pl-discover-weekly', 'pl-weekly-exploration', 'pl-earlier-picks'];
let world: FakeWorld;
let app: App;
let dataDir = '';
const today = () => new Date().toISOString().slice(0, 10);
/** The track a fresh release by artist `a` brings (recording a-1). */
const releaseTrack = (a: number) => `tr-${trackId(a, 1)}`;

const env = (extra: Record<string, string> = {}) =>
  worldEnv(world, dataDir, { SD_REFRESH_DAY: 'mon', SD_LOG_LEVEL: 'info', ...extra });

before(async () => {
  world = await startFakeWorld({ owned: [], heard: [] });
  // Release Radar takes releases by artists played lately; these are the release artists.
  world.recentPlays = [6, 7, 8, 9, 10];
  dataDir = mkdtempSync(path.join(tmpdir(), 'sd-schedules-'));
  writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      playlists: [{ name: 'Release Radar', id: RADAR, newReleases: {}, refresh: { day: 'fri' } }],
    }),
  );
  app = createApp(loadConfig(env()), {
    background: false,
    walkOptions: { pauseMs: 0, failurePauseMs: 0 },
  });
});

after(async () => {
  await app.close();
  app.db.close();
  await world.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const tracksOf = (id: string) => app.catalog.playlist(id)?.trackIds ?? [];
const served = () => new Map(app.catalog.playlists.map((p) => [p.id, [...p.trackIds]]));
/** Every track is in one playlist at most. */
function assertExclusive(): void {
  const seen = new Map<string, string>();
  for (const playlist of app.catalog.playlists) {
    for (const id of playlist.trackIds) {
      assert.ok(!seen.has(id), `${id} is in ${seen.get(id)} and ${playlist.id}`);
      seen.set(id, playlist.id);
    }
  }
}
const age = (days: number) =>
  app.db.prepare('UPDATE offered SET offered_at = offered_at - ?').run(days * DAY);

test('a full refresh builds every list, and each description says when it resets', async () => {
  world.freshReleases = [{ artist: 7, date: today() }];
  await app.refresh.start('first');
  // The new release is in Release Radar, or in Discover Weekly, which picks first; never both.
  assert.equal([...served().values()].flat().filter((id) => id === releaseTrack(7)).length, 1);
  assert.ok(tracksOf('pl-discover-weekly').length > 0);
  const radar = { id: RADAR, comment: '30 second previews: new releases' };
  const weekly = app.catalog.playlist('pl-discover-weekly');
  assert.ok(weekly);
  assert.equal(
    playlistComment(radar, loadConfig(env())),
    '30 second previews: new releases. Updates every Friday.',
  );
  assert.match(playlistComment(radar, loadConfig(env())), /Updates every Friday\.$/);
  assert.match(playlistComment(weekly, loadConfig(env())), /Updates every Monday\.$/);
  assertExclusive();
});

test('a Friday run rebuilds only the new releases list, without the discovery lanes', async () => {
  const before = served();
  world.freshReleases = [{ artist: 8, date: today() }];
  world.requests.length = 0;
  const stats = await app.refresh.start('schedule', { kind: 'schedules', keys: ['fri-05'] });
  assert.deepEqual(stats.schedules, ['fri-05']);
  assert.deepEqual(stats.rebuilt, [RADAR]);
  assert.deepEqual(tracksOf(RADAR), [releaseTrack(8)]);
  for (const id of MONDAY_LISTS) {
    assert.deepEqual(tracksOf(id), before.get(id) ?? [], `${id} changed`);
  }
  const asked = world.requests.join('\n');
  assert.doesNotMatch(asked, /cf\/recommendation|similar-users|createdfor/);
  // The whole feed: the week is picked from it, and the fill from earlier this year takes the rest.
  assert.match(asked, /fresh_releases\?days=90\b/);
  assertExclusive();
});

test('a full run whose new releases fail keeps the list served before', async () => {
  const radar = tracksOf(RADAR);
  assert.ok(radar.length > 0);
  world.notFound = /fresh_releases/;
  try {
    const stats = await app.refresh.start('manual');
    assert.ok(stats.rebuilt?.includes('pl-discover-weekly'));
    assert.ok(!stats.rebuilt?.includes(RADAR));
    assert.deepEqual(tracksOf(RADAR), radar);
    assertExclusive();
  } finally {
    world.notFound = null;
  }
});

test('a Monday run rebuilds the rest and keeps the Friday list as it is', async () => {
  const radar = tracksOf(RADAR);
  world.requests.length = 0;
  age(3);
  const stats = await app.refresh.start('schedule', { kind: 'schedules', keys: ['mon-05'] });
  assert.deepEqual(stats.schedules, ['mon-05']);
  assert.ok(!stats.rebuilt?.includes(RADAR));
  assert.ok(stats.rebuilt?.includes('pl-discover-weekly'));
  assert.deepEqual(tracksOf(RADAR), radar);
  // Only the list's own fetch (a week of releases) is skipped; the discovery lanes have a
  // fresh-releases lane of their own.
  assert.doesNotMatch(world.requests.join('\n'), /fresh_releases\?days=7\b/);
  // The Friday list's track, offered three days ago and still served, is in no other list.
  assertExclusive();
});

test('a track offered on Friday is not offered again the next Friday', async () => {
  // A week on: last Friday's release is still listed, and there is a new one.
  age(7);
  world.freshReleases = [8, 9, 10].map((artist) => ({ artist, date: today() }));
  await app.refresh.start('schedule', { kind: 'schedules', keys: ['fri-05'] });
  // Two new tracks; one may be taken off to change the song count, so clients resync.
  const radar = tracksOf(RADAR);
  assert.ok(radar.length >= 1 && !radar.includes(releaseTrack(8)), radar.join(', '));
  assert.ok(radar.every((id) => [releaseTrack(9), releaseTrack(10)].includes(id)));
  assertExclusive();
});

test('a missed Friday is caught up on start without rebuilding the Monday lists', async () => {
  const before = served();
  // Friday was last rebuilt eight days ago; Monday's lists are current.
  const friday = lastScheduleRun(app.db, 'fri-05');
  app.db
    .prepare(
      "UPDATE cycles SET finished_at = finished_at - ? WHERE status = 'committed' AND finished_at >= ?",
    )
    .run(8 * DAY, friday);
  const mondayCycle = app.db
    .prepare("SELECT id FROM cycles WHERE status = 'committed' AND stats LIKE '%\"mon-05\"%'")
    .get() as { id: number };
  app.db
    .prepare('UPDATE cycles SET finished_at = ? WHERE id = ?')
    .run(Date.now() - 1000, mondayCycle.id);
  await app.close();
  world.freshReleases = [{ artist: 6, date: today() }];
  app = createApp(loadConfig(env({ SD_REFRESH_ON_START: 'true' })), {
    db: app.db,
    background: true,
    walkOptions: { pauseMs: 0, failurePauseMs: 0 },
  });
  await app.listen();
  const started = Date.now();
  while (lastScheduleRun(app.db, 'fri-05') < started - 1000 || app.refresh.running) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(Date.now() - started < 20_000, 'the start-up refresh did not finish');
  }
  app.catalog.reload();
  assert.deepEqual(tracksOf(RADAR), [releaseTrack(6)]);
  for (const id of MONDAY_LISTS) {
    assert.deepEqual(tracksOf(id), before.get(id) ?? [], `${id} changed`);
  }
  assert.ok(lastScheduleRun(app.db, 'mon-05') < started);
});

test('a playlist definition names its own reset day and hour, checked at load', () => {
  const vocabulary = defaultVocabulary();
  const defaults = { size: 20, minTracks: 10 };
  const [radar, rock] = parsePlaylists(
    [
      { name: 'Release Radar', newReleases: {}, refresh: { day: 'friday', hour: 7 } },
      { genre: 'Rock', refresh: { day: 'sun' } },
    ],
    defaults,
    vocabulary,
  );
  assert.deepEqual(radar?.refresh, { day: 5, hour: 7 });
  assert.deepEqual(rock?.refresh, { day: 0, hour: null });
  const settings = {
    refreshDay: 1 as const,
    refreshHour: 5,
    genrePlaylists: [radar, rock].filter((spec) => spec !== undefined),
    explorationPlaylist: true,
  };
  assert.equal(scheduleKey(scheduleOfPlaylist('pl-release-radar', settings)), 'fri-07');
  assert.equal(scheduleKey(scheduleOfPlaylist('pl-discover-rock', settings)), 'sun-05');
  assert.equal(scheduleKey(scheduleOfPlaylist('pl-discover-weekly', settings)), 'mon-05');
  assert.equal(describeSchedule({ day: 'daily', hour: 5 }), 'Updates daily.');
  for (const refresh of [{ day: 'someday' }, { day: 'fri', hour: 24 }, { day: 'fri', at: 5 }]) {
    assert.throws(
      () => parsePlaylists([{ genre: 'Rock', refresh }], defaults, vocabulary),
      /refresh/,
    );
  }
});
