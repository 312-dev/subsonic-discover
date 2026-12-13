/**
 * New Releases' fill from earlier in the year: when the week is thin, releases first out
 * between 1 January and the window follow the week's, by artists the user plays now, ordered
 * by recent listens then newest, with no track they have heard; MusicBrainz's answers for the
 * months before the fresh releases feed are kept so a weekly run does not repeat them.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openDb } from '../src/db.ts';
import { earlierReleases } from '../src/discovery/earlier-releases.ts';
import {
  eligibleReleases,
  fillReleases,
  newReleaseCandidates,
} from '../src/discovery/new-releases.ts';
import type { LbFreshRelease } from '../src/sources/listenbrainz-types.ts';
import type { MbGroupRelease, MbReleaseGroup, MbReleaseTrack } from '../src/sources/musicbrainz.ts';

const TODAY = '2026-12-11';

const release = (
  artist: string,
  date: string,
  extra: Partial<LbFreshRelease> = {},
): LbFreshRelease => ({
  artist_credit_name: artist,
  artist_mbids: [`${artist}-mbid`],
  caa_id: null,
  caa_release_mbid: null,
  confidence: 50,
  release_date: date,
  release_group_mbid: `${artist}-${date}-rg`,
  release_group_primary_type: 'Single',
  release_group_secondary_type: null,
  release_mbid: `${artist}-${date}`,
  release_name: `${artist} ${date}`,
  ...extra,
});

const counts = (entries: Array<[string, number, number]>) => ({
  counts: new Map(
    entries.map(([artist, window, recent]) => [`m:${artist}-mbid`, { window, recent }]),
  ),
  minListens: 5,
});

test('the fill takes earlier releases this year by artists played now, by recent listens then newest', () => {
  const recent = counts([
    ['Starset', 40, 10],
    ['Seether', 20, 0],
    ['Lorde', 20, 0],
    ['Zhu', 2, 0],
  ]);
  const feed = [
    release('Starset', '2026-12-08'), // this week: not fill
    release('Seether', '2026-10-01'),
    release('Starset', '2026-11-20', { release_group_secondary_type: 'Live' }),
    release('Zhu', '2026-11-01'), // too few recent listens
  ];
  const earlier = [
    release('Lorde', '2026-05-13'),
    release('Starset', '2026-03-02'),
    release('Starset', '2025-11-30'), // last year
    release('Lorde', '2026-06-01', {
      release_group_primary_type: 'Album',
      release_group_secondary_type: 'Compilation',
    }),
    // The same group as the feed's: taken once, from the feed.
    release('Seether', '2026-10-01'),
  ];
  const fill = fillReleases(feed, earlier, { days: 7, minListens: 1 }, TODAY, recent);
  assert.deepEqual(
    fill.map((r) => `${r.artist_credit_name} ${r.release_date}`),
    // Seether and Lorde tie on recent listens: the newer release first.
    ['Starset 2026-03-02', 'Seether 2026-10-01', 'Lorde 2026-05-13'],
  );
  // The week's own list is unchanged.
  assert.deepEqual(
    eligibleReleases(feed, { days: 7, minListens: 1 }, TODAY, undefined, recent).map(
      (r) => r.release_date,
    ),
    ['2026-12-08'],
  );
});

const tracks: Record<string, MbReleaseTrack[]> = {
  'Starset-2026-12-08': [{ recordingMbid: 'r1', title: 'Week Song', position: 1 }],
  'Starset-2026-03-02': [
    // First released with this March release: new to this year, though not to this week.
    { recordingMbid: 'r2', title: 'Spring Song', position: 1, firstReleaseDate: '2026-03-02' },
    { recordingMbid: 'r3', title: 'Old Song', position: 2, firstReleaseDate: '2019-01-01' },
  ],
  'Lorde-2026-05-13': [{ recordingMbid: 'r4', title: 'Heard Song', position: 1 }],
  'Seether-2026-10-01': [
    { recordingMbid: 'r5', title: 'Autumn Song', position: 1 },
    { recordingMbid: 'r6', title: 'Autumn Two', position: 2 },
  ],
};

test('fill candidates follow the week, skip a release with a heard track and an older recording, and are marked', async () => {
  const week = [release('Starset', '2026-12-08')];
  const fill = [
    release('Starset', '2026-03-02'),
    release('Lorde', '2026-05-13'),
    release('Seether', '2026-10-01'),
  ];
  const found = await newReleaseCandidates(
    [...week, ...fill],
    { days: 7, perArtist: 2 },
    TODAY,
    async (mbid) => tracks[mbid] ?? [],
    {
      releases: new Set(fill),
      heard: (track) => track.title === 'Heard Song',
      offered: () => false,
      limit: 10,
    },
  );
  assert.deepEqual(
    found.map((c) => [c.title, c.earlierRelease === true]),
    [
      ['Week Song', false],
      // The 2019 recording is a reissue on a 2026 release; Starset's cap of two is reached.
      ['Spring Song', true],
      ['Autumn Song', true],
      ['Autumn Two', true],
    ],
  );
});

test('the fill stops reading track lists once it has enough, and skips tracks offered before', async () => {
  const fill = [
    release('Starset', '2026-03-02'),
    release('Lorde', '2026-05-13'),
    release('Seether', '2026-10-01'),
  ];
  const read: string[] = [];
  const found = await newReleaseCandidates(
    fill,
    { days: 7, perArtist: 2 },
    TODAY,
    async (mbid) => {
      read.push(mbid);
      return tracks[mbid] ?? [];
    },
    {
      releases: new Set(fill),
      heard: () => false,
      offered: (track) => track.title === 'Spring Song',
      limit: 1,
    },
  );
  // Spring Song was offered in an earlier week; Lorde's single fills the one place wanted,
  // and Seether's track list is never read.
  assert.deepEqual(
    found.map((c) => c.title),
    ['Heard Song'],
  );
  assert.deepEqual(read, ['Starset-2026-03-02', 'Lorde-2026-05-13']);
});

test('earlier releases come from MusicBrainz once, then from the cache', async () => {
  const db = openDb(':memory:');
  const asked: string[] = [];
  const groups: MbReleaseGroup[] = [
    {
      id: 'g1',
      title: 'Spring',
      firstReleaseDate: '2026-03-02',
      primaryType: 'Single',
      secondaryTypes: [],
    },
    {
      id: 'g2',
      title: 'Old',
      firstReleaseDate: '2024-01-01',
      primaryType: 'Album',
      secondaryTypes: [],
    },
    {
      id: 'g3',
      title: 'Undated month',
      firstReleaseDate: '2026-04',
      primaryType: 'EP',
      secondaryTypes: [],
    },
    {
      id: 'g4',
      title: 'Live one',
      firstReleaseDate: '2026-04-10',
      primaryType: 'Album',
      secondaryTypes: ['Soundtrack', 'Live'],
    },
  ];
  const mb = {
    releaseGroups: async (artist: string) => {
      asked.push(`groups ${artist}`);
      return groups;
    },
    groupReleases: async (group: string): Promise<MbGroupRelease[]> => {
      asked.push(`releases ${group}`);
      return [
        { id: `${group}-late`, date: '2026-05-01', credit: 'Starset', artistMbids: ['s-mbid'] },
        { id: `${group}-first`, date: '2026-03-02', credit: 'Starset', artistMbids: ['s-mbid'] },
      ];
    },
  };
  const now = 1_800_000_000_000;
  const first = await earlierReleases(db, mb, ['s-mbid'], '2026-01-01', '2026-09-12', now);
  assert.deepEqual(
    first.map((r) => [r.release_mbid, r.release_date, r.release_group_secondary_type]),
    [
      ['g1-first', '2026-03-02', null],
      // The secondary type that rules it out is the one carried.
      ['g4-first', '2026-04-10', 'Live'],
    ],
  );
  assert.deepEqual(asked, ['groups s-mbid', 'releases g1', 'releases g4']);
  const again = await earlierReleases(
    db,
    mb,
    ['s-mbid'],
    '2026-01-01',
    '2026-09-12',
    now + 86_400_000,
  );
  assert.equal(again.length, 2);
  assert.equal(asked.length, 3, 'a week later nothing is asked again');
});
