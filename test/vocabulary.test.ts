/**
 * The genre vocabulary: the shipped definitions load through the same checks as a user's,
 * and they reproduce the bucket of every MusicBrainz genre and Apple genre name exactly as
 * the rules did before they became data.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { bucketOf } from '../src/discovery/genre.ts';
import {
  defaultDefinitions,
  parseDefinitions,
  Vocabulary,
  VocabularyError,
} from '../src/discovery/vocabulary.ts';

const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);

test('the shipped vocabulary loads through the user-config checks', () => {
  const raw = JSON.parse(readFileSync(new URL('../genres/default.json', import.meta.url), 'utf8'));
  const vocabulary = new Vocabulary(parseDefinitions(raw, 'genres/default.json'));
  assert.equal(vocabulary.names.length, 19);
  assert.deepEqual(
    vocabulary.names,
    defaultDefinitions().map((definition) => definition.name),
  );
});

test('every known genre name lands in the bucket it did before the rules became data', () => {
  // genre -> bucket, recorded from the hard-coded rules for 2,229 MusicBrainz genres and the
  // Apple genre names.
  const before = JSON.parse(readFileSync(fixture('genre-buckets-before.json'), 'utf8')) as Record<
    string,
    string | null
  >;
  const changed = Object.entries(before).filter(([genre, bucket]) => bucketOf(genre) !== bucket);
  assert.deepEqual(changed, []);
  assert.ok(Object.keys(before).length > 2000);
});

test('a definition with a problem is refused with its name', () => {
  const refuse = (definitions: unknown, message: RegExp) =>
    assert.throws(
      () => new Vocabulary(parseDefinitions(definitions, 'genres')),
      (error) => {
        assert.ok(error instanceof VocabularyError);
        assert.match(error.message, message);
        return true;
      },
    );
  refuse([{ name: 'Chill', tags: [] }], /genre definition "Chill": "tags" is empty/);
  refuse(
    [{ name: 'Chill', tags: ['/(/'] }],
    /genre definition "Chill": "\/\(\/" is not a valid pattern/,
  );
  refuse(
    [{ name: 'Chill', tags: ['ambient'], parent: 'Nothing' }],
    /parent "Nothing" is not a definition/,
  );
  refuse(
    [
      { name: 'A', tags: ['a'] },
      { name: 'a', tags: ['b'] },
    ],
    /"a" is defined twice/,
  );
  refuse([{ name: 'A', tags: ['a'], colour: 'red' }], /"colour" is not a recognised key/);
});

test('plain tags match whole words and phrases; /patterns/ are opt-in', () => {
  const vocabulary = new Vocabulary([
    { name: 'Shoegaze', tags: ['shoegaze'] },
    { name: 'Rock', tags: ['rock'] },
    { name: 'Electronic', tags: ['/electro/'] },
  ]);
  assert.equal(bucketOf('nu shoegaze', vocabulary), 'Shoegaze');
  assert.equal(bucketOf('indie rock', vocabulary), 'Rock');
  assert.equal(bucketOf('krautrock', vocabulary), null, 'a plain tag is not a word stem');
  assert.equal(bucketOf('electronica', vocabulary), 'Electronic');
});

test('docs/PLAYLISTS.md lists the shipped vocabulary as it is in genres/default.json', async () => {
  const { DOC, genreTable, withTable } = await import('../scripts/genre-table.ts');
  const doc = readFileSync(DOC, 'utf8');
  // Cell by cell: the formatter pads the columns after the script writes them. When this
  // fails, run `npm run docs:genres` and commit the result.
  const cells = (text: string) =>
    text
      .split('\n')
      .filter((line) => line.startsWith('|') && !/^\|[\s|:-]+\|$/.test(line))
      .map((line) => line.split('|').map((cell) => cell.trim()));
  assert.deepEqual(cells(doc), cells(withTable(doc, genreTable())));
});
