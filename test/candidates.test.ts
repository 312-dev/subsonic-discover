import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  bySeed,
  mergeSources,
  pickDiverse,
  rankSimilar,
  recordingMbidFromIdentifier,
  spread,
  type Candidate,
} from '../src/discovery/candidates.ts';

const c = (artist: string, title: string, source = 'x'): Candidate => ({
  artist,
  title,
  album: null,
  recordingMbid: null,
  isrcs: [],
  urlRels: [],
  year: null,
  source,
});

test('mergeSources interleaves lanes round-robin', () => {
  const merged = mergeSources([
    [c('A', '1', 'a'), c('A', '2', 'a'), c('A', '3', 'a')],
    [c('B', '1', 'b')],
    [c('C', '1', 'c'), c('C', '2', 'c')],
  ]);
  assert.deepEqual(
    merged.map((item) => `${item.artist}${item.title}`),
    ['A1', 'B1', 'C1', 'A2', 'C2', 'A3'],
  );
});

test('mergeSources dedupes on normalized artist and title, first lane wins', () => {
  const merged = mergeSources([
    [c('The Band', 'Song (Remastered)', 'first')],
    [c('Band', 'song', 'second'), c('Band feat. Guest', 'Song', 'second')],
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.source, 'first');
});

test('pickDiverse keeps at most N per artist and stops at the limit', () => {
  const items = [
    c('A', '1'),
    c('A', '2'),
    c('A', '3'),
    c('B', '1'),
    c('A feat. X', '4'),
    c('C', '1'),
  ];
  const picked = pickDiverse(items, (item) => item.artist, 4, 2);
  assert.deepEqual(
    picked.map((item) => `${item.artist}${item.title}`),
    ['A1', 'A2', 'B1', 'C1'],
  );
});

test('spread takes evenly spaced picks including the first', () => {
  assert.deepEqual(spread([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3), [1, 4, 7]);
  assert.deepEqual(spread([1, 2], 5), [1, 2]);
});

test('bySeed groups per seed and keeps unattributed entries last', () => {
  const groups = bySeed(
    [
      { id: 1, reference_mbid: 's2' },
      { id: 2, reference_mbid: 's1' },
      { id: 3, reference_mbid: null },
    ],
    ['s1', 's2'],
  );
  assert.deepEqual(
    groups.map((group) => group.map((entry) => entry.id)),
    [[2], [1], [3]],
  );
});

test('rankSimilar keeps the best score per id, highest first', () => {
  const ranked = rankSimilar(
    [
      { id: 'a', score: 1 },
      { id: 'b', score: 5 },
      { id: 'a', score: 9 },
    ],
    (entry) => entry.id,
  );
  assert.deepEqual(ranked, [
    { id: 'a', score: 9 },
    { id: 'b', score: 5 },
  ]);
});

test('recordingMbidFromIdentifier reads the last path segment when it is a UUID', () => {
  assert.equal(
    recordingMbidFromIdentifier([
      'https://musicbrainz.org/recording/9e2ad5bc-c6f9-40d2-a36f-3122ee2072a3',
    ]),
    '9e2ad5bc-c6f9-40d2-a36f-3122ee2072a3',
  );
  assert.equal(recordingMbidFromIdentifier('https://example.org/x'), null);
});
