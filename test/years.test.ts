/**
 * The year a playlist's `years` and `eras` are checked against is the year the song first
 * came out. ListenBrainz reports it with a recording's metadata; a lane that names only the
 * recording (a peer's month, a generated playlist) gets it when its candidates are hydrated.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { candidateYears, type Candidate } from '../src/discovery/candidates.ts';
import { confirmYears, hydrate, type GatherContext } from '../src/discovery/sources.ts';
import type { LbRecordingMetadata } from '../src/sources/listenbrainz-types.ts';

const MBID = '2e9a1a6b-7f0a-4d35-9e4b-6d1c1f0b9a01';
// Shaped as ListenBrainz answers: the release it names is a later compilation.
const METADATA = {
  [MBID]: {
    artist: { name: 'Andy Gibb' },
    recording: { name: 'I Just Want to Be Your Everything', first_release_date: '1977-04-01' },
    release: { name: 'The Very Best of Andy Gibb', year: 2008 },
    tag: { recording: [{ tag: 'pop', count: 4, genre_mbid: 'x' }] },
  },
} as unknown as LbRecordingMetadata;

function context(): GatherContext {
  return {
    lb: {
      recordingMetadata: () => Promise.resolve(METADATA),
      artistMetadata: () => Promise.resolve([]),
    } as unknown as GatherContext['lb'],
    mb: {} as GatherContext['mb'],
    user: 'listener',
    library: null,
    warnings: [],
  };
}

test('hydrating a candidate keeps the first-release year ListenBrainz reports', async () => {
  const peer: Candidate = {
    artist: 'Andy Gibb',
    title: 'I Just Want to Be Your Everything',
    album: null,
    recordingMbid: MBID,
    isrcs: [],
    urlRels: [],
    year: null,
    source: 'peer-1',
  };
  const [hydrated] = await hydrate(context(), [peer]);
  assert.equal(hydrated?.firstReleaseYear, 1977);
  // So the year is known to be the song's, not "at most" a reissue's.
  assert.deepEqual(candidateYears(hydrated as Candidate, [2008]), {
    confirmed: 1977,
    bound: 1977,
    source: 'first release',
  });
});

test('a candidate for a playlist with years or eras is dated by its first release', async () => {
  // A 1985 pop single that ListenBrainz knows only from a 2015 compilation: no claim hangs on
  // its year, so without `yearMatters` it is not asked about and would pass "from 2000".
  const single = (): Candidate => ({
    artist: 'a-ha',
    title: 'Take On Me',
    album: 'Hits',
    recordingMbid: MBID,
    isrcs: [],
    urlRels: [],
    tags: { recording: [{ tag: 'synth-pop', count: 5, genre_mbid: 'g' }] },
    year: 2015,
    source: 'peer-1',
  });
  const asked: string[][] = [];
  const ctx = (yearMatters?: GatherContext['yearMatters']): GatherContext => ({
    ...context(),
    firstReleaseYears: async (mbids) => {
      asked.push(mbids);
      return new Map(mbids.map((mbid) => [mbid, 1985]));
    },
    ...(yearMatters ? { yearMatters } : {}),
  });
  const plain = single();
  assert.equal(await confirmYears(ctx(), [plain]), 0);
  assert.equal(plain.firstReleaseYear, undefined);
  const bound = single();
  assert.equal(
    await confirmYears(
      ctx(() => true),
      [bound],
    ),
    1,
  );
  assert.deepEqual(asked, [[MBID]]);
  assert.equal(bound.firstReleaseYear, 1985);
});
