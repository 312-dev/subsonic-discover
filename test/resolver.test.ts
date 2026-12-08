import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import type { Track } from '../src/catalog/types.ts';
import { openDb } from '../src/db.ts';
import { setLogSink } from '../src/log.ts';
import { ItunesClient } from '../src/preview/itunes.ts';
import { PreviewResolver } from '../src/preview/resolver.ts';

setLogSink(() => undefined);

let server: Server;
let api = '';
let lookups = 0;
let hang = false;

before(async () => {
  server = createServer((req, res) => {
    if (hang) {
      return; // never answers
    }
    lookups += 1;
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(
      JSON.stringify({
        results: [
          { wrapperType: 'track', kind: 'song', trackId: 1, previewUrl: 'https://x.test/p.m4a' },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
});

const track = { provider: 'itunes', providerTrackId: '1', storefront: 'us' } as Track;

function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms).unref(),
    ),
  ]);
}

test('playback re-resolution skips the refresh rate limiter', async () => {
  // One request a minute: the burst is spent by three lookups, the fourth would wait a minute.
  const itunes = new ItunesClient({ api, ratePerMinute: 1 });
  const resolver = new PreviewResolver(openDb(':memory:'), itunes, null, {
    country: 'us',
    deezer: false,
    hitTtlDays: 1,
    missTtlDays: 1,
  });
  for (let index = 0; index < 3; index += 1) {
    await itunes.lookup(['1'], 'us');
  }
  const url = await within(2000, resolver.refreshPreviewUrl(track));
  assert.equal(url, 'https://x.test/p.m4a');
});

test('playback re-resolution gives up after its deadline', async () => {
  hang = true;
  const itunes = new ItunesClient({ api, ratePerMinute: 600 });
  const resolver = new PreviewResolver(openDb(':memory:'), itunes, null, {
    country: 'us',
    deezer: false,
    hitTtlDays: 1,
    missTtlDays: 1,
  });
  const started = Date.now();
  const url = await within(8000, resolver.refreshPreviewUrl(track, 500));
  assert.equal(url, null);
  assert.ok(Date.now() - started < 2000);
  hang = false;
});
