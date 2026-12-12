import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import { HttpError, retryTimings } from '../src/http.ts';
import { MusicBrainzClient } from '../src/sources/musicbrainz.ts';

retryTimings.serverErrorBackoffMs = [5, 10, 15];

let server: Server;
let api = '';
/** Server errors still to send before the next request is answered. */
let failures = 0;
let requests = 0;

before(async () => {
  server = createServer((_request, response) => {
    requests += 1;
    if (failures > 0) {
      failures -= 1;
      response.writeHead(503).end('busy');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ 'first-release-date': '1975-03-01' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

test('a run of 503 answers is waited out and the lookup then succeeds', async () => {
  failures = 3;
  requests = 0;
  const client = new MusicBrainzClient({ api, intervalMs: 1 });
  assert.equal(await client.firstReleaseYear('00000000-0000-0000-0000-000000000000'), 1975);
  assert.equal(requests, 4);
});

test('a server that stays busy past every wait fails the lookup', async () => {
  failures = 10;
  requests = 0;
  const client = new MusicBrainzClient({ api, intervalMs: 1 });
  await assert.rejects(
    client.firstReleaseYear('00000000-0000-0000-0000-000000000000'),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.equal(requests, 4);
});
