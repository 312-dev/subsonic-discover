/**
 * The New Releases playlist: releases of the last N days by artists the user listens to,
 * from ListenBrainz's fresh releases, with up to `perArtist` tracks each from MusicBrainz's
 * track lists. Fixtures are recorded from both services (public catalogue data).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { Track } from '../src/catalog/types.ts';
import { buildPlaylists, type BuildInput } from '../src/discovery/build.ts';
import {
  eligibleReleases,
  newReleaseCandidates,
  releaseListens,
} from '../src/discovery/new-releases.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { artistKeys } from '../src/sources/listen-index.ts';
import type { LbFreshRelease } from '../src/sources/listenbrainz-types.ts';
import type { MbReleaseTrack } from '../src/sources/musicbrainz.ts';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const RELEASES = fixture('lb-fresh-releases.json') as LbFreshRelease[];
const TRACKS = fixture('mb-release-tracks.json') as Record<
  string,
  { title: string; tracks: MbReleaseTrack[] }
>;
const releaseTracks = async (mbid: string): Promise<MbReleaseTrack[]> =>
  (TRACKS[mbid]?.tracks ?? []).map((track, index) => ({ ...track, position: index + 1 }));

const names = (releases: LbFreshRelease[]) => releases.map((release) => release.artist_credit_name);

test('releases of the window only, new music only, by artists with enough listens; without recent counts, newest first', () => {
  const week = eligibleReleases(RELEASES, { days: 7, minListens: 1 }, '2026-12-09');
  // 2026-12-02 is eight days before; 2026-12-11 has not come out yet.
  assert.ok(!names(week).includes('Rain City Drive'), 'the day before the window');
  assert.ok(!names(week).some((name) => name === 'Noah Kahan'), 'a future (and live) release');
  // Live, demo and compilation releases are not new music.
  for (const left of ['Mac Miller', 'The Alan Parsons Project', 'twenty one pilots']) {
    assert.ok(!names(week).includes(left), left);
  }
  assert.deepEqual(
    week.map((release) => [release.release_date, release.artist_credit_name]),
    [
      ['2026-12-08', 'Peter Gabriel'],
      ['2026-12-04', 'Breaking Benjamin'],
      ['2026-12-04', '2 Chainz'],
      ['2026-12-04', 'Lana Del Rey'],
      ['2026-12-03', 'Pink Floyd'],
      ['2026-12-03', 'Don Toliver'],
      ['2026-12-03', 'Kylie Minogue'],
    ],
  );
  // The first day of the window is in it.
  assert.ok(
    names(eligibleReleases(RELEASES, { days: 8, minListens: 1 }, '2026-12-09')).includes(
      'Rain City Drive',
    ),
  );
  // Too few listens, or an artist not in the library, is left out.
  const loyal = eligibleReleases(RELEASES, { days: 7, minListens: 100 }, '2026-12-09');
  assert.ok(!names(loyal).includes('Kylie Minogue'), '14 listens is under 100');
  const library = eligibleReleases(RELEASES, { days: 7, minListens: 1 }, '2026-12-09', (artist) =>
    ['Breaking Benjamin', 'Pink Floyd'].includes(artist),
  );
  assert.deepEqual(names(library), ['Breaking Benjamin', 'Pink Floyd']);
});

/** Recent listens by artist key: [listens in the window, of those in the last 90 days]. */
const recentCounts = (entries: Array<[string, number, number]>) =>
  new Map(entries.map(([key, window, recent]) => [key, { window, recent }]));
const mbidOf = (artist: string) =>
  RELEASES.find((release) => release.artist_credit_name === artist)?.artist_mbids[0] ?? '';

test('with recent listens: artists played lately only, by recent listens (the last 90 days count double), then newest first', () => {
  const counts = recentCounts([
    [`m:${mbidOf('Breaking Benjamin')}`, 40, 0],
    [`m:${mbidOf('Kylie Minogue')}`, 20, 15],
    // Matched by name: the listens carried no MBID.
    ['n:pink floyd', 30, 30],
    [`m:${mbidOf('Peter Gabriel')}`, 4, 4],
    [`m:${mbidOf('Lana Del Rey')}`, 10, 0],
    [`m:${mbidOf('Don Toliver')}`, 10, 0],
  ]);
  const week = eligibleReleases(RELEASES, { days: 7, minListens: 1 }, '2026-12-09', undefined, {
    counts,
    minListens: 5,
  });
  // Scores: Pink Floyd 60, Breaking Benjamin 40, Kylie Minogue 35, then Lana Del Rey and Don
  // Toliver at 10 each, the newer release first. Peter Gabriel (4 recent listens) and 2 Chainz
  // (none) are left out, whatever their all-time listens.
  assert.deepEqual(names(week), [
    'Pink Floyd',
    'Breaking Benjamin',
    'Kylie Minogue',
    'Lana Del Rey',
    'Don Toliver',
  ]);
  // The all-time minimum still applies: Kylie Minogue has 14 listens in all.
  const loyal = eligibleReleases(RELEASES, { days: 7, minListens: 100 }, '2026-12-09', undefined, {
    counts,
    minListens: 5,
  });
  assert.ok(!names(loyal).includes('Kylie Minogue'));
  // With no recent minimum every release stays, still in recent-listens order.
  const all = eligibleReleases(RELEASES, { days: 7, minListens: 1 }, '2026-12-09', undefined, {
    counts,
    minListens: 0,
  });
  assert.deepEqual(names(all).slice(-2), ['Peter Gabriel', '2 Chainz']);
});

