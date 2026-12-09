/**
 * A genre that hangs on a year (a claim such as "hard rock before 1990") is decided with the
 * year the song first came out. Only candidates whose bucket the year could change are asked
 * about, and a year that stays unknown leaves the claim unapplied.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { candidateBucket, type Candidate } from '../src/discovery/candidates.ts';
import type { TagScopes } from '../src/discovery/genre.ts';
import { confirmYears, type GatherContext } from '../src/discovery/sources.ts';

const REAL = JSON.parse(
  readFileSync(new URL('./fixtures/lb-genre-tags.json', import.meta.url), 'utf8'),
) as Record<string, { artist: string; title: string; tags: TagScopes }>;

/** First-release years as MusicBrainz reports them for these recordings. */
const FIRST_RELEASE: Record<string, number | null> = {
  'eaaf5c69-b3f5-494f-bdb5-5bf0510a5cfc': 1976, // Hall & Oates, "Rich Girl"
  '57151267-3479-4173-96d2-01761c0761b8': 1976, // Andrew Gold, "Lonely Boy"
  'eb686af1-889a-4065-90b8-fec847e87a5e': 1982, // Michael McDonald, "I Keep Forgettin'"
  'd111a0a8-02bc-4e50-8f83-c36862eb48f1': 2026, // Queen, "Takes 4 & 9", an outtake first out in 2026
};

function candidate(mbid: string, year: number | null): Candidate {
  const real = REAL[mbid];
  assert.ok(real, mbid);
  return {
    artist: real.artist,
    title: real.title,
    album: null,
    recordingMbid: mbid,
    isrcs: [],
    urlRels: [],
    tags: real.tags,
    year,
    source: 'test',
  };
}

test('only candidates whose genre hangs on an unsure year are asked about, then placed by it', async () => {
  const asked: string[] = [];
  const ctx = {
    firstReleaseYears: async (mbids: string[]) => {
      asked.push(...mbids);
      return new Map(mbids.map((mbid) => [mbid, FIRST_RELEASE[mbid] ?? null]));
    },
  } as unknown as GatherContext;
  const reissued = [
    candidate('eaaf5c69-b3f5-494f-bdb5-5bf0510a5cfc', 1990),
    candidate('57151267-3479-4173-96d2-01761c0761b8', 1996),
    candidate('eb686af1-889a-4065-90b8-fec847e87a5e', 1990),
  ];
  const outtake = candidate('d111a0a8-02bc-4e50-8f83-c36862eb48f1', 2026);
  // A year that already settles it, and a record whose genre no year changes.
  const settled = { ...candidate('5458bd09-7cc8-4e88-a211-a6793dc543aa', 1975) };
  const yearless = candidate('716f0fa1-c526-4995-a8ad-ff57c44bf9b1', 2016);
  for (const c of reissued) {
    assert.equal(candidateBucket(c), 'Pop', `${c.artist} before`);
  }
  const confirmed = await confirmYears(ctx, [...reissued, outtake, settled, yearless]);
  assert.deepEqual(
    asked.sort(),
    [...reissued.map((c) => c.recordingMbid), outtake.recordingMbid].sort(),
  );
  assert.equal(confirmed, 4);
  for (const c of reissued) {
    assert.equal(candidateBucket(c), 'Classic Rock', `${c.artist} after`);
  }
  assert.equal(candidateBucket(outtake), 'Hard Rock');
  assert.equal(candidateBucket(settled), 'Classic Rock');
});

test('a year that cannot be established leaves the claim unapplied', async () => {
  const ctx = {
    firstReleaseYears: async (mbids: string[]) => new Map(mbids.map((mbid) => [mbid, null])),
  } as unknown as GatherContext;
  const unknown = candidate('eaaf5c69-b3f5-494f-bdb5-5bf0510a5cfc', 1990);
  await confirmYears(ctx, [unknown]);
  assert.equal(unknown.firstReleaseYear ?? null, null);
  assert.equal(candidateBucket(unknown), 'Pop');
});
