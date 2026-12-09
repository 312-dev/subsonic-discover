/**
 * How deep each candidate lane reaches: sized from the slots the playlist definitions ask
 * for, within what each ListenBrainz endpoint returns in one request, and overridable.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { gatherCandidates, laneDepth, type GatherContext } from '../src/discovery/sources.ts';

test('lane depth grows with the slots asked for, within what each endpoint returns', () => {
  // Discover Weekly 30 and four genre playlists of 20: the old fixed depths.
  assert.deepEqual(laneDepth(110), {
    recommendations: 550,
    peers: 11,
    peerTracks: 55,
    similaritySeeds: 5,
  });
  // Seven genre playlists of 20 besides Discover Weekly.
  assert.deepEqual(laneDepth(170), {
    recommendations: 850,
    peers: 17,
    peerTracks: 85,
    similaritySeeds: 6,
  });
  // ListenBrainz returns at most 1,000 recommendations and 25 similar users.
  assert.deepEqual(laneDepth(5000), {
    recommendations: 1000,
    peers: 25,
    peerTracks: 200,
    similaritySeeds: 10,
  });
  assert.deepEqual(laneDepth(10), {
    recommendations: 200,
    peers: 8,
    peerTracks: 50,
    similaritySeeds: 5,
  });
  // A setting overrides the derived value.
  assert.equal(laneDepth(170, { recommendations: 300 }).recommendations, 300);
});

test('gathering asks each lane for its depth', async () => {
  const calls: Array<[string, unknown[]]> = [];
  const lb = new Proxy(
    {},
    {
      get:
        (_, name) =>
        async (...args: unknown[]) => {
          calls.push([String(name), args]);
          return name === 'similarUsers'
            ? Array.from({ length: 25 }, (_, i) => ({
                user_name: `peer${i}`,
                similarity: 1 - i / 100,
              }))
            : name === 'recordingMetadata'
              ? {}
              : [];
        },
    },
  );
  const ctx = {
    lb,
    mb: { releaseTracks: async () => [] },
    user: 'listener',
    library: null,
    warnings: [],
    depth: laneDepth(170),
  } as unknown as GatherContext;
  await gatherCandidates(ctx);
  const args = (name: string) => calls.filter(([method]) => method === name).map(([, a]) => a);
  assert.deepEqual(args('recommendations'), [['listener', 850]]);
  const peers = args('topRecordings').filter(([user]) => String(user).startsWith('peer'));
  assert.equal(peers.length, 17);
  assert.ok(peers.every(([, , count]) => count === 85));
});
