/**
 * The candidate bank (`candidate_bank`, SD_BANK): genre candidates kept between runs, so a
 * genre playlist chooses from weeks of finds instead of one morning's.
 *
 * A candidate is banked once, by its match key (normalized lead artist and title), with what
 * the genre rules need to place it again later: its curated tags, first-release year, length,
 * ISRCs, store links (an Apple Music or Deezer link finds the preview exactly) and artist MBID.
 * Its genre bucket is never stored: tags and year are read back and the bucket is decided
 * under the vocabulary of the day, so a changed genre definition re-sorts the whole bank.
 *
 * Enrichment happens once, at intake: the flags (holiday, shorter than 75 seconds, a title
 * naming a version such as "live" or "remaster") and whether a preview was found. The AI fit
 * score is not kept here: it is the review's verdict, cached in `ai_verdicts` by recording,
 * playlist and rules (see ai-review.ts), so the bank and the weekly review share it.
 *
 * Expiry: a candidate leaves the bank when it is offered in a playlist, when a build finds it
 * heard, owned or blocked, and `SD_BANK_DAYS` (90) days after it was first banked, so music the
 * lanes stop finding does not linger. A candidate found again by a lane keeps its first date.
 */
import type { Db } from '../db.ts';
import type { Candidate } from '../discovery/candidates.ts';
import { candidateKey } from '../discovery/candidates.ts';
import { hasHolidayTag, isHolidayAppleGenre } from '../discovery/genre.ts';
import { versionWords } from '../preview/match.ts';

const DAY_MS = 86_400_000;

/** Genre playlists leave out recordings shorter than this (see `MIN_LENGTH_MS` in build.ts). */
const SHORT_MS = 75_000;

export interface BankFlags {
  /** A Christmas or holiday genre on the recording or release, or a holiday store genre. */
  holiday?: boolean;
  /** Shorter than 75 seconds, when the length is known. */
  short?: boolean;
  /** The title names a version ("live", "remaster", "edit"): an alternate take of a song. */
  version?: boolean;
}

export interface BankEntry {
  key: string;
  candidate: Candidate;
  lanes: string[];
  /** The playlist id of the bucket the lane was aimed at, when it was aimed. */
  aim: string | null;
  flags: BankFlags;
  /** 'ok' when a preview was found, 'miss' when none was; null before it was looked up. */
  preview: 'ok' | 'miss' | null;
  firstSeen: number;
}

/** The flags of a candidate, decided once at intake. */
export function flagsOf(candidate: Candidate): BankFlags {
  const flags: BankFlags = {};
  if (hasHolidayTag(candidate.tags) || isHolidayAppleGenre(candidate.genre)) {
    flags.holiday = true;
  }
  if (typeof candidate.lengthMs === 'number' && candidate.lengthMs < SHORT_MS) {
    flags.short = true;
  }
  if (versionWords(candidate.title).length > 0) {
    flags.version = true;
  }
  return flags;
}

/** What is kept of a candidate: the fields its genre, year and preview depend on. */
function stored(candidate: Candidate): Candidate {
  return {
    artist: candidate.artist,
    title: candidate.title,
    album: candidate.album,
    recordingMbid: candidate.recordingMbid,
    isrcs: candidate.isrcs,
    urlRels: candidate.urlRels,
    ...(candidate.tags ? { tags: candidate.tags } : {}),
    ...(candidate.artistMbid ? { artistMbid: candidate.artistMbid } : {}),
    ...(candidate.genre ? { genre: candidate.genre } : {}),
    year: candidate.year,
    ...(candidate.firstReleaseYear ? { firstReleaseYear: candidate.firstReleaseYear } : {}),
    ...(candidate.lengthMs ? { lengthMs: candidate.lengthMs } : {}),
    ...(candidate.via ? { via: candidate.via } : {}),
    source: candidate.source,
  };
}

/**
 * Banks candidates found by `lane` (aimed at the playlist `aim`, when aimed). A candidate
 * already banked keeps its first date and gains the lane; a fuller record (a first-release
 * year where there was none) replaces the stored one. Returns how many were new.
 */
