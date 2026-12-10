import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { fromMetadata } from '../src/discovery/candidates.ts';
import type { LbRecordingMetadata } from '../src/sources/listenbrainz-types.ts';

import {
  hasHolidayTag,
  isHolidayAppleGenre,
  bucketOf,
  decideBucket,
  findBucket,
  genreLabel,
  hasExcludedGenre,
  primaryBucket,
  strongestTagIn,
  topGenre,
  type TagScopes,
} from '../src/discovery/genre.ts';
import { parseDefinitions } from '../src/discovery/vocabulary.ts';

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

test('holiday music is recognised by Apple genre and by recording or release tags', () => {
  for (const genre of [
    'Holiday',
    'Christmas',
    'Christmas Music',
    'Christmas: Pop',
    'holiday: other',
  ]) {
    assert.equal(isHolidayAppleGenre(genre), true, genre);
  }
  for (const genre of ['Pop', 'Alternative', null, 'Holidays in the Sun']) {
    assert.equal(isHolidayAppleGenre(genre), false, String(genre));
  }
  const christmas = { tag: 'christmas music', count: 1, genre_mbid: 'x' };
  assert.equal(hasHolidayTag({ recording: [christmas] }), true);
  assert.equal(hasHolidayTag({ release_group: [christmas] }), true);
  // An artist tag alone does not make every recording seasonal.
  assert.equal(hasHolidayTag({ artist: [christmas] }), false);
  // Folksonomy tags without a genre id are ignored, like everywhere else.
  assert.equal(hasHolidayTag({ recording: [{ tag: 'christmas', count: 1 }] }), false);
});

/**
 * Real ListenBrainz tags (recording, release group and artist scopes), fetched from
 * /1/metadata/recording/?inc=tag+artist and stored as public fixtures.
 */
const REAL: Record<string, { artist: string; title: string; year: number; tags: TagScopes }> =
  JSON.parse(readFileSync(new URL('./fixtures/lb-genre-tags.json', import.meta.url), 'utf8'));

function bucketFor(artist: string, title = ''): string | null {
  const entry = Object.values(REAL).find(
    (item) => item.artist.startsWith(artist) && item.title.startsWith(title),
  );
  assert.ok(entry, `${artist} ${title}`);
  return primaryBucket(entry.tags, null, entry.year);
}

test('a bucket scores its strongest tag per scope, so synonyms do not outvote the top tag', () => {
  // Pop is the top tag at every scope; funk, soul, new jack swing and friends must not add up.
  for (const artist of ['Bruno Mars', 'Mariah Carey', 'Michael Jackson']) {
    assert.equal(bucketFor(artist), 'Pop', artist);
  }
  for (const artist of ['Marvin Gaye', 'Otis Redding', 'Earth, Wind & Fire', 'Frank Ocean']) {
    assert.equal(bucketFor(artist), 'R&B and Soul', artist);
  }
  assert.equal(bucketOf('pop soul'), 'Pop');
  assert.equal(bucketOf('neo soul'), 'R&B and Soul');
});

test('rock splits into Hard Rock, Classic Rock and the remaining Rock', () => {
  for (const artist of ['Staind', 'Seether']) {
    assert.equal(bucketFor(artist), 'Hard Rock', artist);
  }
  for (const artist of ['Walter Egan', 'Queen']) {
    assert.equal(bucketFor(artist), 'Classic Rock', artist);
  }
  assert.equal(bucketOf('nu metal'), 'Hard Rock');
  assert.equal(bucketOf('alternative metal'), 'Hard Rock');
  assert.equal(bucketOf('thrash metal'), 'Metal');
  assert.equal(bucketOf('blues rock'), 'Classic Rock');
  assert.equal(bucketOf('symphonic rock'), 'Classic Rock');
  assert.equal(bucketOf('progressive metal'), 'Metal');
  assert.equal(bucketOf('rock'), 'Rock');
  // Bare "rock" joins whichever of its specific children leads, and Rock wins only on its own.
  const g = 'g';
  assert.equal(
    primaryBucket({
      artist: [
        { tag: 'rock', count: 40, genre_mbid: g },
        { tag: 'classic rock', count: 5, genre_mbid: g },
        { tag: 'pop', count: 30, genre_mbid: g },
      ],
    }),
    'Classic Rock',
  );
  assert.equal(
    primaryBucket({
      recording: [
        { tag: 'alternative rock', count: 6, genre_mbid: g },
        { tag: 'rock', count: 3, genre_mbid: g },
      ],
      artist: [{ tag: 'hard rock', count: 1, genre_mbid: g }],
    }),
    'Rock',
  );
  assert.equal(primaryBucket({ artist: [{ tag: 'rock', count: 9, genre_mbid: g }] }), 'Rock');
});

