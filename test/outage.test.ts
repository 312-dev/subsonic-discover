/**
 * Upstream outages during a refresh: an HTML bot-check page served with status 200 instead of
 * JSON, a refresh that fails because its sources failed (retried on a timer), and a history
 * walk that fails while everything else works (resumed on a timer).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createApp, type App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { retryTimings } from '../src/http.ts';
import { setLogSink } from '../src/log.ts';
import { startFakeWorld, worldEnv, type FakeWorld } from './helpers/fake-world.ts';

const logged: string[] = [];
setLogSink((line) => logged.push(line));
// Bot-check backoff in milliseconds instead of 15 s to 2 min.
retryTimings.pageBackoffMs = [20, 40, 60];

let world: FakeWorld;
const apps: App[] = [];
const dirs: string[] = [];

before(async () => {
  world = await startFakeWorld({ owned: [], heard: [] });
});

after(async () => {
  for (const app of apps) {
    await app.close();
    app.db.close();
  }
  await world.close();
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function newApp(): Promise<App> {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'sd-outage-'));
  dirs.push(dataDir);
  const config = loadConfig(
    worldEnv(world, dataDir, { SD_PLAYLIST_SIZE: '12', SD_GENRE_PLAYLISTS: '0' }),
  );
  const app = createApp(config, {
    background: false,
    walkOptions: { pauseMs: 0, failurePauseMs: 0 },
    retryDelaysMs: [150, 150],
    walkRetryDelaysMs: [150],
  });
  apps.push(app);
  await app.listen();
  return app;
}

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('an HTML page instead of JSON is retried, and the refresh then commits', async () => {
  const app = await newApp();
  world.htmlServed = 0;
  world.htmlPages = 3;
  logged.length = 0;
  await app.refresh.start('first-run');
  assert.equal(world.htmlServed, 3);
  assert.ok(app.catalog.cycle, 'a cycle was committed');
  assert.ok(app.catalog.playlists.length > 0);
  assert.ok(
    logged.some((line) => /HTML page instead of JSON/.test(line)),
    'the bot check is named in the log',
  );
  assert.ok(!logged.some((line) => /is not valid JSON/.test(line)), logged.join('\n'));
});

test('persistent HTML pages fail the first run; a retry is scheduled, runs and commits', async () => {
  const app = await newApp();
  world.htmlPages = Number.POSITIVE_INFINITY;
  logged.length = 0;
  try {
    await app.startRefresh('first-run');
    assert.equal(app.catalog.cycle, null, 'nothing committed while upstream is blocked');
    const status = app.status().refresh;
    assert.ok(status.retry, 'a retry is scheduled');
    assert.equal(status.retry.attempt, 1);
    assert.match(status.retry.lastError ?? '', /HTML page instead of JSON/);
    assert.ok(
      logged.some((line) => /refresh will be retried/.test(line)),
      logged.join('\n'),
    );
  } finally {
    world.htmlPages = 0;
  }
  await until(() => app.catalog.cycle !== null, 'the retry to commit');
  await until(() => app.status().refresh.retry === null, 'the retry to clear');
  assert.ok(app.catalog.playlists.length > 0);
});

test('a failed history walk keeps the refresh and resumes the walk later', async () => {
  const app = await newApp();
  world.htmlMatch = /\/listens$/;
  world.htmlPages = Number.POSITIVE_INFINITY;
  logged.length = 0;
  try {
    await app.startRefresh('first-run');
    assert.ok(app.catalog.cycle, 'the refresh committed with what was indexed');
    assert.ok(app.status().refresh.walkResume, 'a walk resume is scheduled');
    assert.ok(
      logged.some((line) => /history walk (failed|did not finish).*resumes/.test(line)),
      logged.join('\n'),
    );
    const cycle = app.catalog.cycle?.id;
    world.htmlPages = 0;
    await until(() => app.status().refresh.walkResume === null, 'the walk to resume');
    assert.equal(app.catalog.cycle?.id, cycle, 'resuming the walk does not refresh');
    assert.ok(
      (app.status().history?.complete ?? false) === true,
      JSON.stringify(app.status().history),
    );
  } finally {
    world.htmlPages = 0;
    world.htmlMatch = /^\/(1|ws\/2)\/|\/json$/;
  }
});
