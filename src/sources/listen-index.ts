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
 *
 * The same walk keeps the user's listens of the last `recentDays` days by artist in the
 * `artist_listens` table, for the New Releases playlist's recent-listens rule and the Deezer
 * lanes' seeds: one row per
 * artist key and listen time, so a page read twice counts once (and so do two listens of one
 * artist in the same second, which are mostly a play submitted twice). `artists_from_ts` in
 * `listen_state` is the oldest listen counted; the counts are complete once it reaches back
 * past the window. A first run, or a longer window, walks back from there (or from the newest
 * listen) in the same passes; rows older than the window are deleted after each walk.
 *
 * Each row also records the listen's song (recording MBID and `matchKey`), so the songs of
 * the playlists left out of taste (`taste_excluded`, SD_TASTE_EXCLUDE_PLAYLISTS) are skipped
 * whenever the counts are read; they stay in `heard`.
 */
import { transaction, type Db } from '../db.ts';
import { sleep } from '../http.ts';
import { logger } from '../log.ts';
import { artistVariants, matchKey, trackKeys } from '../discovery/normalize.ts';
import type { ListenBrainzClient } from './listenbrainz.ts';
import type { LbListen } from './listenbrainz-types.ts';

const log = logger('history');

export const PAGES_PER_PASS = 20;
const PAGE_SIZE = 1000;
const DAY_SECONDS = 86_400;
/** MusicBrainz's "[unknown]" artist, which many unrelated listens and releases share. */
const UNKNOWN_ARTIST_MBID = '125ec42a-7229-4250-afc5-e057484327fe';

export interface ListenState {
  username: string;
  latestTs: number;
  oldestTs: number | null;
  complete: boolean;
  indexedCount: number;
  listenCount: number;
  /** The oldest listen counted in `artist_listens`; null before the first count. */
  artistsFromTs: number | null;
}

export interface WalkOptions {
  /**
   * Days of listens to keep by artist (the longest window in use, see `recentWindowDays` in
   * refresh.ts); 0 or absent keeps none and empties the table.
   */
  recentDays?: number;
  /** Milliseconds since the epoch; tests pass a fixed clock. */
  now?: () => number;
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
        artists_from_ts: number | null;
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
    artistsFromTs: row.artists_from_ts,
  };
}

function writeListenState(db: Db, state: ListenState): void {
  db.prepare(
    `INSERT INTO listen_state (username, latest_ts, oldest_ts, complete, indexed_count, listen_count,
       artists_from_ts, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(username) DO UPDATE SET latest_ts = excluded.latest_ts, oldest_ts = excluded.oldest_ts,
       complete = excluded.complete, indexed_count = excluded.indexed_count,
       listen_count = excluded.listen_count, artists_from_ts = excluded.artists_from_ts,
       updated_at = excluded.updated_at`,
  ).run(
    state.username,
    state.latestTs,
    state.oldestTs,
    state.complete ? 1 : 0,
    state.indexedCount,
    state.listenCount,
    state.artistsFromTs,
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

/**
 * The keys an artist is counted under: `m:` and each artist MBID, and `n:` and each name
 * variant (the full credit and its lead artist, see `artistVariants`). The "[unknown]" artist
 * and names that normalize to nothing get no key. A release is matched against a listen
 * through the same keys.
 */
export function artistKeys(mbids: Iterable<string | null | undefined>, name: string): string[] {
  const keys = new Set<string>();
  for (const mbid of mbids) {
    if (mbid && mbid !== UNKNOWN_ARTIST_MBID) {
      keys.add(`m:${mbid}`);
    }
  }
  if (name.trim().toLowerCase() !== '[unknown]') {
    for (const variant of artistVariants(name)) {
      keys.add(`n:${variant}`);
    }
  }
  return [...keys];
}

/** A listen's artist keys: the MBIDs ListenBrainz matched, else those the player sent. */
export function listenArtistKeys(listen: LbListen): string[] {
  const meta = listen.track_metadata;
  const mbids = meta.mbid_mapping?.artist_mbids?.length
    ? meta.mbid_mapping.artist_mbids
    : (meta.additional_info?.artist_mbids ?? []);
  return artistKeys(mbids, meta.artist_name);
}

function addArtistListens(db: Db, page: LbListen[], fromTs: number): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO artist_listens (artist, listened_at, recording, song) VALUES (?, ?, ?, ?)',
  );
  for (const listen of page) {
    if (listen.listened_at >= fromTs) {
      const meta = listen.track_metadata;
      const recording =
        meta.mbid_mapping?.recording_mbid ?? meta.additional_info?.recording_mbid ?? null;
      const song = matchKey(meta.artist_name, meta.track_name);
      for (const key of listenArtistKeys(listen)) {
        insert.run(key, listen.listened_at, recording, song);
      }
    }
  }
}

