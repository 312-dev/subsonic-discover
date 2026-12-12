/**
 * Two tracks that reached a live Release Radar and should not have, replayed from the
 * MusicBrainz answers recorded for them (test/fixtures/mb-release-radar-leaks.json; the
 * `confidence` listen counts are placeholders, the rest is MusicBrainz's):
 *
 * - Hozier & Jessie Buckley, "Fairytale of New York" (single, 2026-11-13). The recording and
 *   its release group carry no MusicBrainz genre, ListenBrainz had no metadata for it yet, and
 *   Apple files the single as "Folk", so neither holiday check saw it. Only the song, the
 *   MusicBrainz work, is filed as "christmas music".
 * - J.J. Cale & Eric Clapton, "Roll On" (single, 2026-09-11). MusicBrainz files it as a new
 *   recording first released that day, so the check for a recording first released before the
 *   window passes it; J.J. Cale's own recordings of the song go back to 2003.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  newReleaseCandidates,
  workScreen,
  type WorkLookups,
} from '../src/discovery/new-releases.ts';
import type { LbFreshRelease } from '../src/sources/listenbrainz-types.ts';
import type { MbReleaseTrack, MbWorkRecording } from '../src/sources/musicbrainz.ts';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/mb-release-radar-leaks.json', import.meta.url), 'utf8'),
) as {
  releases: LbFreshRelease[];
  tracks: Record<string, MbReleaseTrack[]>;
  workGenres: Record<string, string[]>;
  workRecordings: Record<string, MbWorkRecording[]>;
};

const tracksOf = async (mbid: string) => FIXTURE.tracks[mbid] ?? [];
const lookups: WorkLookups = {
  workGenres: async (mbid) => FIXTURE.workGenres[mbid] ?? [],
  workRecordings: async (mbid) => FIXTURE.workRecordings[mbid] ?? [],
};
const [HOZIER, CALE] = FIXTURE.releases as [LbFreshRelease, LbFreshRelease];

test('a new recording of a Christmas song is left out when only its work says so', async () => {
  const left: string[] = [];
  const found = await newReleaseCandidates(
    [HOZIER],
    { days: 7, perArtist: 2 },
    '2026-11-16',
    tracksOf,
    undefined,
    workScreen(lookups, { holiday: true }, (reason) => left.push(reason)),
  );
  assert.deepEqual(found, []);
  assert.deepEqual(left, ['holiday song']);
  // With SD_EXCLUDE_HOLIDAY off it stays: Hozier's earlier take of the song is the 2024
  // "Live on SNL" recording, and a live performance does not make a studio release old.
  const kept = await newReleaseCandidates(
    [HOZIER],
    { days: 7, perArtist: 2 },
    '2026-11-16',
    tracksOf,
    undefined,
    workScreen(lookups, { holiday: false }),
  );
  assert.deepEqual(
    kept.map((candidate) => candidate.title),
    ['Fairytale of New York'],
  );
});

test('a song the artist released before, filed under a new recording, is not new music', async () => {
  const left: string[] = [];
  const found = await newReleaseCandidates(
    [CALE],
    { days: 7, perArtist: 2 },
    '2026-09-14',
    tracksOf,
    undefined,
    workScreen(lookups, { holiday: true }, (reason) => left.push(reason)),
  );
  assert.deepEqual(found, []);
  assert.deepEqual(left, ['earlier recording by the artist']);
});

test('without the work checks both tracks pass, as they did in the live list', async () => {
  const found = await newReleaseCandidates(
    [HOZIER, CALE],
    { days: 90, perArtist: 2 },
    '2026-11-16',
    tracksOf,
  );
  assert.deepEqual(
    found.map((candidate) => candidate.title),
    ['Fairytale of New York', 'Roll On'],
  );
});

test("another artist's earlier recording of the song does not make it old", async () => {
  // Jonas Fjeld Band recorded "Roll On" in 1977; only the artists of the release count.
  const others: WorkLookups = {
    workGenres: lookups.workGenres,
    workRecordings: async (mbid) =>
      (FIXTURE.workRecordings[mbid] ?? []).filter(
        (recording) =>
          !recording.artistMbids.some((id) => CALE.artist_mbids.includes(id)) ||
          recording.firstReleaseDate >= '2026',
      ),
  };
  const found = await newReleaseCandidates(
    [CALE],
    { days: 7, perArtist: 2 },
    '2026-09-14',
    tracksOf,
    undefined,
    workScreen(others, { holiday: true }),
  );
  assert.deepEqual(
    found.map((candidate) => candidate.title),
    ['Roll On'],
  );
});
