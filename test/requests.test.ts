/** Request handling around the API: logging, body limits and auth order. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createApp, type App } from '../src/app.ts';
import { upsertTrack } from '../src/catalog/store.ts';
import type { Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { setLogSink } from '../src/log.ts';
import { AUDIO_BYTES, startFakeWorld, worldEnv, type FakeWorld } from './helpers/fake-world.ts';

const lines: string[] = [];
setLogSink((line) => lines.push(line));

let world: FakeWorld;
let app: App;
let base = '';
let dataDir = '';

before(async () => {
  world = await startFakeWorld();
  dataDir = mkdtempSync(path.join(tmpdir(), 'sd-req-'));
  app = createApp(loadConfig(worldEnv(world, dataDir)), { background: false });
  base = `http://127.0.0.1:${await app.listen()}`;
  const track: Track = {
    id: 'tr-1001',
    provider: 'itunes',
    providerTrackId: '1001',
    title: 'T',
    artist: 'A',
    album: 'B',
    albumId: 'al-1',
    artistId: 'ar-1',
    year: null,
    genre: null,
    trackNumber: null,
    discNumber: null,
    isrc: null,
    recordingMbid: null,
    appleUrl: null,
    previewUrl: `${world.url}/audio/1001.m4a`,
    artworkUrl: null,
    storefront: 'us',
    matchKey: 'a|t',
    source: null,
    createdAt: 0,
  };
  upsertTrack(app.db, track);
});

after(async () => {
  await app.close();
  app.db.close();
  await world.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const waitFor = async (check: () => boolean) => {
  for (let tries = 0; tries < 100 && !check(); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('each Subsonic request logs one info line with method, status and duration', async () => {
  lines.length = 0;
  await fetch(`${base}/rest/ping.view?u=alice&p=sesame&f=json`);
  await fetch(`${base}/rest/getPlaylists?u=alice&p=wrong-secret&f=json`);
  await waitFor(() => lines.length >= 2);
  const ping = lines.find((line) => / INFO .*\bping\b/.test(line));
  assert.ok(ping, `no info line for ping in ${JSON.stringify(lines)}`);
  assert.match(ping, /status=200/);
  assert.match(ping, /ms=\d+/);
  const failed = lines.find((line) => /\bgetPlaylists\b/.test(line));
  assert.ok(failed);
  assert.match(failed, /code=40/);
  assert.ok(!lines.join('\n').includes('sesame'));
  assert.ok(!lines.join('\n').includes('wrong-secret'));
});

test('stream request lines include the bytes relayed', async () => {
  lines.length = 0;
  const response = await fetch(`${base}/rest/stream?id=tr-1001&u=alice&p=sesame`);
  assert.equal((await response.arrayBuffer()).byteLength, AUDIO_BYTES);
  await waitFor(() => lines.some((line) => /\bstream\b/.test(line)));
  const line = lines.find((entry) => / INFO .*\bstream\b/.test(entry));
  assert.ok(line, JSON.stringify(lines));
  assert.match(line, new RegExp(`bytes=${AUDIO_BYTES}\\b`));
});

test('getCoverArt lines include the requested id and size, also on a 404', async () => {
  lines.length = 0;
  await (
    await fetch(`${base}/rest/getCoverArt?id=al-missing&size=126&u=alice&p=sesame`)
  ).arrayBuffer();
  await (await fetch(`${base}/rest/getCoverArt?id=pl-nothing&u=alice&p=sesame`)).arrayBuffer();
  await waitFor(() => lines.filter((line) => /\bgetCoverArt\b/.test(line)).length >= 2);
  const [sized, plain] = lines.filter((line) => /\bgetCoverArt\b/.test(line));
  assert.match(sized ?? '', /status=404/);
  assert.match(sized ?? '', /id=al-missing/);
  assert.match(sized ?? '', /size=126/);
  assert.match(plain ?? '', /id=pl-nothing/);
  assert.match(plain ?? '', /size=default/);
});

test('scrobble lines include the song id and whether it was a submission', async () => {
  lines.length = 0;
  await fetch(`${base}/rest/scrobble?id=tr-1001&submission=false&u=alice&p=sesame`);
  await fetch(`${base}/rest/scrobble?id=tr-1001&u=alice&p=sesame`);
  await waitFor(() => lines.filter((line) => /\bscrobble\b/.test(line)).length >= 2);
  const [now, played] = lines.filter((line) => / INFO .*\bscrobble\b/.test(line));
  assert.match(now ?? '', /id=tr-1001/);
  assert.match(now ?? '', /submission=false/);
  assert.match(played ?? '', /submission=true/);
});

function post(
  query: string,
  body: Buffer,
  declaredLength = body.length,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${base}/rest/ping?${query}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': declaredLength,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() });
          req.destroy();
        });
      },
    );
    // The server may answer and close before the whole body is written.
    req.on('error', (error: NodeJS.ErrnoException) =>
      error.code === 'EPIPE' || error.code === 'ECONNRESET' ? undefined : reject(error),
    );
    if (declaredLength === body.length) {
      req.end(body);
    } else {
      // A body that never finishes: only a server that answers before reading it replies.
      req.write(body);
    }
  });
}

test('wrong credentials in the query are refused before the body is read', async () => {
  const answer = await Promise.race([
    post('u=alice&p=nope&f=json', Buffer.from('x=1'), 50_000),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('the server waited for the body')), 2000),
    ),
  ]);
  assert.equal(JSON.parse(answer.text)['subsonic-response'].error.code, 40);
});

test('form bodies over 64 KB are refused with 413', async () => {
  const big = Buffer.from(`f=json&x=${'a'.repeat(70 * 1024)}`);
  const answer = await post('u=alice&p=sesame', big);
  assert.equal(answer.status, 413);
  const small = await post('', Buffer.from('u=alice&p=sesame&f=json'));
  assert.equal(JSON.parse(small.text)['subsonic-response'].status, 'ok');
});