test('a release qualifies through any of its artists, never through the unknown artist or an empty name', () => {
  const release = (credit: string, mbids: string[]): LbFreshRelease => ({
    ...(RELEASES[0] as LbFreshRelease),
    artist_credit_name: credit,
    artist_mbids: mbids,
  });
  const counts = recentCounts([
    ['m:guest-mbid', 9, 0],
    ['n:justice', 12, 3],
    // Listens filed under the unknown artist or a name that normalizes to nothing are never
    // counted; a stray row must not lend them to a release either.
    ['m:125ec42a-7229-4250-afc5-e057484327fe', 50, 50],
    ['n:', 50, 50],
  ]);
  assert.deepEqual(releaseListens(release('Lead & Guest', ['lead-mbid', 'guest-mbid']), counts), {
    listens: 9,
    score: 9,
  });
  assert.deepEqual(releaseListens(release('Justice feat. The Weeknd', []), counts), {
    listens: 12,
    score: 15,
  });
  for (const unknown of [
    release('[unknown]', ['125ec42a-7229-4250-afc5-e057484327fe']),
    release('', []),
  ]) {
    assert.deepEqual(releaseListens(unknown, counts), { listens: 0, score: 0 });
  }
  assert.deepEqual(artistKeys(['125ec42a-7229-4250-afc5-e057484327fe'], '[unknown]'), []);
  assert.deepEqual(artistKeys([], '[Unknown] '), []);
});

test('up to perArtist tracks per artist, and a track released before the window is not new', async () => {
  const album = RELEASES.filter((release) => release.artist_credit_name === 'Don Toliver');
  const two = await newReleaseCandidates(
    album,
    { days: 7, perArtist: 2 },
    '2026-12-09',
    releaseTracks,
  );
  assert.deepEqual(
    two.map((candidate) => candidate.title),
    TRACKS['2896d488-ba48-4851-b3c0-b0ac2b3b4e59']?.tracks.slice(0, 2).map((track) => track.title),
  );
  assert.equal(two[0]?.releaseDate, '2026-12-03');
  assert.equal(two[0]?.artistListens, 155);
  // An anniversary EP of 2026-10-02 holds "Butterflies", first released on 2026-08-21.
  const anniversary = RELEASES.filter((release) => release.release_mbid.startsWith('07713084'));
  const fresh = await newReleaseCandidates(
    anniversary,
    { days: 7, perArtist: 5 },
    '2026-10-05',
    releaseTracks,
  );
  assert.deepEqual(
    fresh.map((candidate) => candidate.title),
    ['Grand', 'Channel 13'],
  );
});

test('the playlist skips owned, heard or already-offered tracks and keeps the order', async () => {
  const album = RELEASES.filter((release) => release.artist_credit_name === 'Don Toliver');
  const candidates = await newReleaseCandidates(
    album,
    { days: 7, perArtist: 3 },
    '2026-12-09',
    releaseTracks,
  );
  const owned = candidates[0];
  assert.ok(owned);
  const track = (title: string, artist: string): Track => ({
    id: `tr-${title}`,
    provider: 'itunes',
    providerTrackId: title,
    title,
    artist,
    album: 'NITROUS',
    albumId: 'al-1',
    artistId: 'ar-1',
    year: 2026,
    genre: null,
    trackNumber: 1,
    discNumber: 1,
    isrc: null,
    recordingMbid: null,
    appleUrl: null,
    previewUrl: 'http://example.invalid/p.m4a',
    artworkUrl: null,
    storefront: 'us',
    matchKey: matchKey(artist, title),
    source: 'new-releases',
    createdAt: 0,
  });
  const input: BuildInput = {
    candidates: [],
    exploration: [],
    newReleases: candidates,
    rankedGenres: [],
    previousGenres: [],
    previousTracks: [],
    pinnedIds: new Set(),
    previousSongCount: 0,
    resolve: async (c) => track(c.title, c.artist),
    accept: (t) => t.title !== owned.title,
    expandGenre: async () => [],
    options: {
      playlistSize: 0,
      maxPerArtist: 2,
      genrePlaylists: [
        {
          kind: 'newReleases',
          id: 'pl-new-releases',
          name: 'New Releases',
          days: 7,
          size: 50,
          perArtist: 2,
          minListens: 1,
          recentListens: 5,
          recentDays: 365,
          fillFromYear: true,
          minTracks: 1,
          color: null,
        },
      ],
      explorationPlaylist: false,
      earlierPicks: 0,
    },
  };
  const result = await buildPlaylists(input);
  const playlist = result.playlists.find((p) => p.id === 'pl-new-releases');
  assert.deepEqual(
    playlist?.trackIds,
    candidates.slice(1, 3).map((c) => `tr-${c.title}`),
  );
});

test('a release whose track list cannot be read is passed over; a run of failures stops the list', async () => {
  const week = eligibleReleases(RELEASES, { days: 7, minListens: 1 }, '2026-12-09');
  const whole = await newReleaseCandidates(
    week,
    { days: 7, perArtist: 2 },
    '2026-12-09',
    releaseTracks,
  );
  const lost = week.find((release) => (TRACKS[release.release_mbid]?.tracks.length ?? 0) > 0);
  assert.ok(lost, 'a release with tracks to lose');
  const flaky = async (mbid: string) => {
    if (mbid === lost.release_mbid) {
      throw new Error('HTTP 503');
    }
    return releaseTracks(mbid);
  };
  const partial = await newReleaseCandidates(week, { days: 7, perArtist: 2 }, '2026-12-09', flaky);
  assert.ok(partial.length > 0 && partial.length < whole.length, 'the other releases still serve');
  // A server that answers nothing is not waited on release after release.
  let asked = 0;
  const down = async (): Promise<MbReleaseTrack[]> => {
    asked += 1;
    throw new Error('HTTP 503');
  };
  await assert.rejects(newReleaseCandidates(week, { days: 7, perArtist: 2 }, '2026-12-09', down));
  assert.equal(asked, 3);
});
