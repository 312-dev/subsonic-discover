import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import { parseHook, type HookConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import {
  backoffMs,
  classify,
  HookDispatcher,
  hookBody,
  hookUrl,
  type HookEventData,
} from '../src/hooks/dispatcher.ts';
import { renderTemplate } from '../src/hooks/template.ts';
import { setLogSink } from '../src/log.ts';

setLogSink(() => undefined);

const event: HookEventData = {
  event: 'track.starred',
  timestamp: 1_765_000_000,
  user: 'alice',
  track: {
    id: 'tr-1',
    artist: 'Big Thief',
    title: 'Simulation Swarm',
    album: 'Dragon New Warm Mountain',
    isrc: null,
    musicbrainz_id: 'mbid-1',
    apple_url: 'https://music.apple.com/us/album/x/1?i=2',
    apple_track_id: '2',
    genre: 'Indie Folk',
    playlist: 'Discover Weekly',
  },
};

test('templates replace whole-value placeholders with raw values and embed the rest as text', () => {
  const out = renderTemplate(
    {
      text: '{{artist}} - {{title}}',
      when: '{{timestamp}}',
      isrc: '{{isrc}}',
      nested: ['{{event}}', { who: 'by {{user}}' }],
      typo: '{{artst}}',
      number: 3,
    },
    { artist: 'A', title: 'T', timestamp: 12, isrc: null, event: 'track.starred', user: 'u' },
  );
  assert.deepEqual(out, {
    text: 'A - T',
    when: 12,
    isrc: null,
    nested: ['track.starred', { who: 'by u' }],
    typo: '{{artst}}',
    number: 3,
  });
});

test('the wishlist preset wants a starred song and unwants an unstarred one', () => {
  const hook = parseHook(
    { url: 'http://wishlist.local:8080/', preset: 'navidrome-wishlist' },
    'h',
    'h',
  );
  assert.deepEqual(hook.events, ['track.starred', 'track.unstarred']);
  assert.deepEqual(hookBody(hook, event), {
    artist: 'Big Thief',
    title: 'Simulation Swarm',
    heard_at: 1_765_000_000,
  });
  assert.equal(hookUrl(hook, 'track.starred'), 'http://wishlist.local:8080/api/want');
  assert.deepEqual(hookBody(hook, { ...event, event: 'track.unstarred' }), {
    artist: 'Big Thief',
    title: 'Simulation Swarm',
  });
  assert.equal(hookUrl(hook, 'track.unstarred'), 'http://wishlist.local:8080/api/unwant');
  const generic = parseHook(
    { url: 'http://x.local/', events: ['track.starred'], preset: 'generic-json' },
    'g',
    'g',
  );
  assert.deepEqual(hookBody(generic, event), event);
});

test('status classification per preset', () => {
  assert.equal(classify(201, 'navidrome-wishlist'), 'delivered');
  assert.equal(classify(200, 'navidrome-wishlist'), 'delivered');
  assert.equal(classify(204, 'navidrome-wishlist'), 'permanent');
  assert.equal(classify(422, 'navidrome-wishlist'), 'permanent');
  assert.equal(classify(503, 'navidrome-wishlist'), 'retry');
  assert.equal(classify(429, undefined), 'retry');
  assert.equal(classify(404, undefined), 'permanent');
  assert.equal(classify(204, undefined), 'delivered');
});

test('backoff doubles from 30 s and caps at an hour', () => {
  assert.equal(backoffMs(1), 30_000);
  assert.equal(backoffMs(2), 60_000);
  assert.equal(backoffMs(3), 120_000);
  assert.equal(backoffMs(20), 3_600_000);
});

let receiver: Server;
let base = '';
const statuses: number[] = [];
const received: Array<{ path: string; body: string; headers: Record<string, unknown> }> = [];

before(async () => {
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        path: req.url ?? '',
        body: Buffer.concat(chunks).toString(),
        headers: req.headers,
      });
      res.writeHead(statuses.shift() ?? 201);
      res.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => receiver.close(() => resolve())));

function dispatcher(hooks: HookConfig[], env: NodeJS.ProcessEnv = {}) {
  const db = openDb(':memory:');
  return { db, dispatcher: new HookDispatcher(db, hooks, { maxAttempts: 3, env }) };
}

