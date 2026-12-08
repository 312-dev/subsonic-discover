import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import type { Track } from '../src/catalog/types.ts';
import { setLogSink } from '../src/log.ts';
import { relayStream } from '../src/subsonic/stream.ts';
import { HostAllowlist } from '../src/upstream.ts';

setLogSink(() => undefined);

const SIZE = 200_000;
const audio = Buffer.alloc(SIZE);
for (let index = 0; index < SIZE; index += 1) {
  audio[index] = index % 251;
}

let upstream: Server;
let relay: Server;
let upstreamBase = '';
let relayBase = '';
let upstreamClosedEarly = 0;
let upstreamRequests: Array<{ path: string; range?: string }> = [];
let track: Track;
let refreshed = 0;

before(async () => {
  upstream = createServer((req, res) => {
    upstreamRequests.push({ path: req.url ?? '', range: req.headers.range });
    if (req.url === '/redirect-ok.m4a') {
      res.writeHead(302, { Location: '/ok.m4a' });
      res.end();
      return;
    }
    if (req.url === '/redirect-away.m4a') {
      // localhost is the same server, but not a host the relay is allowed to reach.
      res.writeHead(302, { Location: upstreamBase.replace('127.0.0.1', 'localhost') + '/ok.m4a' });
      res.end();
      return;
    }
    if (req.url === '/silent.m4a') {
      return; // accepts the connection, never answers
    }
    if (req.url === '/expired.m4a') {
      res.writeHead(403);
      res.end();
      return;
    }
    res.on('close', () => {
      if (!res.writableFinished) {
        upstreamClosedEarly += 1;
      }
    });
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : SIZE - 1;
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'audio/x-m4a',
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${SIZE}` } : {}),
      'X-Upstream-Secret': 'not passed',
    });
    let offset = start;
    const pump = () => {
      if (res.destroyed) {
        return;
      }
      const next = Math.min(end + 1, offset + 4096);
      const ok = res.write(audio.subarray(offset, next));
      offset = next;
      if (offset > end) {
        res.end();
      } else if (ok) {
        setTimeout(pump, 2);
      } else {
        res.once('drain', pump);
      }
    };
    pump();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  track = {
    id: 'tr-1',
    provider: 'itunes',
    providerTrackId: '1',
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
    previewUrl: `${upstreamBase}/ok.m4a`,
    artworkUrl: null,
    storefront: 'us',
    matchKey: 'a|t',
    source: null,
    createdAt: 0,
  };

  relay = createServer((req, res) => {
    const firstByteMs = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('firstByteMs'));
    void relayStream(track, req, res, {
      hosts: new HostAllowlist([new URL(upstreamBase).host]),
      ...(firstByteMs ? { firstByteMs } : {}),
      refreshUrl: async () => {
        refreshed += 1;
        return `${upstreamBase}/ok.m4a`;
      },
      saveUrl: () => undefined,
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', () => resolve()));
  relayBase = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => relay.close(() => resolve()));
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

test('a full request relays status 200, the passed headers and every byte', async () => {
  upstreamRequests = [];
  const response = await fetch(`${relayBase}/rest/stream`);
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200);
  // Apple's audio/x-m4a is reported as audio/mp4, matching the song's contentType.
  assert.equal(response.headers.get('content-type'), 'audio/mp4');
  assert.equal(response.headers.get('content-length'), String(SIZE));
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-upstream-secret'), null);
  assert.ok(body.equals(audio));
  assert.equal(upstreamRequests[0]?.range, undefined);
});

test('a Range request is forwarded and answered with 206 and Content-Range', async () => {
  upstreamRequests = [];
  const response = await fetch(`${relayBase}/rest/stream`, {
    headers: { Range: 'bytes=1000-1999' },
  });
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), `bytes 1000-1999/${SIZE}`);
  assert.equal(response.headers.get('content-length'), '1000');
  assert.ok(body.equals(audio.subarray(1000, 2000)));
  assert.equal(upstreamRequests[0]?.range, 'bytes=1000-1999');
});

test('a client that disconnects mid-stream closes the upstream request', async () => {
  upstreamClosedEarly = 0;
  await new Promise<void>((resolve, reject) => {
    const req = httpRequest(`${relayBase}/rest/stream`, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', (error: NodeJS.ErrnoException) =>
      error.code === 'ECONNRESET' ? resolve() : reject(error),
    );
    req.end();
  });
  for (let wait = 0; wait < 50 && upstreamClosedEarly === 0; wait += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(upstreamClosedEarly, 1);
});

test('an expired preview URL is re-resolved once and the request retried', async () => {
  upstreamRequests = [];
  refreshed = 0;
  track.previewUrl = `${upstreamBase}/expired.m4a`;
  const response = await fetch(`${relayBase}/rest/stream`, { headers: { Range: 'bytes=0-9' } });
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 206);
  assert.equal(body.length, 10);
  assert.equal(refreshed, 1);
  assert.deepEqual(
    upstreamRequests.map((entry) => entry.path),
    ['/expired.m4a', '/ok.m4a'],
  );
  assert.equal(track.previewUrl, `${upstreamBase}/ok.m4a`);
});

test('an upstream that never answers is given up on with 504', async () => {
  track.previewUrl = `${upstreamBase}/silent.m4a`;
  const started = Date.now();
  const response = await fetch(`${relayBase}/rest/stream?firstByteMs=300`);
  assert.equal(response.status, 504);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  track.previewUrl = `${upstreamBase}/ok.m4a`;
});

test('redirects are followed only to allowed hosts, and other hosts are never contacted', async () => {
  upstreamRequests = [];
  track.previewUrl = `${upstreamBase}/redirect-ok.m4a`;
  const followed = await fetch(`${relayBase}/rest/stream`);
  assert.equal(followed.status, 200);
  assert.equal((await followed.arrayBuffer()).byteLength, SIZE);
  assert.deepEqual(
    upstreamRequests.map((entry) => entry.path),
    ['/redirect-ok.m4a', '/ok.m4a'],
  );

  upstreamRequests = [];
  track.previewUrl = `${upstreamBase}/redirect-away.m4a`;
  const away = await fetch(`${relayBase}/rest/stream`);
  assert.equal(away.status, 502);
  await away.arrayBuffer();
  assert.deepEqual(
    upstreamRequests.map((entry) => entry.path),
    ['/redirect-away.m4a'],
  );

  upstreamRequests = [];
  track.previewUrl = upstreamBase.replace('127.0.0.1', 'localhost') + '/ok.m4a';
  const direct = await fetch(`${relayBase}/rest/stream`);
  assert.equal(direct.status, 502);
  await direct.arrayBuffer();
  assert.equal(upstreamRequests.length, 0);
  track.previewUrl = `${upstreamBase}/ok.m4a`;
});