test("Apple's catch-all genres decide only for records with no curated genre", () => {
  const unbucketed = { artist: [{ tag: 'new romantic', count: 3, genre_mbid: 'g' }] };
  assert.equal(primaryBucket(unbucketed, 'Alternative'), null);
  assert.equal(primaryBucket(unbucketed, 'Pop'), null);
  assert.equal(primaryBucket(unbucketed, 'Singer/Songwriter'), 'Folk');
  assert.equal(primaryBucket(undefined, 'Alternative'), 'Rock');
});

test('older records tagged soft rock or yacht rock are Classic Rock even when pop leads', () => {
  for (const [artist, title] of [
    ['Gino Vannelli', ''],
    ['Loggins & Messina', ''],
    ['Michael McDonald', ''],
    ['Andy Gibb', ''],
    ['Daryl Hall', 'Rich Girl'],
    ['Daryl Hall', 'Sara Smile'],
    ['Andrew Gold', ''],
  ]) {
    assert.equal(bucketFor(artist as string, title), 'Classic Rock', `${artist} ${title}`);
  }
  // No rock tag of any kind: the era alone does not move a pop record.
  assert.equal(bucketFor('a‐ha'), 'Pop');
  assert.equal(bucketFor('Maria Muldaur'), 'Pop');
  // The same tags on a recent record leave it in Pop.
  const g = 'g';
  const tags = {
    recording: [
      { tag: 'pop', count: 4, genre_mbid: g },
      { tag: 'soft rock', count: 2, genre_mbid: g },
    ],
  };
  assert.equal(primaryBucket(tags, null, 1978), 'Classic Rock');
  assert.equal(primaryBucket(tags, null, 2014), 'Pop');
  assert.equal(primaryBucket(tags), 'Pop');
});

test('pop rock votes for Pop', () => {
  assert.equal(bucketOf('pop rock'), 'Pop');
  assert.equal(bucketFor('Bastille', 'Good Grief'), 'Pop');
  assert.equal(bucketFor('Bastille', 'Fake It'), 'Pop');
  assert.equal(bucketFor('The Script'), 'Pop');
  assert.equal(bucketFor('Queen'), 'Classic Rock');
});

test("a record's year is its first release, not the reissue ListenBrainz names", () => {
  // Andy Gibb, "I Just Want to Be Your Everything": first released 1977, shown on a 2013 set.
  const candidate = fromMetadata(
    'dec5fe3b-793d-4f0e-8467-2c59f2c8d06c',
    {
      'dec5fe3b-793d-4f0e-8467-2c59f2c8d06c': {
        artist: { name: 'Andy Gibb' },
        recording: { name: 'I Just Want to Be Your Everything', first_release_date: '1977-01-01' },
        release: { name: 'Flowing Rivers', year: 2013 },
      },
    } as unknown as LbRecordingMetadata,
    'similar-recordings',
  );
  assert.equal(candidate?.year, 1977);
});

const byMbid = (prefix: string) => {
  const entry = Object.entries(REAL).find(([mbid]) => mbid.startsWith(prefix))?.[1];
  assert.ok(entry, prefix);
  return entry;
};
/** The bucket with a first-release year that is known (confirmed). */
const confirmedIn = (prefix: string, year: number) =>
  decideBucket(byMbid(prefix).tags, null, { confirmed: year, bound: year, source: 'test' }).bucket;

test('hard rock before 1990 is Classic Rock; Classic Rock from 1990 on is Rock', () => {
  assert.equal(confirmedIn('4a04000c', 1974), 'Classic Rock', 'Queen, "Some Day One Day"');
  assert.equal(
    confirmedIn('5458bd09', 1973),
    'Classic Rock',
    'Alice Cooper, "Raped and Freezin\'"',
  );
  // An outtake first released in 2026 is dated by that release.
  assert.equal(confirmedIn('d111a0a8', 2026), 'Hard Rock', 'Queen, "Takes 4 & 9"');
  assert.equal(confirmedIn('ec87b2e6', 2025), 'Rock', 'Tame Impala, "Loser"');
  assert.equal(confirmedIn('ed8e1355', 2021), 'Rock', 'Greta Van Fleet, "Built by Nations"');
  // The boundary year: the same tags stay Classic Rock in 1989 and are Rock from 1990.
  assert.equal(confirmedIn('ed8e1355', 1989), 'Classic Rock');
  assert.equal(confirmedIn('ed8e1355', 1990), 'Rock');
  assert.equal(confirmedIn('0ef71f4a', 2008), 'Hard Rock', 'Staind');
  assert.equal(confirmedIn('624437e6', 2002), 'Hard Rock', 'Seether');
  assert.equal(confirmedIn('3e009ceb', 1974), 'Pop', 'Maria Muldaur has no rock tag');
});

