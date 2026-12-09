/**
 * A new release named as a version ("Dogs (early version rough mix)") must be matched to that
 * version in the store or dropped, never to the original under the same name. Recorded iTunes
 * search answers from 2026-12-09; the store did not carry the three versions then.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import type { Candidate } from '../src/discovery/candidates.ts';
import { openDb } from '../src/db.ts';
import { setLogSink } from '../src/log.ts';
import { ItunesClient } from '../src/preview/itunes.ts';
import { pickHit } from '../src/preview/match.ts';
import { PreviewResolver } from '../src/preview/resolver.ts';

setLogSink(() => undefined);

type Item = { artistName: string; trackName: string; collectionName?: string };
const SEARCHES = JSON.parse(
  readFileSync(new URL('./fixtures/itunes-version-searches.json', import.meta.url), 'utf8'),
) as Record<string, Item[]>;
const hits = (search: string) =>
  (SEARCHES[search] ?? []).map((item) => ({
    artist: item.artistName,
    title: item.trackName,
    album: item.collectionName ?? '',
  }));

test('a version asked for exactly must be that version', () => {
  const dogs = {
    artist: 'Pink Floyd',
    title: 'Dogs (early version rough mix)',
    exactVersion: true,
  };
  assert.equal(pickHit(hits('Pink Floyd Dogs'), dogs), null);
  assert.equal(
    pickHit(hits('Alesso & Shreya Ghoshal Jiyara'), {
      artist: 'Alesso & Shreya Ghoshal',
      title: 'Jiyara (extended mix)',
      exactVersion: true,
    }),
    null,
  );
  assert.equal(
    pickHit(hits('Madonna School Afterhours Mix'), {
      artist: 'Madonna',
      title: 'School (Afterhours Mix)',
      exactVersion: true,
    }),
    null,
  );
  // The store's own spelling of the same version is accepted.
  assert.equal(
    pickHit(hits('Pink Floyd Dogs early version rough mix'), {
      artist: 'Pink Floyd',
      title: 'Shine On You Crazy Diamond (early instrumental version rough mix)',
      exactVersion: true,
    })?.title,
    'Shine On You Crazy Diamond (Early Instrumental Version, Rough Mix)',
  );
  // A featured artist in brackets is a credit, not a version.
  assert.equal(
    pickHit([{ artist: 'Alesso', title: 'Jiyara', album: 'Jiyara - Single' }], {
      artist: 'Alesso',
      title: 'Jiyara (feat. Shreya Ghoshal)',
      exactVersion: true,
    })?.title,
    'Jiyara',
  );
  // Without the flag the plain recording is still an acceptable stand-in, as before.
  assert.equal(
    pickHit(hits('Pink Floyd Dogs'), { ...dogs, exactVersion: false })?.album,
    'Animals',
  );
});

let server: Server;
let api = '';
const terms: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    const term = new URL(req.url ?? '/', 'http://x').searchParams.get('term') ?? '';
    terms.push(term);
    const results = term.toLowerCase().includes('rough mix')
      ? SEARCHES['Pink Floyd Dogs early version rough mix']
      : SEARCHES['Pink Floyd Dogs'];
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(JSON.stringify({ results }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
});

const candidate = (title: string, source: string, exactVersion?: boolean): Candidate => ({
  artist: 'Pink Floyd',
  title,
  album: null,
  recordingMbid: null,
  isrcs: [],
  urlRels: [],
  year: 2026,
  source,
  ...(exactVersion ? { exactVersion } : {}),
});

test('a new release in a named version is dropped when the store has only the original', async () => {
  const resolver = new PreviewResolver(
    openDb(':memory:'),
    new ItunesClient({ api, ratePerMinute: 600 }),
    null,
    { country: 'us', deezer: false, hitTtlDays: 1, missTtlDays: 1 },
  );
  // The original is found and cached first, as another lane would.
  const original = await resolver.resolve(candidate('Dogs', 'recommendations'));
  assert.equal(original?.album, 'Animals');
  // The new version neither reuses that cached original nor settles for it in the search.
  const version = await resolver.resolve(
    candidate('Dogs (early version rough mix)', 'new-releases', true),
  );
  assert.equal(version, null);
  assert.ok(
    terms.some((term) => /early version rough mix/i.test(term)),
    terms.join(' / '),
  );
});
