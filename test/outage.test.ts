/**
 * Upstream outages during a refresh: an HTML bot-check page served with status 200 instead of
 * JSON, a refresh that fails because its sources failed (retried on a timer), and a history
 * walk that fails while everything else works (resumed on a timer). Also the start-up decision
 * on a data volume left behind by a container that was killed mid-refresh.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createApp, type App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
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

async function newApp(
  options: { background?: boolean; env?: Record<string, string>; dataDir?: string } = {},
): Promise<App> {
  const dataDir = options.dataDir ?? mkdtempSync(path.join(tmpdir(), 'sd-outage-'));
  dirs.push(dataDir);
  const config = loadConfig(
    worldEnv(world, dataDir, {
      SD_PLAYLIST_SIZE: '12',
      SD_GENRE_PLAYLISTS: '0',
      ...options.env,
    }),
  );
  const app = createApp(config, {
    background: options.background ?? false,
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
    // A slow page keeps the resumed walk running for a while. `walkResume` turns null when the
    // resume starts, not when it ends, so the test waits for the walk's own end state.
    world.slowMs = 300;
    await until(
      () => app.status().history?.complete === true,
      `the resumed walk to finish\n${logged.join('\n')}`,
    );
    assert.equal(app.status().refresh.walkResume, null, 'no further resume is scheduled');
    assert.equal(app.catalog.cycle?.id, cycle, 'resuming the walk does not refresh');
  } finally {
    world.slowMs = 0;
    world.htmlPages = 0;
    world.htmlMatch = /^\/(1|ws\/2)\/|\/json$/;
  }
});

/** A data volume after one failed refresh and one killed in another container mid-walk. */
function abandonedVolume(lockMs: number): string {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'sd-outage-'));
  const db = openDb(dataDir);
  const now = Date.now();
  db.prepare(
    "INSERT INTO cycles (started_at, finished_at, status, error) VALUES (?, ?, 'failed', 'html page')",
  ).run(now - 600_000, now - 500_000);
  db.prepare("INSERT INTO cycles (started_at, status) VALUES (?, 'running')").run(now - 90_000);
  // Node is PID 1 in both containers; only the host name tells them apart.
  db.prepare('INSERT INTO locks (name, owner, expires_at) VALUES (?, ?, ?)').run(
    'refresh',
    'gone-container|boot|pid:[4026532]|1|instance|run',
    now + lockMs,
  );
  db.close();
  return dataDir;
}

test('an empty catalog behind a lock from a killed container schedules the refresh for its expiry', async () => {
  world.htmlPages = 0;
  logged.length = 0;
  const app = await newApp({
    background: true,
    env: { SD_REFRESH_ON_START: 'true' },
    dataDir: abandonedVolume(400),
  });
  const decision = logged.filter((line) => /start-up refresh/.test(line));
  assert.equal(decision.length, 1, JSON.stringify(logged));
  assert.match(
    decision[0] ?? '',
    /start-up refresh: scheduled for \d{4}-\d\d-\d\dT[\d:.]+Z because another process holds the refresh lock/,
  );
  await until(() => Boolean(app.catalog.cycle), 'the scheduled first refresh to commit');
});

test('start-up logs one line: started, or skipped with the reason', async () => {
  world.htmlPages = 0;
  logged.length = 0;
  const fresh = await newApp({ background: true, env: { SD_REFRESH_ON_START: 'true' } });
  assert.deepEqual(
    logged
      .filter((line) => /start-up refresh/.test(line))
      .map((line) => line.replace(/^.*start-up/, 'start-up')),
    [
      'start-up refresh: started (no discovery data yet; the first history walk takes several minutes)',
    ],
  );
  await until(() => Boolean(fresh.catalog.cycle), 'the first refresh to commit');

  logged.length = 0;
  await newApp({ background: true, env: { SD_REFRESH_ON_START: 'false' } });
  const off = logged.filter((line) => /start-up refresh/.test(line));
  assert.equal(off.length, 1);
  assert.match(off[0] ?? '', /start-up refresh: skipped because SD_REFRESH_ON_START is false/);
});

test('a refresh waiting on a lock is dropped when the holder commits a cycle first', async () => {
  world.htmlPages = 0;
  logged.length = 0;
  const dataDir = abandonedVolume(500);
  const app = await newApp({ background: true, env: { SD_REFRESH_ON_START: 'true' }, dataDir });
  // The other process finishes its refresh before its lock expires.
  app.db
    .prepare(
      "INSERT INTO cycles (started_at, finished_at, status, song_count) VALUES (?, ?, 'committed', 0)",
    )
    .run(Date.now() - 1000, Date.now());
  await until(
    () =>
      logged.some((line) =>
        /refresh not needed: another process rebuilt the same playlists/.test(line),
      ),
    'the waiting refresh to be dropped',
  );
  assert.ok(!logged.some((line) => /refresh started/.test(line)), logged.join('\n'));
});
