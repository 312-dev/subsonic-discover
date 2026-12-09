/**
 * Tracks found through an artist (similar artists, library corners) without a recording MBID
 * are bucketed by that artist's curated tags, not by the store's catch-all genre.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { candidateBucket, type Candidate } from '../src/discovery/candidates.ts';
import { hydrate, tracksForArtists, type GatherContext } from '../src/discovery/sources.ts';
import { HttpError } from '../src/http.ts';
import type { LbArtistMetadataEntry } from '../src/sources/listenbrainz-types.ts';

/** Real ListenBrainz artist tags, from /1/metadata/artist/?inc=tag. */
const ARTISTS: LbArtistMetadataEntry[] = JSON.parse(
  readFileSync(new URL('./fixtures/lb-artist-tags.json', import.meta.url), 'utf8'),
);

function context(): GatherContext {
  const lb = {
    topRecordingsForArtist: () =>
      Promise.reject(
        new HttpError(401, 'https://api.listenbrainz.org/1/popularity/top-recordings-for-artist/x'),
      ),
    recordingMetadata: () => Promise.resolve({}),
    artistMetadata: (mbids: string[]) =>
      Promise.resolve(ARTISTS.filter((entry) => mbids.includes(entry.artist_mbid))),
  };
  return {
    lb: lb as unknown as GatherContext['lb'],
    mb: {} as GatherContext['mb'],
    user: 'listener',
    library: null,
    warnings: [],
    // The store answers with Apple's genre and no MusicBrainz identifiers.
    storeTopTracks: (artist, limit, source): Promise<Candidate[]> =>
      Promise.resolve(
        Array.from({ length: limit }, (_, index) => ({
          artist,
          title: `${artist} song ${index + 1}`,
          album: null,
          recordingMbid: null,
          isrcs: [],
          urlRels: [],
          genre: 'Alternative',
          year: null,
          source,
        })),
      ),
  };
}

async function bucketsFor(name: string): Promise<Array<string | null>> {
  const artist = ARTISTS.find((entry) => entry.name === name);
  assert.ok(artist, name);
  const ctx = context();
  const found = await tracksForArtists(
    ctx,
    [{ mbid: artist.artist_mbid, name }],
    'library-corners',
    2,
  );
  assert.equal(found.length, 2);
  return (await hydrate(ctx, found)).map((candidate) => candidateBucket(candidate));
}

test("store tracks of a known artist are bucketed by the artist's curated tags", async () => {
  assert.deepEqual(await bucketsFor('The Tallest Man on Earth'), ['Folk', 'Folk']);
  assert.deepEqual(await bucketsFor('The Smiths'), ['Indie', 'Indie']);
});

test("Apple's catch-all genre decides only when the artist has no curated genre", async () => {
  // Horse Feathers has no curated genre on ListenBrainz, so the store genre is all there is.
  assert.deepEqual(await bucketsFor('Horse Feathers'), ['Rock', 'Rock']);
});