/**
 * A condition on an `artist_listens` row: its song is not in a playlist left out of taste. A
 * listen and a playlist song are the same by recording MBID when both have one, else by
 * normalized artist and title (`matchKey`).
 */
const NOT_EXCLUDED = `NOT EXISTS (SELECT 1 FROM taste_excluded x
  WHERE (x.recording IS NOT NULL AND x.recording = artist_listens.recording)
     OR (x.song = artist_listens.song AND (x.recording IS NULL OR artist_listens.recording IS NULL)))`;

/** A song of a playlist left out of taste. */
export interface ExcludedSong {
  artist: string;
  title: string;
  recordingMbid?: string | null;
}

/**
 * Replaces the songs left out of taste (SD_TASTE_EXCLUDE_PLAYLISTS). Their listens stay in
 * `artist_listens` and in the heard index, and every count read here skips them, so a change
 * to the playlists takes effect at once and nothing has to be counted again. The songs of the
 * seeded playlists (see `registerSeededSongs`) are kept.
 */
export function setTasteExcluded(db: Db, songs: ExcludedSong[]): void {
  transaction(db, () => {
    db.exec('DELETE FROM taste_excluded WHERE playlist IS NULL');
    const insert = db.prepare('INSERT INTO taste_excluded (song, recording) VALUES (?, ?)');
    for (const song of songs) {
      insert.run(matchKey(song.artist, song.title), song.recordingMbid || null);
    }
  });
}

/** How many songs of SD_TASTE_EXCLUDE_PLAYLISTS are left out of taste. */
export function tasteExcludedCount(db: Db): number {
  return (
    db.prepare('SELECT COUNT(*) AS n FROM taste_excluded WHERE playlist IS NULL').get() as {
      n: number;
    }
  ).n;
}

/**
 * Leaves out of taste, for good, every song the latest committed cycle serves in the given
 * seeded playlists: their listens are not counted (whichever client sent them to ListenBrainz)
 * and they do not make an artist known (see `seededSongKeys`). Returns how many were added.
 * Run it in the transaction that commits the cycle.
 */
export function registerSeededSongs(db: Db, playlistIds: Set<string>): number {
  if (playlistIds.size === 0) {
    return 0;
  }
  const ids = [...playlistIds];
  const rows = db
    .prepare(
      `SELECT DISTINCT e.playlist_id AS playlist, t.match_key AS song, t.recording_mbid AS recording
       FROM playlist_entries e JOIN tracks t ON t.id = e.track_id
       WHERE e.cycle_id = (SELECT MAX(id) FROM cycles WHERE status = 'committed')
         AND e.playlist_id IN (${ids.map(() => '?').join(', ')})`,
    )
    .all(...ids) as Array<{ playlist: string; song: string; recording: string | null }>;
  const known = db.prepare(
    'SELECT 1 FROM taste_excluded WHERE song = ? AND playlist IS NOT NULL LIMIT 1',
  );
  const insert = db.prepare(
    'INSERT INTO taste_excluded (song, recording, playlist) VALUES (?, ?, ?)',
  );
  let added = 0;
  for (const row of rows) {
    if (!known.get(row.song)) {
      insert.run(row.song, row.recording, row.playlist);
      added += 1;
    }
  }
  return added;
}

/** Whether a seeded playlist has served the song with this match key. */
export function isSeededSong(db: Db, song: string): boolean {
  return (
    db
      .prepare('SELECT 1 FROM taste_excluded WHERE song = ? AND playlist IS NOT NULL LIMIT 1')
      .get(song) !== undefined
  );
}

