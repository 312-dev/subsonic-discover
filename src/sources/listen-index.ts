/**
 * The "heard" index: every track in the user's ListenBrainz history, reduced to match keys
 * and stored in the `heard` table.
 *
 * ListenBrainz has no "have I heard this" endpoint, so the history is walked once, newest
 * first, 1000 listens per page, and held locally. Later refreshes only walk down to the newest
 * listen already indexed. Progress is checkpointed after every page (`listen_state`), so an
 * interrupted first walk resumes from the oldest listen it reached.
 *
 * The walk runs in passes of `PAGES_PER_PASS` pages with a pause between them: measured
 * against the live service, a connection is dropped after about thirty pages fetched back to
 * back even while the rate-limit headers show room to spare.
 */
import { transaction, type Db } from '../db.ts';
import { sleep } from '../http.ts';
import { logger } from '../log.ts';
import { matchKey, trackKeys } from '../discovery/normalize.ts';
import type { ListenBrainzClient } from './listenbrainz.ts';
import type { LbListen } from './listenbrainz-types.ts';

const log = logger('history');

export const PAGES_PER_PASS = 20;
const PAGE_SIZE = 1000;

export interface ListenState {
  username: string;
  latestTs: number;
  oldestTs: number | null;
  complete: boolean;
  indexedCount: number;
  listenCount: number;
}

export interface WalkOptions {
  pauseMs?: number;
  maxFailures?: number;
  failurePauseMs?: number;
  signal?: AbortSignal;
}

export function readListenState(db: Db, username: string): ListenState | null {
  const row = db.prepare('SELECT * FROM listen_state WHERE username = ?').get(username) as
    | {
        username: string;
        latest_ts: number;
        oldest_ts: number | null;
        complete: number;
        indexed_count: number;
        listen_count: number;
      }
    | undefined;
  if (!row) {
    return null;
  }
  return {
    username: row.username,
    latestTs: row.latest_ts,
    oldestTs: row.oldest_ts,
    complete: row.complete === 1,
    indexedCount: row.indexed_count,
    listenCount: row.listen_count,
  };
}

function writeListenState(db: Db, state: ListenState): void {
  db.prepare(
    `INSERT INTO listen_state (username, latest_ts, oldest_ts, complete, indexed_count, listen_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(username) DO UPDATE SET latest_ts = excluded.latest_ts, oldest_ts = excluded.oldest_ts,
       complete = excluded.complete, indexed_count = excluded.indexed_count,
       listen_count = excluded.listen_count, updated_at = excluded.updated_at`,
  ).run(
    state.username,
    state.latestTs,
    state.oldestTs,
    state.complete ? 1 : 0,
    state.indexedCount,
    state.listenCount,
    Date.now(),
  );
}

/** The keys one listen is recognised by: its recording MBID and every credit form. */
export function listenKeys(listen: LbListen): string[] {
  const meta = listen.track_metadata;
  const keys = trackKeys(meta.artist_name, meta.track_name).map((key) => `t:${key}`);
  const mbid = meta.mbid_mapping?.recording_mbid ?? meta.additional_info?.recording_mbid;
  if (mbid) {
    keys.push(`m:${mbid}`);
  }
  return keys;
}

export function addHeardKeys(db: Db, keys: Iterable<string>): void {
  const insert = db.prepare('INSERT OR IGNORE INTO heard (key) VALUES (?)');
  for (const key of keys) {
    insert.run(key);
  }
}

/**
 * Records a play submitted through this server. Stored under an `l:` prefix so it survives a
 * change of ListenBrainz account, which clears the `m:` and `t:` keys.
 */
export function addLocalPlay(db: Db, artist: string, title: string): void {
  db.prepare('INSERT OR IGNORE INTO heard (key) VALUES (?)').run(`l:${matchKey(artist, title)}`);
}

/** Every heard key, loaded into memory for filtering. */
export function loadHeard(db: Db): Set<string> {
  const rows = db.prepare('SELECT key FROM heard').all() as Array<{ key: string }>;
  return new Set(rows.map((row) => row.key));
}

