/**
 * The Deezer discovery lanes: seeds found by name (a credit finds none), radio tracks near the
 * user's artists, top tracks of related artists new to them, each with its ISRC and the seed
 * that led to it; and the client's rate window and its wait on Deezer's quota answer.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { deezerLanes, RADIO_TRACKS_PER_SEED } from '../src/discovery/deezer-lane.ts';
import { DeezerClient, type DeezerArtist, type DeezerTrack } from '../src/preview/deezer.ts';

const artist = (id: number, name: string): DeezerArtist => ({ id, name });
const track = (id: number, by: DeezerArtist, title = `Song ${id}`): DeezerTrack => ({
  id,
  title,
  artist: { id: by.id, name: by.name },
  album: { id: id * 10, title: `Album ${id}` },
});

const BB = artist(1, 'Breaking Benjamin');
const STARSET = artist(2, 'STARSET');
const JUSTICE = artist(3, 'Justice');
const KNOWN = artist(4, 'Three Days Grace');
const NEW_A = artist(5, 'Ten Years');
const NEW_B = artist(6, 'Sleep Theory');

function fakeDeezer() {
  const asked: string[] = [];
  return {
    asked,
    client: {
      searchArtist: async (name: string) => {
        asked.push(`search ${name}`);
        // A credit finds the lead artist, whose name is not the credit's.
        return (
          { 'breaking benjamin': [BB], starset: [STARSET], 'justice feat the weeknd': [JUSTICE] }[
            name
          ] ?? []
        );
      },
      relatedArtists: async (id: number) =>
        id === BB.id ? [KNOWN, NEW_A] : id === STARSET.id ? [NEW_B, NEW_A] : [],
      artistRadio: async (id: number) =>
        Array.from({ length: 12 }, (_, i) => track(id * 100 + i, id === BB.id ? BB : STARSET)),
      artistTop: async (id: number, limit: number) =>
        // Sleep Theory's last top track is credited to a band the user knows.
        Array.from({ length: limit }, (_, i) =>
          track(id * 1000 + i, id === NEW_A.id ? NEW_A : i === limit - 1 ? KNOWN : NEW_B),
        ),
      track: async (id: string) => ({
        id: Number(id),
        title: 'full',
        isrc: `ISRC${id}`,
        release_date: '2025-03-01',
      }),
    },
  };
}

test('Deezer lanes: radio of the seeds found by name, related artists new to the user, with ISRC and seed', async () => {
  const fake = fakeDeezer();
  const lanes = await deezerLanes({
    deezer: fake.client,
    seeds: ['breaking benjamin', 'justice feat the weeknd', 'starset'],
    isKnown: (name) => name === 'Three Days Grace',
    artistMbid: (name) => (name === 'Breaking Benjamin' ? 'bb-mbid' : null),
  });
  assert.deepEqual(lanes.seeds, ['Breaking Benjamin', 'STARSET'], 'the credit found no artist');
  assert.equal(lanes.radio.length, 2 * RADIO_TRACKS_PER_SEED);
  // Seeds take turns.
  assert.deepEqual(
    lanes.radio.slice(0, 3).map((c) => c.artist),
    ['Breaking Benjamin', 'STARSET', 'Breaking Benjamin'],
  );
  const first = lanes.radio[0];
  assert.deepEqual(
    {
      isrcs: first?.isrcs,
      url: first?.urlRels[0]?.url,
      via: first?.via,
      mbid: first?.artistMbid,
      year: first?.year,
      source: first?.source,
    },
    {
      isrcs: ['ISRC100'],
      url: 'https://www.deezer.com/track/100',
      via: 'Breaking Benjamin',
      mbid: 'bb-mbid',
      year: 2025,
      source: 'deezer-radio',
    },
  );
  // A known related artist is left out; one related to two seeds is taken once.
  assert.deepEqual([...new Set(lanes.related.map((c) => c.artist))], ['Ten Years', 'Sleep Theory']);
  assert.deepEqual(
    [...new Set(lanes.related.map((c) => `${c.artist} via ${c.via}`))],
    ['Ten Years via Breaking Benjamin', 'Sleep Theory via STARSET'],
  );
  assert.ok(lanes.related.every((c) => c.source === 'deezer-related'));
  // The known band's song among a related artist's top tracks is left out.
  assert.equal(lanes.related.length, 5);
});

/** A local Deezer that answers the quota error to the first `quota` requests. */
async function server(quota: number): Promise<{ api: string; times: number[]; close: () => void }> {
  const times: number[] = [];
  const http: Server = createServer((_req, res) => {
    times.push(Date.now());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        times.length <= quota
          ? { error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 } }
          : { id: 7, title: 'Song' },
      ),
    );
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return { api: `http://127.0.0.1:${port}`, times, close: () => http.close() };
}

test('the Deezer client keeps to its rate window and waits out a quota answer', async () => {
  const local = await server(0);
  try {
    const client = new DeezerClient({ api: local.api, rateLimit: 3, windowMs: 300 });
    // Timed from the start: the first request may reach the server late under load, but the
    // fourth cannot be sent until a window after the first was.
    const started = Date.now();
    await Promise.all(Array.from({ length: 4 }, () => client.track('7')));
    const fourth = local.times[3] as number;
    assert.ok(fourth - started >= 299, 'the fourth waited for the window');
  } finally {
    local.close();
  }
  const quota = await server(1);
  try {
    const client = new DeezerClient({ api: quota.api, rateLimit: 10, windowMs: 50 });
    assert.equal((await client.track('7'))?.title, 'Song', 'asked again after a window');
    assert.equal(quota.times.length, 2);
    // A lookup for a waiting listener does not wait.
    const quick = await server(1);
    try {
      const listener = new DeezerClient({ api: quick.api, rateLimit: 10, windowMs: 50 });
      assert.equal(await listener.track('7', 1000), null);
    } finally {
      quick.close();
    }
  } finally {
    quota.close();
  }
});
