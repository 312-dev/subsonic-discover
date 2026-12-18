import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  artistMatches,
  pickHit,
  pickOriginal,
  titleMatches,
  versionMismatch,
} from '../src/preview/match.ts';
import { parseAppleMusicUrl, artworkAtSize } from '../src/preview/itunes.ts';

const hit = (artist: string, title: string, album = 'Album') => ({ artist, title, album });

test('obvious wrong versions are rejected', () => {
  const wanted = { artist: 'Radiohead', title: 'Karma Police' };
  assert.equal(
    versionMismatch(hit('Karaoke Hits', 'Karma Police (Karaoke Version)'), wanted),
    'karaoke',
  );
  assert.equal(
    versionMismatch(hit('Various', 'Karma Police', 'A Tribute to Radiohead'), wanted),
    'tribute',
  );
  assert.equal(
    versionMismatch(hit('Studio Band', 'Karma Police (Made Famous by Radiohead)'), wanted),
    'made famous',
  );
  assert.equal(versionMismatch(hit('Radiohead', 'Karma Police (Live)'), wanted), 'live');
  assert.equal(
    versionMismatch(hit('Radiohead', 'Karma Police', 'Live at the BBC'), wanted),
    'live',
  );
  assert.equal(
    versionMismatch(hit('Rockabye Baby!', 'Karma Police', 'Lullaby Renditions'), wanted),
    'lullaby',
  );
  assert.equal(versionMismatch(hit('Radiohead', 'Karma Police'), wanted), null);
});

test("an artist's re-recording of its own hit is not the original", () => {
  const wanted = { artist: 'Bill Haley & His Comets', title: 'Rock Around the Clock' };
  for (const [title, album] of [
    ['Rock Around the Clock (Re-Recorded)', 'Greatest Hits'],
    ['Rock Around the Clock (Rerecorded Version)', 'Hits'],
    ['Rock Around the Clock', 'Rock Around the Clock (New Recording)'],
    ['Rock Around the Clock (Re-Record)', 'Good Golly Miss Molly'],
  ] as const) {
    assert.equal(
      versionMismatch(hit('Bill Haley & His Comets', title, album), wanted),
      're-recorded',
    );
  }
  assert.equal(
    versionMismatch(hit('Bill Haley & His Comets', 'Rock Around the Clock', 'Decca Hits'), wanted),
    null,
  );
});

test('a version marker the request itself carries is allowed', () => {
  assert.equal(
    versionMismatch(hit('Nirvana', 'About a Girl (Live)', 'MTV Unplugged in New York'), {
      artist: 'Nirvana',
      title: 'About a Girl (Live)',
      album: 'MTV Unplugged in New York',
    }),
    null,
  );
  // An album called "Live Through This" is not a live recording.
  assert.equal(
    versionMismatch(hit('Hole', 'Doll Parts', 'Live Through This'), {
      artist: 'Hole',
      title: 'Doll Parts',
    }),
    null,
  );
  assert.equal(
    versionMismatch(hit('Oasis', 'Live Forever'), { artist: 'Oasis', title: 'Live Forever' }),
    null,
  );
});

test('artist and title matching', () => {
  assert.equal(artistMatches('Santana & Rob Thomas', 'Santana'), true);
  assert.equal(artistMatches('Beyoncé', 'Beyonce'), true);
  assert.equal(artistMatches('Radiohead Tribute Band', 'Radiohead'), false);
  assert.equal(titleMatches('Karma Police - Remastered', 'Karma Police'), true);
  assert.equal(titleMatches('Karma', 'Karma Police'), false);
});

test('pickHit skips a karaoke hit ranked first and prefers an exact title', () => {
  const wanted = { artist: 'Radiohead', title: 'Karma Police' };
  const picked = pickHit(
    [
      hit('Karaoke Hits', 'Karma Police (Karaoke)'),
      hit('Radiohead', 'Karma Police - Remastered'),
      hit('Radiohead', 'Karma Police'),
    ],
    wanted,
  );
  assert.equal(picked?.title, 'Karma Police');
  assert.equal(pickHit([hit('Someone Else', 'Karma Police')], wanted), null);
});

test('Apple Music links and artwork sizes', () => {
  assert.deepEqual(parseAppleMusicUrl('https://music.apple.com/gb/song/1097861836'), {
    id: '1097861836',
    storefront: 'gb',
  });
  assert.deepEqual(parseAppleMusicUrl('https://music.apple.com/us/album/name/123?i=456'), {
    id: '456',
    storefront: 'us',
  });
  assert.equal(parseAppleMusicUrl('https://open.spotify.com/track/x'), null);
  assert.equal(
    artworkAtSize('https://is1-ssl.mzstatic.com/image/thumb/x/634904078164.png/100x100bb.jpg', 300),
    'https://is1-ssl.mzstatic.com/image/thumb/x/634904078164.png/300x300bb.jpg',
  );
});

test('the original is the earliest dated match, the store order between equal dates', () => {
  const wanted = { artist: 'Paul Anka', title: 'Diana' };
  const dated = (title: string, album: string, released: string | null) => ({
    ...hit('Paul Anka', title, album),
    released,
  });
  const hits = [
    dated('Diana', 'Paul Anka Sings His Big 10, Vol. 1', '1990-07-16T07:00:00Z'),
    dated('Diana (Remastered)', 'The Very Best Of Paul Anka', '1957-07-02T07:00:00Z'),
    dated('Diana (Re-Recorded)', '21 Golden Hits', '1957-01-01T07:00:00Z'),
    dated('Diana', 'Sings His Favorites', '1957-07-02T07:00:00Z'),
    dated('Diana', 'No Date', null),
  ];
  assert.equal(pickOriginal(hits, wanted)?.album, 'The Very Best Of Paul Anka');
  assert.equal(
    pickOriginal([hits[4]!, hits[0]!], wanted)?.album,
    'Paul Anka Sings His Big 10, Vol. 1',
  );
  assert.equal(
    pickOriginal(
      [dated('Diana', 'Covers', null)].map((h) => ({ ...h, artist: 'Someone' })),
      wanted,
    ),
    null,
  );
});
