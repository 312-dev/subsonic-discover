/**
 * SQLite state, through the built-in `node:sqlite` driver.
 *
 * One file (`<data dir>/subsonic-discover.db`) in WAL mode, so the server and a CLI command can
 * use it at the same time. The schema is versioned with `PRAGMA user_version` and migrated
 * forward on open; see docs/ARCHITECTURE.md for what each table holds.
 */
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ConfigError } from './config.ts';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE tracks (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    provider_track_id TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL,
    album_id TEXT NOT NULL,
    artist_id TEXT NOT NULL,
    year INTEGER,
    genre TEXT,
    track_number INTEGER,
    disc_number INTEGER,
    isrc TEXT,
    recording_mbid TEXT,
    apple_url TEXT,
    preview_url TEXT NOT NULL,
    artwork_url TEXT,
    storefront TEXT,
    match_key TEXT NOT NULL,
    source TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX tracks_match_key ON tracks (match_key);

  CREATE TABLE cycles (
    id INTEGER PRIMARY KEY,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    status TEXT NOT NULL,
    song_count INTEGER,
    stats TEXT,
    error TEXT
  );

  CREATE TABLE playlists (
    cycle_id INTEGER NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    comment TEXT,
    position INTEGER NOT NULL,
    PRIMARY KEY (cycle_id, id)
  );

  CREATE TABLE playlist_entries (
    cycle_id INTEGER NOT NULL,
    playlist_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    track_id TEXT NOT NULL,
    PRIMARY KEY (cycle_id, playlist_id, position)
  );

  CREATE TABLE offered (
    match_key TEXT PRIMARY KEY,
    track_id TEXT NOT NULL,
    cycle_id INTEGER NOT NULL,
    offered_at INTEGER NOT NULL
  );

  CREATE TABLE stars (
    username TEXT NOT NULL,
    track_id TEXT NOT NULL,
    starred_at INTEGER NOT NULL,
    PRIMARY KEY (username, track_id)
  );

  CREATE TABLE ratings (
    username TEXT NOT NULL,
    track_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    rated_at INTEGER NOT NULL,
    PRIMARY KEY (username, track_id)
  );

  CREATE TABLE blocklist (
    match_key TEXT PRIMARY KEY,
    track_id TEXT,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE plays (
    username TEXT NOT NULL,
    track_id TEXT NOT NULL,
    played_at INTEGER NOT NULL
  );
  CREATE INDEX plays_track ON plays (track_id);

  CREATE TABLE heard (key TEXT PRIMARY KEY);

  CREATE TABLE listen_state (
    username TEXT PRIMARY KEY,
    latest_ts INTEGER NOT NULL DEFAULT 0,
    oldest_ts INTEGER,
    complete INTEGER NOT NULL DEFAULT 0,
    indexed_count INTEGER NOT NULL DEFAULT 0,
    listen_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE preview_cache (
    key TEXT PRIMARY KEY,
    result TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE deliveries (
    id INTEGER PRIMARY KEY,
    hook TEXT NOT NULL,
    event TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_status INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX deliveries_due ON deliveries (status, next_attempt_at);

  CREATE TABLE locks (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  // Cover art for album and artist ids from earlier weeks.
  `
  CREATE INDEX tracks_album ON tracks (album_id);
  CREATE INDEX tracks_artist ON tracks (artist_id);
  `,
  // The track each user's client last reported as playing, to time how long it played.
  `
  CREATE TABLE now_playing (
    username TEXT NOT NULL,
    client TEXT NOT NULL,
    track_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    counted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (username, client)
  );
  `,
  // First-release years looked up on MusicBrainz, so a recording is asked about once.
  `
  CREATE TABLE release_years (
    recording_mbid TEXT PRIMARY KEY,
    year INTEGER,
    checked_at INTEGER NOT NULL
  );
  `,
  // When each playlist was last rebuilt: a run rebuilds only the playlists whose schedule is
  // due and copies the others into its cycle unchanged.
  `
  ALTER TABLE playlists ADD COLUMN built_at INTEGER;
  `,
  // The AI review's verdicts, by recording, the rules it was told and the model, so a
  // recording is reviewed once (see ai-review.ts).
  `
  CREATE TABLE ai_verdicts (
    key TEXT NOT NULL,
    rules TEXT NOT NULL,
    model TEXT NOT NULL,
    verdict TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (key, rules, model)
  );
  `,
  // Each recent listen by artist, for the New Releases playlist's recent-listens rule, and how
  // far back the history walk has counted them (see listen-index.ts).
  `
  CREATE TABLE artist_listens (
    artist TEXT NOT NULL,
    listened_at INTEGER NOT NULL,
    PRIMARY KEY (artist, listened_at)
  ) WITHOUT ROWID;
  CREATE INDEX artist_listens_time ON artist_listens (listened_at);
  ALTER TABLE listen_state ADD COLUMN artists_from_ts INTEGER;
  `,
  // Which song each counted listen was, so the songs of the playlists left out of taste
  // (SD_TASTE_EXCLUDE_PLAYLISTS, kept in taste_excluded) are skipped when the counts are read.
  // Rows counted before carry no song: they are deleted and the walk counts the window again.
  `
  DELETE FROM artist_listens;
  ALTER TABLE artist_listens ADD COLUMN recording TEXT;
  ALTER TABLE artist_listens ADD COLUMN song TEXT;
  UPDATE listen_state SET artists_from_ts = NULL;
  CREATE TABLE taste_excluded (song TEXT NOT NULL, recording TEXT);
  CREATE INDEX taste_excluded_song ON taste_excluded (song);
  CREATE INDEX taste_excluded_recording ON taste_excluded (recording);
  `,
  // The AI scout's scores of new artists, by artist, model and prompt version (see
  // ai-scout.ts); a score older than its expiry is asked for again.
  `
  CREATE TABLE ai_artist_scores (
    key TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt INTEGER NOT NULL,
    score INTEGER NOT NULL,
    reason TEXT NOT NULL,
    confidence TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (key, model, prompt)
  );
  `,
  // MusicBrainz answers kept between refreshes, by a key naming the lookup (see
  // discovery/earlier-releases.ts), so a weekly run does not repeat them.
  `
  CREATE TABLE mb_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, checked_at INTEGER NOT NULL);
  `,
  // Each song's energy from 1 to 10 for the energy order, by recording, model and prompt
  // version (see ai-energy.ts).
  `
  CREATE TABLE ai_energy (
    key TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt INTEGER NOT NULL,
    energy INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (key, model, prompt)
  );
  `,
  // The candidate bank: genre candidates kept between runs, each enriched once (see
  // src/bank/store.ts). The genre bucket is not stored: it is recomputed from the stored tags
  // and year under the vocabulary of the day.
  `
  CREATE TABLE candidate_bank (
    key TEXT PRIMARY KEY,
    candidate TEXT NOT NULL,
    lanes TEXT NOT NULL,
    aim TEXT,
    flags TEXT NOT NULL DEFAULT '{}',
    preview TEXT,
    preview_checked_at INTEGER,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  CREATE INDEX candidate_bank_first_seen ON candidate_bank (first_seen);
  `,
  // The songs a seeded playlist served (see refresh.ts), left out of taste for good beside
  // those of SD_TASTE_EXCLUDE_PLAYLISTS (playlist NULL), which are replaced on every read.
  `
  ALTER TABLE taste_excluded ADD COLUMN playlist TEXT;
  `,
  // The preview each fixed playlist track resolved to (see src/discovery/fixed.ts), kept for
  // good so the list serves the same recording every week.
  `
  CREATE TABLE fixed_previews (
    entry TEXT PRIMARY KEY,
    track TEXT NOT NULL,
    resolved_at INTEGER NOT NULL
  );
  `,
];

/**
 * Creates the data directory if needed and proves this process can write to it. A Docker bind
 * mount created by the daemon belongs to root, and the image runs as uid 1000, so this is the
 * usual first-run failure; the message says how to fix it.
 */
export function checkDataDir(dataDir: string): void {
  const uid = process.getuid?.() ?? 'unknown';
  const gid = process.getgid?.() ?? 'unknown';
  try {
    mkdirSync(dataDir, { recursive: true });
    const probe = path.join(dataDir, `.write-test-${process.pid}`);
    writeFileSync(probe, '');
    unlinkSync(probe);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
    throw new ConfigError(
      `the data directory ${dataDir} is not writable by uid ${uid} (gid ${gid}): ${code}. ` +
        `For a bind mount, give it to that user on the host, for example ` +
        `"sudo chown -R ${uid}:${gid} ./data", or use a named Docker volume.`,
    );
  }
}

export function openDb(dataDir: string | ':memory:'): Db {
  let file = ':memory:';
  if (dataDir !== ':memory:') {
    mkdirSync(dataDir, { recursive: true });
    file = path.join(dataDir, 'subsonic-discover.db');
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version += 1) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version] as string);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
}

/** Runs `work` in a transaction, rolling back if it throws. */
export function transaction<T>(db: Db, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/**
 * Takes a named lock shared by every process using this database, or returns false.
 *
 * The lock expires on its own so a crashed process cannot hold it for ever; the holder renews
 * it while it works. `isDead` lets the caller take over sooner from a holder it knows has
 * exited.
 */
export function tryLock(
  db: Db,
  name: string,
  owner: string,
  ttlMs: number,
  isDead: (holder: string) => boolean = () => false,
): boolean {
  const now = Date.now();
  return transaction(db, () => {
    const row = db.prepare('SELECT owner, expires_at FROM locks WHERE name = ?').get(name) as
      { owner: string; expires_at: number } | undefined;
    if (row && row.expires_at > now && row.owner !== owner && !isDead(row.owner)) {
      return false;
    }
    db.prepare(
      'INSERT INTO locks (name, owner, expires_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at',
    ).run(name, owner, now + ttlMs);
    return true;
  });
}

export function releaseLock(db: Db, name: string, owner: string): void {
  db.prepare('DELETE FROM locks WHERE name = ? AND owner = ?').run(name, owner);
}