test('a year that may be a reissue decides only what it can; the rest asks for the first release', () => {
  // ListenBrainz dates these by reissues (1990, 1996, 1990); their first releases are 1976,
  // 1976 and 1982 (MusicBrainz).
  for (const [prefix, reissue, first] of [
    ['eaaf5c69', 1990, 1976],
    ['57151267', 1996, 1976],
    ['eb686af1', 1990, 1982],
  ] as const) {
    const unsure = decideBucket(byMbid(prefix).tags, null, {
      confirmed: null,
      bound: reissue,
      source: 'release',
    });
    assert.equal(unsure.bucket, 'Pop', prefix);
    assert.equal(unsure.yearUncertain, true, `${prefix} needs its first-release year`);
    assert.equal(confirmedIn(prefix, first), 'Classic Rock', prefix);
  }
  // A release year before 1990 is enough for a "before 1990" claim: the song is no later.
  const early = decideBucket(byMbid('5458bd09').tags, null, {
    confirmed: null,
    bound: 1975,
    source: 'store',
  });
  assert.deepEqual([early.bucket, early.yearUncertain], ['Classic Rock', false]);
  // A late release year is not enough for a "from 1990" claim: it may be a reissue.
  const late = decideBucket(byMbid('ec87b2e6').tags, null, {
    confirmed: null,
    bound: 2025,
    source: 'store',
  });
  assert.equal(late.yearUncertain, true);
  // With no year at all the claims are not applied, and that is reported.
  const none = decideBucket(byMbid('4a04000c').tags, null, null);
  assert.deepEqual([none.bucket, none.yearUncertain], ['Hard Rock', true]);
});

test('a pop record moves to Classic Rock only when its own rock tags are a real share of its pop', () => {
  // Michael Jackson, "Human Nature" (1982): Pop 151; Classic Rock 8, of which 5 is a bare
  // "rock" siding with it and 3 one "aor" tag. A stray tag does not make it soft rock.
  assert.equal(confirmedIn('40a43f5e', 1982), 'Pop', 'Human Nature');
  const human = decideBucket(byMbid('40a43f5e').tags, null, 1982);
  assert.deepEqual([human.claimedBy, human.shortClaims], [null, ['Classic Rock']]);
  // Soft rock acts still move: Andrew Gold (own share 0.71), Hall and Oates (0.25), and the
  // nearest to the line, Andy Gibb (0.14) and Captain and Tennille (0.10).
  assert.equal(confirmedIn('57151267', 1976), 'Classic Rock', 'Lonely Boy');
  assert.equal(confirmedIn('eaaf5c69', 1976), 'Classic Rock', 'Rich Girl');
  assert.equal(confirmedIn('dec5fe3b', 1977), 'Classic Rock', 'Andy Gibb');
  assert.equal(confirmedIn('8f3bb719', 1975), 'Classic Rock', 'Love Will Keep Us Together');
});

test('a claim\'s "minShare" is checked and needs "whenTagged"', () => {
  const claim = (extra: Record<string, unknown>) =>
    parseDefinitions(
      [
        {
          name: 'Soft',
          tags: ['soft rock'],
          claims: [{ from: 'Pop', yearBefore: 1990, ...extra }],
        },
      ],
      'test',
    )[0]?.claims?.[0];
  assert.throws(() => claim({ whenTagged: 'self', minShare: 2 }), /minShare/);
  assert.throws(() => claim({ minShare: 0.1 }), /whenTagged/);
  assert.equal(claim({ whenTagged: 'self' })?.minShare, 0.05);
  assert.equal(claim({ whenTagged: 'self', minShare: 0 })?.minShare, 0);
});

test("a bucket's strongest tag on a record, a parent's bare name siding with its child", () => {
  // Chevelle, "Saferwaters": alternative rock 3 on the release group (6 points) against
  // alternative metal 5 on the artist (5).
  assert.equal(strongestTagIn(byMbid('f1840b90').tags, 'Rock'), 'alternative rock');
  assert.equal(strongestTagIn(byMbid('f1840b90').tags, 'Hard Rock'), 'alternative metal');
  assert.equal(strongestTagIn(byMbid('f1840b90').tags, 'Pop'), null);
});
