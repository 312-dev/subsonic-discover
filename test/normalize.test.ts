import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  artistVariants,
  matchKey,
  normalizeName,
  normalizeTitle,
  trackKeys,
} from '../src/discovery/normalize.ts';

test('normalizeName folds case, punctuation, brackets, accents and a leading article', () => {
  assert.equal(normalizeName('Self Esteem (2008 Remaster)'), 'self esteem');
  assert.equal(normalizeName('The Offspring'), 'offspring');
  assert.equal(normalizeName('Beyoncé'), 'beyonce');
  assert.equal(normalizeName("Don't Stop [Live]"), 'don t stop');
  assert.equal(normalizeName('Simon & Garfunkel'), 'simon and garfunkel');
  assert.equal(normalizeName(null), '');
  assert.equal(normalizeName(undefined), '');
});

test('artistVariants yields the full credit and the lead artist', () => {
  assert.deepEqual(artistVariants('Santana featuring Rob Thomas'), [
    'santana featuring rob thomas',
    'santana',
  ]);
  assert.deepEqual(artistVariants('J Balvin, Ryan Castro'), ['j balvin ryan castro', 'j balvin']);
  assert.deepEqual(artistVariants('Radiohead'), ['radiohead']);
  // Separators only fire between words.
  assert.deepEqual(artistVariants('Malcolm X'), ['malcolm x']);
  assert.deepEqual(artistVariants(''), []);
});

test('normalizeTitle drops store suffixes for the same performance', () => {
  assert.equal(normalizeTitle('Song - Remastered 2011'), 'song');
  assert.equal(normalizeTitle('Song - Single Version'), 'song');
  assert.equal(normalizeTitle('Song (Radio Edit)'), 'song');
  assert.equal(normalizeTitle('Love - Hate'), 'love hate');
});

test('matchKey and trackKeys agree on the lead artist form', () => {
  assert.equal(matchKey('Santana feat. Rob Thomas', 'Smooth'), 'santana|smooth');
  assert.equal(matchKey('Santana', 'Smooth (Remastered)'), 'santana|smooth');
  assert.deepEqual(trackKeys('Santana feat. Rob Thomas', 'Smooth'), [
    'santana feat rob thomas|smooth',
    'santana|smooth',
  ]);
  assert.deepEqual(trackKeys('Artist', ''), []);
});
