import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import type { Track } from '../src/catalog/types.ts';
import { openDb } from '../src/db.ts';
import { setLogSink } from '../src/log.ts';
import type { DeezerClient } from '../src/preview/deezer.ts';
import { ItunesClient } from '../src/preview/itunes.ts';
import { PreviewResolver } from '../src/preview/resolver.ts';

setLogSink(() => undefined);

let server: Server;
let api = '';
let hang = false;

before(async () => {
  server = createServer((req, res) => {
    if (hang) {
      return; // never answers
    }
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

test('with the Deezer fallback on, a candidate known only by its Deezer link skips iTunes', async () => {
  let itunesCalls = 0;
  const itunes = {
    lookup: async () => {
      itunesCalls += 1;
      return [];
    },
    search: async () => {
      itunesCalls += 1;
      return [];
    },
  } as unknown as ItunesClient;
  const deezer = {
    track: async (id: string) => ({
      id: Number(id),
      title: 'Debut',
      preview: 'https://cdn.example.invalid/p.mp3',
      artist: { id: 1, name: 'New Rapper' },
    }),
    search: async () => [],
  } as unknown as DeezerClient;
  const resolver = new PreviewResolver(openDb(':memory:'), itunes, deezer, {
    country: 'us',
    deezer: true,
    hitTtlDays: 1,
    missTtlDays: 1,
  });
  const found = await resolver.resolve({
    artist: 'New Rapper',
    title: 'Debut',
    album: null,
    recordingMbid: null,
    isrcs: [],
    urlRels: [{ type: 'deezer', url: 'https://www.deezer.com/track/42' }],
    year: 2024,
    source: 'bank-era-playlists',
  });
  assert.equal(found?.id, 'dz-42');
  assert.equal(itunesCalls, 0);
});

test('a served track carries the first-release year, not the store album date', async () => {
  // Montrose "Bad Motor Scooter" is banked with its first release (1973, recorded from
  // musicbrainz.org), and Deezer lists it on the 2009 remaster album, the year served before.
  const itunes = {
    lookup: async () => [],
    search: async () => [],
  } as unknown as ItunesClient;
  const deezer = {
    track: async (id: string) => ({
      id: Number(id),
      title: 'Bad Motor Scooter',
      preview: 'https://cdn.example.invalid/p.mp3',
      artist: { id: 1, name: 'Montrose' },
      album: { id: 7, title: 'Montrose', release_date: '2009-02-03' },
    }),
    search: async () => [],
  } as unknown as DeezerClient;
  const resolver = new PreviewResolver(openDb(':memory:'), itunes, deezer, {
    country: 'us',
    deezer: true,
    hitTtlDays: 1,
    missTtlDays: 1,
  });
  const candidate = {
    artist: 'Montrose',
    title: 'Bad Motor Scooter',
    album: 'Montrose',
    recordingMbid: '614ba805-6cb1-4fa4-af1f-e6a39ee3a9c0',
    isrcs: ['USWB10902595', 'USWB19901468'],
    urlRels: [{ type: 'deezer', url: 'https://www.deezer.com/track/3822195' }],
    year: 1973,
    firstReleaseYear: 1973,
    source: 'bank-ai-propose',
  };
  assert.equal((await resolver.resolve(candidate))?.year, 1973);
  // The cache keeps the store's own date: it is a separate piece of year evidence.
  assert.equal(resolver.cachedYear(candidate), 2009);
  // Without a first-release year the store's date is all there is.
  const unknown = { ...candidate, firstReleaseYear: null, year: null };
  assert.equal((await resolver.resolve(unknown))?.year, 2009);
});

test('an original-wanted lookup takes the earliest dated match of a wider search, cached apart', async () => {
  // As the store answered for Jerry Lee Lewis, 2026-12-17: the 1989 film soundtrack's remake
  // first, a re-recording, and the Sun original from 1957.
  const song = (
    trackId: number,
    trackName: string,
    collectionName: string,
    releaseDate: string,
  ) => ({
    wrapperType: 'track',
    kind: 'song',
    trackId,
    artistName: 'Jerry Lee Lewis',
    trackName,
    collectionName,
    releaseDate,
    previewUrl: `https://x.test/${trackId}.m4a`,
  });
  const limits: Array<number | undefined> = [];
  const itunes = {
    lookup: async () => [],
    search: async (_term: string, _country: string, limit?: number) => {
      limits.push(limit);
      return [
        song(1, 'Great Balls of Fire', 'Great Balls of Fire! (Soundtrack)', '1989-01-01T08:00:00Z'),
        song(2, 'Great Balls of Fire (Re-Record)', 'Good Golly Miss Molly', '1957-01-01T08:00:00Z'),
        song(3, 'Great Balls Of Fire', "Jerry Lee's Greatest", '1957-01-01T08:00:00Z'),
        song(4, 'Great Balls of Fire', 'Stand By Me (Soundtrack)', '1957-11-03T08:00:00Z'),
      ];
    },
  } as unknown as ItunesClient;
  const resolver = new PreviewResolver(openDb(':memory:'), itunes, null, {
    country: 'us',
    deezer: false,
    hitTtlDays: 1,
    missTtlDays: 1,
  });
  const candidate = {
    artist: 'Jerry Lee Lewis',
    title: 'Great Balls of Fire',
    album: null,
    recordingMbid: null,
    isrcs: [],
    urlRels: [],
    year: 1957,
    source: 'test',
  };
  // Any other playlist takes the store's best match, as before.
  assert.equal((await resolver.resolve(candidate))?.id, 'tr-1');
  assert.equal((await resolver.resolve({ ...candidate, original: true }))?.id, 'tr-3');
  assert.deepEqual(limits, [undefined, 25]);
});