/** The match keys of every song a seeded playlist has served. */
export function seededSongKeys(db: Db): Set<string> {
  const rows = db
    .prepare('SELECT DISTINCT song FROM taste_excluded WHERE playlist IS NOT NULL')
    .all() as Array<{ song: string }>;
  return new Set(rows.map((row) => row.song));
}

/** Listens by one artist key: in the whole window, and in its last `RECENT_DAYS` days. */
export interface ArtistListens {
  window: number;
  recent: number;
}

/** The part of the window weighted above the rest (see new-releases.ts). */
export const RECENT_DAYS = 90;

export type ArtistListenCounts =
  | { ready: true; counts: Map<string, ArtistListens> }
  | {
      ready: false;
      /** The oldest listen counted so far; null when none has been. */
      countedFromTs: number | null;
      /** The first second of the window. */
      windowFromTs: number;
    };

/**
 * The user's listens by artist key in the last `days` days, once the history walk has counted
 * back that far; until then, how far it has got.
 */
export function artistListenCounts(
  db: Db,
  username: string,
  days: number,
  now = Date.now(),
): ArtistListenCounts {
  const nowTs = Math.floor(now / 1000);
  const windowFromTs = nowTs - days * DAY_SECONDS;
  const state = readListenState(db, username);
  const countedFromTs = state?.artistsFromTs ?? null;
  if (countedFromTs === null || countedFromTs > windowFromTs) {
    return { ready: false, countedFromTs, windowFromTs };
  }
  const recentFromTs = nowTs - Math.min(days, RECENT_DAYS) * DAY_SECONDS;
  const rows = db
    .prepare(
      `SELECT artist, COUNT(*) AS window, SUM(listened_at >= ?) AS recent
       FROM artist_listens WHERE listened_at >= ? AND ${NOT_EXCLUDED} GROUP BY artist`,
    )
    .all(recentFromTs, windowFromTs) as Array<{ artist: string; window: number; recent: number }>;
  return {
    ready: true,
    counts: new Map(rows.map((row) => [row.artist, { window: row.window, recent: row.recent }])),
  };
}

/** An artist by normalized name, with its listens in a window and in its last 90 days. */
export interface ArtistByName extends ArtistListens {
  name: string;
}

/**
 * The artists played most in the last `days` days, by normalized name (the `n:` keys, so a
 * credit like "a feat b" is listed apart from "a"), most played first, the last 90 days
 * counting twice. Reads what the history walk has counted so far, newest first, even when it
 * has not reached back over the whole window yet.
 */
export function topArtistsByName(
  db: Db,
  days: number,
  limit: number,
  now = Date.now(),
): ArtistByName[] {
  const nowTs = Math.floor(now / 1000);
  const recentFromTs = nowTs - Math.min(days, RECENT_DAYS) * DAY_SECONDS;
  const rows = db
    .prepare(
      `SELECT substr(artist, 3) AS name, COUNT(*) AS window, SUM(listened_at >= ?) AS recent
       FROM artist_listens WHERE artist LIKE 'n:%' AND listened_at >= ? AND ${NOT_EXCLUDED}
       GROUP BY artist ORDER BY window + recent DESC, name LIMIT ?`,
    )
    .all(recentFromTs, nowTs - days * DAY_SECONDS, limit) as unknown as ArtistByName[];
  return rows.map((row) => ({ ...row }));
}

/**
 * Every artist name with a listen counted in `artist_listens` (songs left out of taste
 * aside), normalized.
 */
