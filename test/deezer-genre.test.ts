/**
 * The Deezer lane of a genre playlist, with a fake Deezer and fake MusicBrainz/ListenBrainz
 * answers: tracks are dated and tagged by the MusicBrainz recording their ISRC finds, never
 * by Deezer's album date.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deezerGenreLane, type DeezerGenreInput } from '../src/discovery/deezer-genre.ts';
import type { DeezerTrack } from '../src/preview/deezer.ts';
import type { LbRecordingMetadata } from '../src/sources/listenbrainz-types.ts';

const track = (id: number, artist: string, title: string, date: string): DeezerTrack => ({
  id,
  title,
  artist: { id: id * 10, name: artist },
  album: { id, title: 'Album', release_date: date },
  preview: 'https://cdn.example.invalid/p.mp3',
  link: `https://www.deezer.com/track/${id}`,
});

const TRACKS: Record<number, DeezerTrack & { isrc?: string }> = {
  1: { ...track(1, 'Eminem', 'Lose Yourself', '2005-11-21'), isrc: 'USIR10211559' },
  2: { ...track(2, 'Nas', 'N.Y. State of Mind', '1994-04-19'), isrc: 'USSM19400001' },
  3: { ...track(3, 'Known Rapper', 'Old Song', '2010-01-01'), isrc: 'USXX11000001' },
  4: { ...track(4, 'New Rapper', 'Debut', '2024-03-01'), isrc: 'USXX12400001' },
  // No ISRC match on MusicBrainz: its genre and year cannot be told.
  5: { ...track(5, 'New Rapper', 'Unmatched', '2024-03-01'), isrc: 'USXX12400099' },
};
const metadata = (name: string, artist: string, first: string): LbRecordingMetadata[string] =>
  ({
    artist: { name: artist },
    recording: { name, first_release_date: first, length: 300_000 },
    release: { name: 'Album', year: 2005 },
    tag: { recording: [{ tag: 'hip hop', count: 5, genre_mbid: 'g' }] },
  }) as LbRecordingMetadata[string];

function input(): DeezerGenreInput & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    asked,
    deezer: {
      searchArtist: async (name) =>
        name === 'Kendrick Lamar' ? [{ id: 100, name: 'Kendrick Lamar' }] : [],
      artistRadio: async () => [TRACKS[1] as DeezerTrack, TRACKS[2] as DeezerTrack],
      relatedArtists: async () => [
        { id: 30, name: 'Known Rapper' },
        { id: 40, name: 'New Rapper' },
      ],
      artistTop: async (id) =>
        id === 30
          ? [TRACKS[3] as DeezerTrack]
          : [TRACKS[4] as DeezerTrack, TRACKS[5] as DeezerTrack],
      track: async (id) => TRACKS[Number(id)] ?? null,
    },
    recordingsByIsrc: async (isrcs) => {
      asked.push(isrcs);
      const found: Array<[string, string, string]> = [
        ['USIR10211559', 'mbid-lose-yourself', 'Eminem'],
        ['USSM19400001', 'mbid-ny-state', 'Nas'],
        ['USXX12400001', 'mbid-debut', 'New Rapper'],
      ];
      return new Map(
        found
          .filter(([isrc]) => isrcs.includes(isrc))
          .map(([isrc, mbid, credit]) => [isrc, [{ mbid, firstReleaseDate: '', credit }]]),
      );
    },
    recordingMetadata: async () => ({
      'mbid-lose-yourself': metadata('Lose Yourself', 'Eminem', '2002-10-28'),
      'mbid-ny-state': metadata('N.Y. State of Mind', 'Nas', '1994-04-19'),
      'mbid-debut': metadata('Debut', 'New Rapper', '2024-03-01'),
    }),
    seeds: ['Unknown On Deezer', 'Kendrick Lamar'],
    isKnown: (name) => name === 'Known Rapper',
    source: 'genre-deezer:Hip Hop',
  };
}

test('tracks are dated by their first release on MusicBrainz, not by the Deezer album', async () => {
  const lane = input();
  const found = await deezerGenreLane(lane);
  assert.deepEqual(
    found.map((candidate) => [candidate.artist, candidate.title, candidate.firstReleaseYear]),
    [
      ['Eminem', 'Lose Yourself', 2002],
      ['Nas', 'N.Y. State of Mind', 1994],
      ['New Rapper', 'Debut', 2024],
    ],
  );
  const [first] = found;
  assert.equal(first?.source, 'genre-deezer:Hip Hop');
  assert.equal(first?.recordingMbid, 'mbid-lose-yourself');
  assert.deepEqual(first?.urlRels[0], { type: 'deezer', url: 'https://www.deezer.com/track/1' });
  assert.deepEqual(first?.isrcs, ['USIR10211559']);
  assert.ok(first?.tags?.recording?.some((tag) => tag.tag === 'hip hop'));
});

test('a related artist the listener knows adds nothing; an unmatched ISRC is left out', async () => {
  const lane = input();
  const found = await deezerGenreLane(lane);
  assert.ok(!found.some((candidate) => candidate.artist === 'Known Rapper'));
  assert.ok(!found.some((candidate) => candidate.title === 'Unmatched'));
  // Every ISRC read is asked about in one go.
  assert.equal(lane.asked.length, 1);
  assert.deepEqual([...(lane.asked[0] ?? [])].sort(), [
    'USIR10211559',
    'USSM19400001',
    'USXX12400001',
    'USXX12400099',
  ]);
});

test('an ISRC that MusicBrainz also gives another artist is matched to the Deezer artist', async () => {
  // Recorded: MusicBrainz lists Maroon 5's "One More Night" code (USUM71203514) on a 2018
  // audiobook chapter as well. Here the chapter is put first, as an earlier date would.
  const lane = input();
  lane.seeds = ['Kendrick Lamar'];
  lane.deezer.artistRadio = async () => [
    { ...track(6, 'Maroon 5', 'One More Night', '2012-06-19') },
  ];
  lane.deezer.relatedArtists = async () => [];
  lane.deezer.track = async () => ({
    ...track(6, 'Maroon 5', 'One More Night', ''),
    isrc: 'USUM71203514',
  });
  lane.recordingsByIsrc = async () =>
    new Map([
      [
        'USUM71203514',
        [
          {
            mbid: 'mbid-chapter',
            firstReleaseDate: '2011-01-01',
            credit: 'Jane Austen narrated by Kate Beckinsale',
          },
          { mbid: 'mbid-one-more-night', firstReleaseDate: '2012-06-19', credit: 'Maroon 5' },
        ],
      ],
    ]);
  lane.recordingMetadata = async (mbids) =>
    Object.fromEntries(
      mbids.map((mbid) => [
        mbid,
        metadata(
          mbid === 'mbid-chapter' ? 'Chapter 32' : 'One More Night',
          mbid === 'mbid-chapter' ? 'Jane Austen' : 'Maroon 5',
          '2012-06-19',
        ),
      ]),
    );
  const found = await deezerGenreLane(lane);
  assert.deepEqual(
    found.map((candidate) => [candidate.artist, candidate.title]),
    [['Maroon 5', 'One More Night']],
  );
});
