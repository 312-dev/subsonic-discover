/**
 * Recent listens by artist, counted by the history walk for the New Releases playlist: the
 * count fills in over an index that was already complete, says how far it has got until it
 * covers the window, skips the unknown artist, and keeps nothing older than the window.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openDb } from '../src/db.ts';
import { artistListenCounts, syncListenIndex } from '../src/sources/listen-index.ts';
import type { ListenBrainzClient } from '../src/sources/listenbrainz.ts';
import type { LbListen } from '../src/sources/listenbrainz-types.ts';

const DAY = 86_400;
const NOW = 1_800_000_000;
const UNKNOWN = '125ec42a-7229-4250-afc5-e057484327fe';

const listen = (daysAgo: number, artist: string, mbids: string[]): LbListen => ({
  listened_at: NOW - daysAgo * DAY,
  track_metadata: {
    artist_name: artist,
    track_name: `Song ${daysAgo}`,
    mbid_mapping: mbids.length > 0 ? { artist_mbids: mbids } : undefined,
  },
});

/** Newest first, as ListenBrainz answers. */
const HISTORY: LbListen[] = [
  listen(1, 'Band A', ['a-mbid']),
  listen(2, 'Band A feat. Guest', ['a-mbid', 'guest-mbid']),
  listen(3, '[unknown]', [UNKNOWN]),
  listen(5, 'Band B', []),
  listen(20, 'Band A', ['a-mbid']),
  listen(40, 'Band A', ['a-mbid']),
  listen(400, 'Band C', ['c-mbid']),
];

/** A ListenBrainz client over `HISTORY`, two listens a page; `failFrom` pages on throw. */
function fakeLb(failFrom = Number.POSITIVE_INFINITY) {
  let pages = 0;
  return {
    get pages() {
      return pages;
    },
    client: {
      listenCount: async () => HISTORY.length,
      listens: async (_user: string, maxTs: number | null) => {
        pages += 1;
        if (pages >= failFrom) {
          throw new Error('connection reset');
        }
        return HISTORY.filter((l) => maxTs === null || l.listened_at < maxTs).slice(0, 2);
      },
    } as unknown as ListenBrainzClient,
  };
}

const quick = { pauseMs: 0, failurePauseMs: 0, maxFailures: 1, now: () => NOW * 1000 };

test('recent listens are counted over a complete index, and are not ready until they cover the window', async () => {
  const db = openDb(':memory:');
  // An index walked before recent listens were counted.
  const first = await syncListenIndex(db, fakeLb().client, 'u', quick);
  assert.equal(first.complete, true);
  assert.equal(first.artistsFromTs, null);
  assert.deepEqual(artistListenCounts(db, 'u', 30, NOW * 1000), {
    ready: false,
    countedFromTs: null,
    windowFromTs: NOW - 30 * DAY,
  });

  // The count starts at the newest listen and stops when ListenBrainz keeps failing: the
  // first page (two listens, back to 2 days ago) is kept, and the counts say how far it got.
  const failing = fakeLb(3);
  await syncListenIndex(db, failing.client, 'u', { ...quick, recentDays: 30 });
  const partial = artistListenCounts(db, 'u', 30, NOW * 1000);
  assert.equal(partial.ready, false);
  assert.equal(!partial.ready && partial.countedFromTs, NOW - 2 * DAY);

  // The next walk carries on from there and reaches past the window.
  await syncListenIndex(db, fakeLb().client, 'u', { ...quick, recentDays: 30 });
  const counted = artistListenCounts(db, 'u', 30, NOW * 1000);
  assert.ok(counted.ready);
  assert.deepEqual(Object.fromEntries(counted.counts), {
    'm:a-mbid': { window: 3, recent: 3 },
    'm:guest-mbid': { window: 1, recent: 1 },
    'n:band a': { window: 3, recent: 3 },
    'n:band a feat guest': { window: 1, recent: 1 },
    'n:band b': { window: 1, recent: 1 },
  });
  // Nothing older than the window is kept, and the unknown artist is never counted.
  const rows = db.prepare('SELECT artist, listened_at FROM artist_listens').all() as Array<{
    artist: string;
    listened_at: number;
  }>;
  assert.ok(rows.every((row) => row.listened_at >= NOW - 30 * DAY));
  assert.ok(rows.every((row) => !row.artist.includes(UNKNOWN) && row.artist !== 'n:'));
});

test('a longer window counts further back; the last 90 days are counted apart; no window empties the table', async () => {
  const db = openDb(':memory:');
  // A first walk with a window counts as it goes and needs no walk of its own.
  const lb = fakeLb();
  await syncListenIndex(db, lb.client, 'u', { ...quick, recentDays: 30 });
  assert.equal(lb.pages, 5, 'four pages of history and the empty page that ends it');
  await syncListenIndex(db, fakeLb().client, 'u', { ...quick, recentDays: 365 });
  const year = artistListenCounts(db, 'u', 365, NOW * 1000);
  assert.ok(year.ready);
  assert.deepEqual(year.counts.get('m:a-mbid'), { window: 4, recent: 4 });
  assert.equal(year.counts.get('m:c-mbid'), undefined, '400 days ago is outside the window');
  const quarter = artistListenCounts(db, 'u', 30, NOW * 1000);
  assert.ok(quarter.ready);
  assert.deepEqual(quarter.counts.get('m:a-mbid'), { window: 3, recent: 3 });

  await syncListenIndex(db, fakeLb().client, 'u', quick);
  assert.equal(artistListenCounts(db, 'u', 30, NOW * 1000).ready, false);
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM artist_listens').get() as { n: number }).n,
    0,
  );
});