export function countedArtistNames(db: Db): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT substr(artist, 3) AS name FROM artist_listens
       WHERE artist LIKE 'n:%' AND ${NOT_EXCLUDED}`,
    )
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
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
 * committed before the next is requested. With `recentDays`, the listens of that many days are
 * also counted by artist: as part of the walk while it runs down from the newest listen, else
 * by a walk of their own back from the oldest one counted. Returns the state after the walk; a
 * walk that keeps failing stops early and leaves a partial but correct index.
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
  const nowTs = Math.floor((options.now?.() ?? Date.now()) / 1000);
  const recentDays = options.recentDays ?? 0;
  /** The first second of the artist-count window; null when none is kept. */
  const windowFromTs = recentDays > 0 ? nowTs - recentDays * DAY_SECONDS : null;

  let state = readListenState(db, username);
  if (!state) {
    // A different ListenBrainz account means a different history; start over.
    transaction(db, () => {
      db.exec("DELETE FROM heard WHERE key LIKE 'm:%' OR key LIKE 't:%'");
      db.exec('DELETE FROM artist_listens');
      db.exec('DELETE FROM listen_state');
    });
    state = {
      username,
      latestTs: 0,
      oldestTs: null,
      complete: false,
      indexedCount: 0,
      listenCount: 0,
      artistsFromTs: null,
    };
  }
  state.listenCount = await lb.listenCount(username);
  const current = state;
  const previousLatest = current.latestTs;

  const commitPage = (page: LbListen[], direction: 'up' | 'down') => {
    transaction(db, () => {
      addHeardKeys(db, page.flatMap(listenKeys));
      if (windowFromTs !== null) {
        // New listens are always counted; a page further back only while the artist counts
        // reach unbroken from the newest listen down to this page.
        const unbroken =
          current.artistsFromTs === null
            ? current.oldestTs === null
            : current.artistsFromTs === current.oldestTs;
        if (direction === 'up' || unbroken) {
          addArtistListens(db, page, windowFromTs);
        }
        if (direction === 'down' && unbroken) {
          current.artistsFromTs = page[page.length - 1]?.listened_at ?? current.artistsFromTs;
        }
      }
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

  let failures = 0;
  let pagesThisPass = 0;
  /**
   * The page of listens before `maxTs`, in passes with a pause between them; null once
   * `maxFailures` pages in a row have failed, after logging `stoppedEarly`.
   */
  const pacedPage = async (
    maxTs: number | null,
    stoppedEarly: string,
  ): Promise<LbListen[] | null> => {
    for (;;) {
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
      try {
        const page = await lb.listens(username, maxTs, PAGE_SIZE);
        failures = 0;
        pagesThisPass += 1;
        return page;
      } catch (error) {
        failures += 1;
        if (failures >= maxFailures) {
          log.warn(stoppedEarly, {
            indexed: current.indexedCount,
            total: current.listenCount,
            error,
          });
          return null;
        }
        log.warn('history page failed, retrying after a pause', { attempt: failures, error });
        await sleep(failurePauseMs, options.signal);
        pagesThisPass = 0;
      }
    }
  };

  // Backfill: the rest of history, from the oldest listen reached so far.
  let lastLogged = 0;
  while (!current.complete) {
    const page = await pacedPage(
      current.oldestTs,
      'history walk stopped early; the heard filter uses what was read',
    );
    if (!page) {
      break;
    }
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

  // Artist counts: back from the oldest listen counted (or the newest listen) to the window.
  if (windowFromTs !== null) {
    while (current.artistsFromTs === null || current.artistsFromTs > windowFromTs) {
      const page = await pacedPage(
        current.artistsFromTs,
        'recent listen count stopped early; it continues with the next refresh',
      );
      if (!page) {
        break;
      }
      transaction(db, () => {
        addArtistListens(db, page, windowFromTs);
        // An empty page is the start of history: everything there is has been counted.
        current.artistsFromTs = page[page.length - 1]?.listened_at ?? 0;
        writeListenState(db, current);
      });
    }
  }
  transaction(db, () => {
    if (windowFromTs === null) {
      db.exec('DELETE FROM artist_listens');
      current.artistsFromTs = null;
    } else {
      db.prepare('DELETE FROM artist_listens WHERE listened_at < ?').run(windowFromTs);
      if (current.artistsFromTs !== null && current.artistsFromTs < windowFromTs) {
        current.artistsFromTs = windowFromTs;
      }
    }
    writeListenState(db, current);
  });
  log.info('history index ready', {
    indexed: current.indexedCount,
    total: current.listenCount,
    complete: current.complete,
    ...(windowFromTs === null
      ? {}
      : { artistsCountedFrom: dateOf(current.artistsFromTs), windowFrom: dateOf(windowFromTs) }),
  });
  return current;
}

function dateOf(ts: number | null): string | null {
  return ts === null ? null : new Date(ts * 1000).toISOString().slice(0, 10);
}
