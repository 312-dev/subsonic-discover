/**
 * Each genre playlist has lanes seeded from the user's own listening in that genre: similar
 * recordings to their top recordings in it, then similar artists' tracks, and ListenBrainz tag
 * radio last, the least personal. Recorded fixtures: the recordings' tags and a ListenBrainz
 * labs similar-recordings answer.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { TagScopes } from '../src/discovery/genre.ts';
import { expandGenre, recordingSeedsByGenre, type UserGenres } from '../src/discovery/genres.ts';
import type { GatherContext } from '../src/discovery/sources.ts';
import type { LbRecordingMetadata, LbRecordingStat } from '../src/sources/listenbrainz-types.ts';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const TAGS = fixture('lb-genre-tags.json') as Record<
  string,
  { artist: string; title: string; tags: TagScopes }
>;
const SIMILAR = fixture('lb-similar-rnb.json') as {
  similar: Array<{ recording_mbid: string }>;
  metadata: LbRecordingMetadata;
};

const MARVIN = '3a26643d-5854-477b-a175-ab675535d732';
const OTIS = 'b14c5f92-8bcf-4764-8021-f5aa4ab42268';
const EWF = '028ca5bd-0f8e-474c-8a78-0b34675ee077';
const BRUNO = '716f0fa1-c526-4995-a8ad-ff57c44bf9b1';

/** The user's top recordings: real recordings, listen counts chosen for the test. */
const top = (mbid: string, listens: number): LbRecordingStat => ({
  artist_name: TAGS[mbid]?.artist ?? '',
  track_name: TAGS[mbid]?.title ?? '',
  recording_mbid: mbid,
  release_name: null,
  release_mbid: null,
  caa_id: null,
  caa_release_mbid: null,
  listen_count: listens,
});
const metadataOf = (mbids: string[]): LbRecordingMetadata =>
  Object.fromEntries(
    mbids.map((mbid) => [
      mbid,
      {
        recording: { name: TAGS[mbid]?.title },
        artist: { name: TAGS[mbid]?.artist },
        tag: TAGS[mbid]?.tags,
      },
    ]),
  ) as unknown as LbRecordingMetadata;

test("a genre's seeds are the user's most played recordings in it", () => {
  const stats = [top(BRUNO, 50), top(OTIS, 12), top(EWF, 30), top(MARVIN, 20)];
  const seeds = recordingSeedsByGenre(
    stats,
    metadataOf(stats.map((s) => s.recording_mbid as string)),
  );
  assert.deepEqual(seeds.get('R&B and Soul'), [EWF, MARVIN, OTIS]);
  assert.deepEqual(seeds.get('Pop'), [BRUNO]);
});

function context(calls: string[]): GatherContext {
  const lb = {
    similarRecordings: async (seeds: string[]) => {
      calls.push(`similarRecordings ${seeds.length}`);
      return SIMILAR.similar;
    },
    recordingMetadata: async () => SIMILAR.metadata,
    similarArtists: async () => {
      calls.push('similarArtists');
      return [];
    },
    tagRadio: async () => {
      calls.push('tagRadio');
      return [];
    },
  };
  return { lb, mb: {}, user: 'listener', library: null, warnings: [] } as unknown as GatherContext;
}

const genres: UserGenres = {
  ranked: [{ bucket: 'R&B and Soul', weight: 1 }],
  seeds: new Map([['R&B and Soul', [{ mbid: 'a', name: 'Somebody' }]]]),
  fineTags: new Map([['R&B and Soul', ['soul']]]),
  recordingSeeds: new Map([['R&B and Soul', [MARVIN, OTIS]]]),
};

test('the genre recordings lane comes first, then similar artists, then tag radio', async () => {
  const calls: string[] = [];
  const found = await expandGenre(context(calls), genres, 'R&B and Soul');
  assert.deepEqual(calls, ['similarRecordings 2', 'similarArtists', 'tagRadio']);
  const personal = found.filter(
    (candidate) => candidate.source === 'genre-recordings:R&B and Soul',
  );
  assert.ok(personal.length >= 8, `${personal.length} similar recordings kept`);
  assert.equal(found[0]?.source, 'genre-recordings:R&B and Soul');
  assert.ok(personal.some((candidate) => candidate.artist === 'Aretha Franklin'));
});

test('tag radio can be turned off, and the number of seeds set, per playlist', async () => {
  const calls: string[] = [];
  await expandGenre(context(calls), genres, 'R&B and Soul', { seeds: 1, tagRadio: false });
  assert.deepEqual(calls, ['similarRecordings 1', 'similarArtists']);
});