export function bankAdd(
  db: Db,
  candidates: Candidate[],
  lane: string,
  aim: string | null,
  now = Date.now(),
): number {
  const read = db.prepare('SELECT candidate, lanes FROM candidate_bank WHERE key = ?');
  const insert = db.prepare(
    `INSERT INTO candidate_bank (key, candidate, lanes, aim, flags, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const update = db.prepare(
    'UPDATE candidate_bank SET candidate = ?, lanes = ?, flags = ?, last_seen = ? WHERE key = ?',
  );
  let added = 0;
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    if (!key.split('|')[1]) {
      continue;
    }
    const row = read.get(key) as { candidate: string; lanes: string } | undefined;
    if (!row) {
      insert.run(
        key,
        JSON.stringify(stored(candidate)),
        JSON.stringify([lane]),
        aim,
        JSON.stringify(flagsOf(candidate)),
        now,
        now,
      );
      added += 1;
      continue;
    }
    const before = JSON.parse(row.candidate) as Candidate;
    const better =
      (!before.firstReleaseYear && candidate.firstReleaseYear) || (!before.tags && candidate.tags)
        ? stored({ ...before, ...candidate })
        : before;
    const lanes = [...new Set([...(JSON.parse(row.lanes) as string[]), lane])];
    update.run(
      JSON.stringify(better),
      JSON.stringify(lanes),
      JSON.stringify(flagsOf(better)),
      now,
      key,
    );
  }
  return added;
}

export function bankEntries(db: Db): BankEntry[] {
  const rows = db
    .prepare(
      'SELECT key, candidate, lanes, aim, flags, preview, first_seen FROM candidate_bank ORDER BY first_seen, key',
    )
    .all() as Array<{
    key: string;
    candidate: string;
    lanes: string;
    aim: string | null;
    flags: string;
    preview: 'ok' | 'miss' | null;
    first_seen: number;
  }>;
  return rows.map((row) => ({
    key: row.key,
    candidate: { ...(JSON.parse(row.candidate) as Candidate), source: `bank:${row.key}` },
    lanes: JSON.parse(row.lanes) as string[],
    aim: row.aim,
    flags: JSON.parse(row.flags) as BankFlags,
    preview: row.preview,
    firstSeen: row.first_seen,
  }));
}

/** Records whether a banked candidate's preview was found. */
export function bankSetPreview(db: Db, key: string, found: boolean, now = Date.now()): void {
  db.prepare('UPDATE candidate_bank SET preview = ?, preview_checked_at = ? WHERE key = ?').run(
    found ? 'ok' : 'miss',
    now,
    key,
  );
}

/**
 * The first-release year of the banked song under `key`, once the replenisher has dated it by
 * the artist's earliest recording (first-release.ts, marked `first-release-dated:` in
 * `mb_cache`); null when the song is not banked or not yet dated, as its year is then only
 * that of the recording its ISRC names.
 */
export function bankFirstReleaseYear(db: Db, key: string): number | null {
  const row = db
    .prepare(
      `SELECT json_extract(b.candidate, '$.firstReleaseYear') AS year FROM candidate_bank b
       JOIN mb_cache m ON m.key = 'first-release-dated:' || b.key
       WHERE b.key = ? AND m.value = 'true'`,
    )
    .get(key) as { year: number | null } | undefined;
  return row?.year ?? null;
}

/** Sets a banked candidate's first-release year and year (see first-release.ts). */
export function bankSetFirstRelease(
  db: Db,
  key: string,
  firstReleaseYear: number,
  year: number | null,
): void {
  const row = db.prepare('SELECT candidate FROM candidate_bank WHERE key = ?').get(key) as
    { candidate: string } | undefined;
  if (row) {
    const candidate = JSON.parse(row.candidate) as Candidate;
    db.prepare('UPDATE candidate_bank SET candidate = ? WHERE key = ?').run(
      JSON.stringify({ ...candidate, year, firstReleaseYear }),
      key,
    );
  }
}

export function bankRemove(db: Db, keys: Iterable<string>): number {
  const remove = db.prepare('DELETE FROM candidate_bank WHERE key = ?');
  let removed = 0;
  for (const key of keys) {
    removed += Number(remove.run(key).changes);
  }
  return removed;
}

/** Deletes candidates first banked more than `days` days ago; returns how many. */
export function bankExpire(db: Db, days: number, now = Date.now()): number {
  return Number(
    db.prepare('DELETE FROM candidate_bank WHERE first_seen < ?').run(now - days * DAY_MS).changes,
  );
}

export function bankSize(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM candidate_bank').get() as { n: number }).n;
}
