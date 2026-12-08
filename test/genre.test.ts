import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  bucketOf,
  findBucket,
  genreLabel,
  hasExcludedGenre,
  primaryBucket,
  topGenre,
} from '../src/discovery/genre.ts';

test('fine genres fold into buckets, specific rules first', () => {
  assert.equal(bucketOf('pop punk'), 'Punk');
  assert.equal(bucketOf('indie rock'), 'Indie');
  assert.equal(bucketOf('alternative rock'), 'Rock');
  assert.equal(bucketOf('garage rock'), 'Rock');
  assert.equal(bucketOf('uk garage'), 'Electronic');
  assert.equal(bucketOf('death metal'), 'Metal');
  assert.equal(bucketOf('Hip-Hop/Rap'), 'Hip Hop');
  assert.equal(bucketOf('therapy'), null);
  assert.equal(bucketOf('new romantic'), null);
  assert.equal(bucketOf('Singer/Songwriter'), 'Folk');
  assert.equal(bucketOf('bebop'), 'Jazz');
  assert.equal(bucketOf(null), null);
});

test('primaryBucket weighs recording tags above artist tags and ignores free-text tags', () => {
  const bucket = primaryBucket({
    artist: [{ tag: 'rock', count: 10, genre_mbid: 'g' }],
    recording: [
      { tag: 'techno', count: 2, genre_mbid: 'g' },
      { tag: 'jazz', count: 50 },
    ],
  });
  // rock: 1 * 10 = 10; techno: 3 * 2 = 6 -> rock wins; untagged jazz is ignored.
  assert.equal(bucket, 'Rock');
  assert.equal(primaryBucket(undefined, 'Hip-Hop/Rap'), 'Hip Hop');
});

test("children's music is excluded only by curated genres", () => {
  assert.equal(
    hasExcludedGenre({ release_group: [{ tag: "children's music", count: 1, genre_mbid: 'g' }] }),
    true,
  );
  assert.equal(hasExcludedGenre({ recording: [{ tag: "children's music", count: 9 }] }), false);
  assert.equal(hasExcludedGenre(undefined), false);
});

test('genreLabel title-cases with exceptions', () => {
  assert.equal(genreLabel('new orleans r&b'), 'New Orleans R&B');
  assert.equal(genreLabel('k-pop'), 'K-pop');
  assert.equal(genreLabel('music of the world'), 'Music of the World');
  assert.equal(
    topGenre({ recording: [{ tag: 'indie rock', count: 3, genre_mbid: 'g' }] }),
    'Indie Rock',
  );
});

test('findBucket accepts bucket names and fine genres', () => {
  assert.equal(findBucket('hip hop'), 'Hip Hop');
  assert.equal(findBucket('Jazz'), 'Jazz');
  assert.equal(findBucket('shoegaze'), 'Indie');
});
