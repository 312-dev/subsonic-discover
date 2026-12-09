/**
 * "Already offered" is a time window: a track first offered within the last
 * SD_OFFER_WINDOW_DAYS days may be offered again, so a second refresh in the same week
 * rebuilds that week; one first offered earlier is not offered again.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createApp, type App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { startFakeWorld, worldEnv, type FakeWorld } from './helpers/fake-world.ts';

const DAY = 86_400_000;
let world: FakeWorld;
let app: App;
let dataDir = '';

before(async () => {
  world = await startFakeWorld({ owned: [], heard: [] });
  dataDir = mkdtempSync(path.join(tmpdir(), 'sd-window-'));
  app = createApp(loadConfig(worldEnv(world, dataDir, { SD_GENRE_MODE: 'off' })), {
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
/** Makes every earlier offer `days` days older, as if that much time had passed. */
function age(days: number): void {
  app.db.prepare('UPDATE offered SET offered_at = offered_at - ?').run(days * DAY);
}

test('a refresh a day later rebuilds the same week; a week later none of it comes back', async () => {
  await app.refresh.start('first');
  const exploration = tracksOf('pl-weekly-exploration');
  const weekly = tracksOf('pl-discover-weekly');
  assert.ok(exploration.length > 0 && weekly.length > 0);
  const firstOffered = app.db.prepare('SELECT match_key, offered_at FROM offered').all();

  age(1);
  await app.refresh.start('a day later');
  assert.deepEqual(tracksOf('pl-weekly-exploration'), exploration);
  // Discover Weekly is the same week; every refresh changes the song count by one track so
  // clients resync, which may take one track off the end.
  const rebuilt = tracksOf('pl-discover-weekly');
  assert.ok(
    weekly.filter((id) => !rebuilt.includes(id)).length <= 1,
    'Discover Weekly was replaced',
  );
  // Offering a track again keeps the time it was first offered.
  const again = new Map(
    app.db
      .prepare('SELECT match_key, offered_at FROM offered')
      .all()
      .map((row) => [row.match_key, row.offered_at]),
  );
  for (const row of firstOffered) {
    assert.equal(again.get(row.match_key), Number(row.offered_at) - DAY);
  }

  age(7);
  await app.refresh.start('eight days after the first');
  const later = [...tracksOf('pl-weekly-exploration'), ...tracksOf('pl-discover-weekly')];
  for (const id of [...exploration, ...weekly]) {
    assert.ok(!later.includes(id), `${id} came back after eight days`);
  }
});