export function isHeard(
  heard: Set<string>,
  item: { artist: string; title: string; recordingMbid?: string | null },
): boolean {
  if (item.recordingMbid && heard.has(`m:${item.recordingMbid}`)) {
    return true;
  }
  if (heard.has(`l:${matchKey(item.artist, item.title)}`)) {
    return true;
  }
  return trackKeys(item.artist, item.title).some((key) => heard.has(`t:${key}`));
}

/**
 * Brings the heard index up to date for `username`.
 *
 * First the listens newer than the stored high-water mark, then (if the first walk has not
 * reached the beginning of history) further back from the oldest listen indexed. Each page is
 * committed before the next is requested. Returns the state after the walk; a walk that keeps
 * failing stops early and leaves a partial but correct index.
 */
export async function syncListenIndex(
  db: Db,
  lb: ListenBrainzClient,
  username: string,
  options: WalkOptions = {},
): Promise<ListenState> {
  const pauseMs = options.pauseMs ?? 20_000;
  const maxFailures = options.maxFailures ?? 5;
  const failurePauseMs = options.failurePauseMs ?? 30_000;

  let state = readListenState(db, username);
  if (!state) {
    // A different ListenBrainz account means a different history; start over.
    transaction(db, () => {
      db.exec("DELETE FROM heard WHERE key LIKE 'm:%' OR key LIKE 't:%'");
      db.exec('DELETE FROM listen_state');
    });
    state = {
      username,
      latestTs: 0,
      oldestTs: null,
      complete: false,
      indexedCount: 0,
      listenCount: 0,
    };
  }
  state.listenCount = await lb.listenCount(username);
  const current = state;
  const previousLatest = current.latestTs;

  const commitPage = (page: LbListen[], direction: 'up' | 'down') => {
    transaction(db, () => {
      addHeardKeys(db, page.flatMap(listenKeys));
      current.indexedCount += page.length;
      current.latestTs = Math.max(current.latestTs, page[0]?.listened_at ?? 0);
      if (direction === 'down' || current.oldestTs === null) {
        const oldest = page[page.length - 1]?.listened_at ?? null;
        if (oldest !== null && (current.oldestTs === null || oldest < current.oldestTs)) {
          current.oldestTs = oldest;
        }
      }
      writeListenState(db, current);
    });
  };

  // Catch-up: everything newer than the previous high-water mark.
  if (previousLatest > 0) {
    let cursor: number | null = null;
    for (;;) {
      const page = await lb.listens(username, cursor, PAGE_SIZE);
      const kept = page.filter((listen) => listen.listened_at > previousLatest);
      if (kept.length > 0) {
        commitPage(kept, 'up');
      }
      if (page.length === 0 || kept.length < page.length) {
        break;
      }
      cursor = page[page.length - 1]?.listened_at ?? null;
    }
  }

  // Backfill: the rest of history, from the oldest listen reached so far.
  let failures = 0;
  let pagesThisPass = 0;
  let lastLogged = 0;
  while (!current.complete) {
    options.signal?.throwIfAborted();
    if (pagesThisPass >= PAGES_PER_PASS) {
      log.info('history walk pausing between passes', {
        indexed: current.indexedCount,
        total: current.listenCount,
        seconds: pauseMs / 1000,
      });
      await sleep(pauseMs, options.signal);
      pagesThisPass = 0;
    }
    let page: LbListen[];
    try {
      page = await lb.listens(username, current.oldestTs, PAGE_SIZE);
    } catch (error) {
      failures += 1;
      if (failures >= maxFailures) {
        log.warn('history walk stopped early; the heard filter uses what was read', {
          indexed: current.indexedCount,
          total: current.listenCount,
          error,
        });
        break;
      }
      log.warn('history page failed, retrying after a pause', { attempt: failures, error });
      await sleep(failurePauseMs, options.signal);
      pagesThisPass = 0;
      continue;
    }
    failures = 0;
    pagesThisPass += 1;
    if (page.length === 0) {
      current.complete = true;
      writeListenState(db, current);
      break;
    }
    commitPage(page, 'down');
    if (current.indexedCount - lastLogged >= 10_000) {
      lastLogged = current.indexedCount;
      log.info('history walk progress', {
        indexed: current.indexedCount,
        total: current.listenCount,
      });
    }
  }
  log.info('history index ready', {
    indexed: current.indexedCount,
    total: current.listenCount,
    complete: current.complete,
  });
  return current;
}