test('wishlist preset: 201 and 200 succeed, 422 is not retried, 503 is retried', async () => {
  received.length = 0;
  const hook = parseHook(
    { url: `${base}/wl`, preset: 'navidrome-wishlist', name: 'wishlist' },
    'h',
    'h',
  );
  const { db, dispatcher: hooks } = dispatcher([hook]);

  for (const status of [201, 200, 422, 503]) {
    statuses.push(status);
    hooks.emit(event);
    await hooks.runDue();
  }
  const rows = hooks.list().reverse();
  assert.deepEqual(
    rows.map((row) => [row.status, row.attempts, row.last_status]),
    [
      ['delivered', 1, 201],
      ['delivered', 1, 200],
      ['failed', 1, 422],
      ['pending', 1, 503],
    ],
  );
  assert.equal(received[0]?.path, '/wl/api/want');
  assert.deepEqual(JSON.parse(received[0]?.body ?? '{}'), {
    artist: 'Big Thief',
    title: 'Simulation Swarm',
    heard_at: 1_765_000_000,
  });

  // The 422 is never sent again, even when everything is due.
  const before422 = received.length;
  statuses.push(201);
  await hooks.runDue(Date.now() + 10 * 60 * 60 * 1000);
  assert.equal(received.length, before422 + 1, 'only the 503 delivery was retried');
  assert.equal(hooks.list().find((row) => row.last_status === 422)?.attempts, 1);
  assert.equal(hooks.list()[0]?.status, 'delivered');
  db.close();
});

test('outbox: retries wait for the backoff and stop at the attempt cap', async () => {
  received.length = 0;
  const hook = parseHook({ url: `${base}/generic`, events: ['track.played'], name: 'g' }, 'h', 'h');
  const { db, dispatcher: hooks } = dispatcher([hook]);
  hooks.emit({ ...event, event: 'track.played' });
  statuses.push(500);
  await hooks.runDue();
  // Not due yet: nothing is sent.
  assert.equal(await hooks.runDue(), 0);
  const [row] = hooks.list();
  assert.ok(
    row && row.next_attempt_at - Date.now() > 25_000 && row.next_attempt_at - Date.now() <= 30_000,
  );
  statuses.push(500, 500);
  await hooks.runDue(Date.now() + 31_000);
  await hooks.runDue(Date.now() + 10 * 60_000);
  const [final] = hooks.list();
  assert.equal(final?.status, 'failed');
  assert.equal(final?.attempts, 3);
  assert.equal(received.length, 3);
  // Events the hook did not subscribe to queue nothing.
  assert.equal(hooks.emit(event), 0);
  db.close();
});

test('custom body templates, env-expanded headers and the HMAC signature', async () => {
  received.length = 0;
  const hook = parseHook(
    {
      url: `${base}/custom`,
      events: ['track.starred'],
      headers: { Authorization: 'Bearer ${HOOK_TOKEN}' },
      body: { text: 'Loved {{artist}} - {{title}}', at: '{{timestamp}}' },
      secretEnv: 'HOOK_SECRET',
    },
    'h',
    'h',
  );
  const { db, dispatcher: hooks } = dispatcher([hook], {
    HOOK_TOKEN: 'fake-token',
    HOOK_SECRET: 'fake-secret',
  });
  hooks.emit(event);
  await hooks.runDue();
  const request = received[0];
  assert.ok(request);
  assert.equal(
    request.body,
    JSON.stringify({ text: 'Loved Big Thief - Simulation Swarm', at: 1_765_000_000 }),
  );
  assert.equal(request.headers.authorization, 'Bearer fake-token');
  const expected = `sha256=${createHmac('sha256', 'fake-secret').update(request.body).digest('hex')}`;
  assert.equal(request.headers['x-sd-signature'], expected);
  assert.equal(request.headers['x-sd-event'], 'track.starred');
  // The stored outbox row holds the body but never the expanded header.
  const stored = JSON.stringify(db.prepare('SELECT * FROM deliveries').all());
  assert.ok(!stored.includes('fake-token'));
  db.close();
});

test('old delivered rows are pruned and failed rows are capped', () => {
  const db = openDb(':memory:');
  const hooks = new HookDispatcher(db, [], { maxAttempts: 3, retentionDays: 30, maxFailed: 5 });
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const insert = db.prepare(
    `INSERT INTO deliveries (hook, event, body, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES ('h', 'track.starred', '{}', ?, 1, 0, ?, ?)`,
  );
  insert.run('delivered', now - 40 * day, now - 40 * day);
  insert.run('delivered', now - 2 * day, now - 2 * day);
  insert.run('pending', now - 40 * day, now - 40 * day);
  for (let index = 0; index < 8; index += 1) {
    insert.run('failed', now - index * 1000, now - index * 1000);
  }
  hooks.prune(now);
  const counts = Object.fromEntries(
    (
      db.prepare('SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status').all() as Array<{
        status: string;
        n: number;
      }>
    ).map((row) => [row.status, row.n]),
  );
  // Recent delivered rows stay, pending ones are never pruned, failed ones keep the newest 5.
  assert.deepEqual(counts, { delivered: 1, pending: 1, failed: 5 });
  const oldestFailed = db
    .prepare("SELECT MIN(updated_at) AS t FROM deliveries WHERE status = 'failed'")
    .get() as { t: number };
  assert.equal(oldestFailed.t, now - 4000);
  db.close();
});
