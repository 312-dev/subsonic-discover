/**
 * The discovery refresh: one run from sources to a committed cycle.
 *
 *   1. owned index from the library server (optional)
 *   2. heard index from ListenBrainz history (incremental)
 *   3. candidates from every source, hydrated and merged
 *   4. filters: blocked, owned, heard, offered in an earlier week (outside SD_OFFER_WINDOW_DAYS)
 *   5. playlists, resolving previews lazily (a fixed list's tracks resolved once and kept)
 *   6. one transaction writes tracks, playlists and the never-repeat keys, and un-stars
 *      starred tracks that are now in the library
 *
 * The API keeps serving the previous cycle until step 6 commits. A database lock keeps two
 * refreshes (server and CLI) from running at once.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';

import type { Catalog } from './catalog/store.ts';
import { getTrackById, latestCycle, starredSongIds, upsertTrack } from './catalog/store.ts';
import type { RefreshStats, Track } from './catalog/types.ts';
import type { Config } from './config.ts';
import { releaseLock, transaction, tryLock, type Db } from './db.ts';
import Anthropic from '@anthropic-ai/sdk';

import { AiEnergy, orderByEnergy } from './ai-energy.ts';
import { AiReviewer, type ListenerPlaylist, type ReviewClient } from './ai-review.ts';
import {
  AiScout,
  applyScores,
  DROPPED_BELOW,
  leadArtist,
  newArtists,
  type ArtistScore,
  type TasteProfile,
} from './ai-scout.ts';
import {
  buildPlaylists,
  DISCOVER_WEEKLY,
  EARLIER_PICKS,
  EXPLORATION,
  type GenrePlaylistSpec,
  type PlaylistStock,
  type ReviewDraft,
} from './discovery/build.ts';
import {
  candidateBucket,
  candidateKey,
  provenanceOf,
  type Candidate,
} from './discovery/candidates.ts';
import { artistVariants, normalizeName } from './discovery/normalize.ts';
import { resolveFixed } from './discovery/fixed.ts';
import { expandGenre, userGenres, type UserGenres } from './discovery/genres.ts';
import {
  hasHolidayTag,
  isExcludedAppleGenre,
  isHolidayAppleGenre,
  primaryBucket,
} from './discovery/genre.ts';
import type { Vocabulary } from './discovery/vocabulary.ts';
import {
  covers,
  describeScope,
  mergeScopes,
  schedulesCovered,
  unitOf,
  unitsInScope,
  type RefreshScope,
} from './discovery/schedules.ts';
import {
  confirmYears,
  gatherCandidates,
  hydrate,
  laneDepth,
  type GatherContext,
  type Gathered,
} from './discovery/sources.ts';
import { earlierReleases, readCache, writeCache } from './discovery/earlier-releases.ts';
import {
  eligibleReleases,
  fillReleases,
  newReleaseCandidates,
  workScreen,
  type WorkLookups,
  releaseListens,
  windowStart,
  type RecentListens,
} from './discovery/new-releases.ts';
import type { HookDispatcher } from './hooks/dispatcher.ts';
import { logger } from './log.ts';
import { DeezerClient } from './preview/deezer.ts';
import { ItunesClient } from './preview/itunes.ts';
import { PreviewResolver } from './preview/resolver.ts';
import {
  buildLibraryIndex,
  isOwned,
  readPlaylistSongs,
  type LibraryArtist,
  type LibraryIndex,
} from './sources/library.ts';
import {
  artistListenCounts,
  countedArtistNames,
  registerSeededSongs,
  seededSongKeys,
  setTasteExcluded,
  tasteExcludedCount,
  topArtistsByName,
  isHeard,
  loadHeard,
  syncListenIndex,
  type WalkOptions,
} from './sources/listen-index.ts';
import { LastfmClient } from './sources/lastfm.ts';
import { ListenBrainzClient } from './sources/listenbrainz.ts';
import type { LbArtistStat, LbFreshRelease } from './sources/listenbrainz-types.ts';
import { MusicBrainzClient, type MbReleaseTrack } from './sources/musicbrainz.ts';
import { SubsonicClient } from './sources/subsonic-client.ts';
import { careerExcludedCount } from './bank/career.ts';
import { bankAdd, bankEntries, bankExpire, bankRemove } from './bank/store.ts';
import { bankShort, LIBRARY_SEEDS, replenish, type LibrarySeed } from './bank/replenish.ts';

const log = logger('refresh');

/** A week in milliseconds: a seeded playlist's shuffle changes once a week. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const LOCK = 'refresh';
const LOCK_TTL_MS = 2 * 60 * 1000;
const LOCK_RENEW_MS = 30 * 1000;

/** Random per process, so two processes that share a pid (say pid 1) are told apart. */
const INSTANCE = randomUUID();

/** Where a process runs and which process it is, as far as a lock owner needs to know. */
export interface ProcessIdentity {
  host: string;
  /** Linux boot id; `-` elsewhere. */
  boot: string;
  /** Linux pid namespace (`pid:[4026531836]`); `-` elsewhere. */
  pidNs: string;
  pid: number;
  instance: string;
}

function readOr(read: () => string): string {
  try {
    return read().trim() || '-';
  } catch {
    return '-';
  }
}

export function processIdentity(): ProcessIdentity {
  return {
    host: hostname(),
    boot: readOr(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')),
    pidNs: readOr(() => readlinkSync('/proc/self/ns/pid')),
    pid: process.pid,
    instance: INSTANCE,
  };
}

/** A lock owner string: `host|boot|pidns|pid|instance|run`. */
export function lockOwner(identity: ProcessIdentity): string {
  const { host, boot, pidNs, pid, instance } = identity;
  return [host, boot, pidNs, pid, instance, randomUUID()].join('|');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the pid exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * True only when the holder provably exited: it ran on this host, in this boot and pid
 * namespace, under another pid, and that pid no longer exists. Anything else (another host or
 * container, our own pid under another instance id after a restart, an unreadable owner)
 * cannot be checked, and the lock is left to expire.
 */
export function lockHolderDead(
  holder: string,
  self: ProcessIdentity = processIdentity(),
  alive: (pid: number) => boolean = pidAlive,
): boolean {
  const parts = holder.split('|');
  if (parts.length !== 6) {
    return false;
  }
  const [host, boot, pidNs, pidText] = parts;
  const pid = Number(pidText);
  if (host !== self.host || boot !== self.boot || pidNs !== self.pidNs) {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === self.pid) {
    return false;
  }
  return !alive(pid);
}

/**
 * Extends the lock. When another process has taken it (it expired while this one was stalled)
 * the run is aborted, so two refreshes never commit over each other.
 */
export function renewLock(db: Db, owner: string, controller: AbortController): void {
  if (!tryLock(db, LOCK, owner, LOCK_TTL_MS)) {
    controller.abort(new Error('the refresh lock was lost to another process'));
  }
}

export interface Services {
  lb: ListenBrainzClient;
  mb: MusicBrainzClient;
  itunes: ItunesClient;
  deezer: DeezerClient;
  resolver: PreviewResolver;
  /** Set when SD_LASTFM_API_KEY is: the bank's `lastfm` lane and genre tags. */
  lastfm?: LastfmClient | null;
}

export function createServices(db: Db, config: Config): Services {
  const lb = new ListenBrainzClient({
    api: config.endpoints.listenbrainz,
    labs: config.endpoints.listenbrainzLabs,
    token: config.listenbrainzToken,
  });
  const mb = new MusicBrainzClient({ api: config.endpoints.musicbrainz });
  const itunes = new ItunesClient({
    api: config.endpoints.itunes,
    ratePerMinute: config.itunesRatePerMinute,
  });
  const deezer = new DeezerClient({ api: config.endpoints.deezer });
  const resolver = new PreviewResolver(db, itunes, deezer, {
    country: config.itunesCountry,
    deezer: config.previewDeezer,
    hitTtlDays: config.previewCacheDays,
    missTtlDays: config.previewMissDays,
  });
  const lastfm = config.lastfm.apiKey
    ? new LastfmClient({ api: config.endpoints.lastfm, key: config.lastfm.apiKey })
    : null;
  return { lb, mb, itunes, deezer, resolver, lastfm };
}

export interface RefreshDeps {
  db: Db;
  config: Config;
  catalog: Catalog;
  hooks: HookDispatcher;
  services: Services;
  walkOptions?: WalkOptions;
  /** The client for the AI review (SD_AI_REVIEW); the Anthropic SDK's when not given. */
  reviewClient?: ReviewClient;
}

/** Another process holds the refresh lock; `until` is when that lock expires. */
export class RefreshBusyError extends Error {
  override name = 'RefreshBusyError';
  until: number;

  constructor(message: string, until: number) {
    super(message);
    this.until = until;
  }
}

/**
 * The refresh lock when another process holds it and might still be alive. A holder on
 * another host (a container removed with `docker rm -f` leaves its lock behind, and the next
 * container has a new host name) cannot be proved dead, so its lock counts until it expires.
 */
export function heldLock(db: Db): { holder: string; expiresAt: number } | null {
  const row = db.prepare('SELECT owner, expires_at FROM locks WHERE name = ?').get(LOCK) as
    { owner: string; expires_at: number } | undefined;
  if (!row || row.expires_at <= Date.now() || lockHolderDead(row.owner)) {
    return null;
  }
  return { holder: row.owner, expiresAt: row.expires_at };
}

/**
 * A refresh that cannot succeed until the configuration changes, or that ran with every
 * source answering and found nothing new. Retrying soon would not help, so these are not
 * retried on a timer.
 */
export class RefreshFinalError extends Error {
  override name = 'RefreshFinalError';
}

/** Whether a failed refresh is worth retrying soon (an outage rather than a setup problem). */
export function isRetryable(error: unknown): boolean {
  return !(error instanceof RefreshBusyError || error instanceof RefreshFinalError);
}

/** Match keys of blocked songs. */
/** Days of fresh releases read from ListenBrainz: the most it serves. */
const FEED_DAYS = 90;
/** Artists, most played lately first, whose earlier releases the fill looks up. */
const FILL_ARTISTS = 60;
/** Fill candidates read per place left in the playlist (see `FillOptions.limit`). */
const FILL_SLACK = 2;
/** Days a release's track list, and a work's genres and recordings, are reused from `mb_cache`. */
const TRACKS_DAYS = 30;

/**
 * A release's track list with each track's works, from `mb_cache` when read in the last
 * `TRACKS_DAYS` days, else from MusicBrainz. An empty list is not kept: MusicBrainz may not
 * have the tracks yet. The key's `v2` marks lists that carry works; older lists are read again.
 */
export async function cachedReleaseTracks(
  db: Db,
  mb: MusicBrainzClient,
  releaseMbid: string,
): Promise<MbReleaseTrack[]> {
  const now = Date.now();
  const key = `release-tracks-v2:${releaseMbid}`;
  const cached = readCache<MbReleaseTrack[]>(db, key, TRACKS_DAYS, now);
  if (cached) {
    return cached;
  }
  const tracks = await mb.releaseTracks(releaseMbid);
  if (tracks.length > 0) {
    writeCache(db, key, tracks, now);
  }
  return tracks;
}

/** A work's genres and recordings for New Releases' work checks, kept `TRACKS_DAYS` days. */
export function cachedWorkLookups(db: Db, mb: MusicBrainzClient): WorkLookups {
  const cached =
    <T>(prefix: string, ask: (mbid: string) => Promise<T>) =>
    async (mbid: string): Promise<T> => {
      const now = Date.now();
      const hit = readCache<T>(db, `${prefix}:${mbid}`, TRACKS_DAYS, now);
      if (hit !== undefined) {
        return hit;
      }
      const value = await ask(mbid);
      writeCache(db, `${prefix}:${mbid}`, value, now);
      return value;
    };
  return {
    workGenres: cached('work-genres', (mbid) => mb.workGenres(mbid)),
    workRecordings: cached('work-recordings', (mbid) => mb.workRecordings(mbid)),
  };
}

/** Days of recent listens that seed the Deezer lanes. */
export const TASTE_DAYS = 365;
/** Artist names offered as Deezer seeds; the lanes use the first that Deezer knows. */
const DEEZER_SEED_NAMES = 20;

/**
 * Days of listens the history walk keeps by artist: the longest window in use, the New
 * Releases playlist's `recentDays` and `TASTE_DAYS` for the Deezer lanes and the AI scout's
 * taste profile, or 0 when none of them is configured.
 */
export function recentWindowDays(config: Config): number {
  const spec = config.genrePlaylists.find((entry) => entry.kind === 'newReleases');
  return Math.max(
    spec?.kind === 'newReleases' ? spec.recentDays : 0,
    config.deezerLane || config.aiScout.enabled ? TASTE_DAYS : 0,
  );
}

/**
 * Whether a playlist takes the energy order: every one unless its definition says
 * `"energyOrder": false` (for an "auto" entry, every top-genre playlist it makes).
 */
export function energyOrderWanted(config: Config, playlistId: string): boolean {
  const definedIds = new Set(
    config.genrePlaylists.flatMap((spec) => (spec.kind === 'auto' ? [] : [spec.id])),
  );
  for (const spec of config.genrePlaylists) {
    if (spec.energyOrder !== false) {
      continue;
    }
    if (spec.kind !== 'auto' && spec.id === playlistId) {
      return false;
    }
    if (
      spec.kind === 'auto' &&
      playlistId.startsWith('pl-discover-') &&
      playlistId !== DISCOVER_WEEKLY.id &&
      !definedIds.has(playlistId)
    ) {
      return false;
    }
  }
  return true;
}

/** Profile sizes for the AI scout: artists per list, and dropped artists. */
const PROFILE_ARTISTS = 50;
const PROFILE_DROPPED = 25;

/**
 * The AI scout's taste profile, from this app's data only (see ai-scout.ts): the history
 * walk's counts for the last 90 and 365 days, ListenBrainz's all-time artist statistics,
 * the genre ranking when it ran, and all-time top artists the last year barely touched.
 */
export function tasteProfile(db: Db, artistStats: LbArtistStat[], genres: string[]): TasteProfile {
  const year = topArtistsByName(db, TASTE_DAYS, 2000);
  const yearCount = new Map(year.map((artist) => [artist.name, artist.window]));
  const counted = (list: Array<{ name: string; window: number }>) =>
    list.slice(0, PROFILE_ARTISTS).map((artist) => ({ name: artist.name, listens: artist.window }));
  const allTime = artistStats.map((stat) => ({
    name: stat.artist_name,
    listens: stat.listen_count,
  }));
  return {
    last90Days: counted(topArtistsByName(db, 90, PROFILE_ARTISTS)),
    last365Days: counted(year),
    allTime: allTime.slice(0, PROFILE_ARTISTS),
    genres: genres.slice(0, 10),
    dropped: allTime
      .filter((artist) => (yearCount.get(normalizeName(artist.name)) ?? 0) < DROPPED_BELOW)
      .slice(0, PROFILE_DROPPED),
  };
}

/**
 * Whether the listener knows an artist: any credit form of its name has a listen anywhere in
 * their history (the heard index's track and local-play keys), a recent listen, or a song in
 * their library. A listen of a song in `skipSongs` (match keys: the songs a seeded playlist
 * served, see `seededSongKeys`) does not count.
 */
export function knownArtists(
  heard: Set<string>,
  counted: Set<string>,
  library: LibraryIndex | null,
  skipSongs: Set<string> = new Set(),
): (name: string) => boolean {
  const names = new Set<string>();
  for (const key of heard) {
    if ((key.startsWith('t:') || key.startsWith('l:')) && !skipSongs.has(key.slice(2))) {
      names.add(key.slice(2, key.indexOf('|')));
    }
  }
  return (name) =>
    artistVariants(name).some(
      (variant) => names.has(variant) || counted.has(variant) || library?.artistNames.has(variant),
    );
}

/**
 * A seeded playlist's library seeds (`seeded.library`): the library artists whose genre tag
 * falls in its genres, most songs owned first, `LIBRARY_SEEDS` at most, each with the earliest
 * year among its songs in the library, from which the replenisher decides the career rule
 * (see `seedsFor` in replenish.ts). By membership alone: how often they play them is not read.
 */
export function librarySeeds(
  spec: { genres: string[] },
  artists: LibraryArtist[],
  vocabulary: Vocabulary,
): LibrarySeed[] {
  return artists
    .filter((artist) => {
      const bucket = artist.genre ? primaryBucket(undefined, artist.genre, null, vocabulary) : null;
      return bucket !== null && spec.genres.includes(bucket);
    })
    .sort((a, b) => b.tracks - a.tracks)
    .slice(0, LIBRARY_SEEDS)
    .map((artist) => ({ name: artist.name, earliestYear: artist.earliestYear }));
}

/** The ids of the seeded playlists (see `SeededSettings`). */
export function seededPlaylistIds(config: Config): Set<string> {
  return new Set(
    config.genrePlaylists.flatMap((spec) =>
      spec.kind === 'genre' && spec.seeded ? [spec.id] : [],
    ),
  );
}

/**
 * The playlists whose songs Earlier picks never draws from: itself; a seeded playlist, whose
 * songs are kept out of the taste-driven lists; and a fixed list, which serves its songs
 * every week anyway.
 */
export function notEarlierPicksSources(config: Config): Set<string> {
  return new Set([
    EARLIER_PICKS.id,
    ...seededPlaylistIds(config),
    ...config.genrePlaylists.flatMap((spec) => (spec.kind === 'fixed' ? [spec.id] : [])),
  ]);
}

export function blockedKeys(db: Db): Set<string> {
  const rows = db.prepare('SELECT match_key FROM blocklist').all() as Array<{ match_key: string }>;
  return new Set(rows.map((row) => row.match_key));
}

/**
 * Match keys of songs first offered more than `windowDays` days ago, which are not offered
 * again. A song first offered within the window may be: a second refresh in the same week
 * rebuilds that week instead of replacing it. The first-offer time is kept (`INSERT OR
 * IGNORE` on the match key), so offering a song again does not extend its window.
 */
export function offeredKeys(db: Db, windowDays: number, now: number): Set<string> {
  const rows = db
    .prepare('SELECT match_key FROM offered WHERE offered_at < ?')
    .all(now - windowDays * 86_400_000) as Array<{ match_key: string }>;
  return new Set(rows.map((row) => row.match_key));
}

/** How long an unknown first-release year is remembered before MusicBrainz is asked again. */
const UNKNOWN_YEAR_DAYS = 30;

/**
 * First-release years for recordings: from the `release_years` cache, else MusicBrainz (one
 * request a second), whose answers are cached. A known year never changes; an unknown one is
 * asked again after `UNKNOWN_YEAR_DAYS`.
 */
async function firstReleaseYears(
  db: Db,
  mb: MusicBrainzClient,
  mbids: string[],
): Promise<Map<string, number | null>> {
  const years = new Map<string, number | null>();
  const now = Date.now();
  const read = db.prepare('SELECT year, checked_at FROM release_years WHERE recording_mbid = ?');
  const write = db.prepare(
    `INSERT INTO release_years (recording_mbid, year, checked_at) VALUES (?, ?, ?)
     ON CONFLICT (recording_mbid) DO UPDATE SET year = excluded.year, checked_at = excluded.checked_at`,
  );
  let asked = 0;
  for (const mbid of mbids) {
    const row = read.get(mbid) as { year: number | null; checked_at: number } | undefined;
    if (row && (row.year !== null || now - row.checked_at < UNKNOWN_YEAR_DAYS * 86_400_000)) {
      years.set(mbid, row.year);
      continue;
    }
    asked += 1;
    try {
      const year = await mb.firstReleaseYear(mbid);
      write.run(mbid, year, now);
      years.set(mbid, year);
    } catch (error) {
      log.warn('first-release year lookup failed', { mbid, error });
      years.set(mbid, null);
    }
  }
  log.info('first-release years', { wanted: mbids.length, fromCache: mbids.length - asked, asked });
  return years;
}

/**
 * The listener's genre playlists for the review: every configured one and every one drafted
 * this run (top-genre playlists), by name.
 */
export function listenerPlaylists(config: Config, drafts: ReviewDraft[]): ListenerPlaylist[] {
  const byName = new Map<string, ListenerPlaylist>();
  for (const spec of config.genrePlaylists) {
    if (spec.kind === 'genre') {
      byName.set(spec.name, {
        name: spec.name,
        genres: spec.genres,
        years: spec.years,
        ...(spec.eras ? { eras: spec.eras } : {}),
        ...(spec.brief ? { brief: spec.brief } : {}),
      });
    }
  }
  for (const { playlist } of drafts) {
    if (!byName.has(playlist.name)) {
      byName.set(playlist.name, { name: playlist.name, genres: playlist.genres });
    }
  }
  return [...byName.values()];
}

/**
 * When a schedule's playlists were last rebuilt: the newest committed cycle that covered it,
 * or one from before per-playlist schedules (which rebuilt everything); 0 when none.
 */
export function lastScheduleRun(db: Db, key: string): number {
  const rows = db
    .prepare("SELECT finished_at, stats FROM cycles WHERE status = 'committed' ORDER BY id DESC")
    .iterate() as Iterable<{ finished_at: number; stats: string | null }>;
  for (const row of rows) {
    const stats = row.stats ? (JSON.parse(row.stats) as RefreshStats) : null;
    if (!stats?.schedules || stats.schedules.includes(key)) {
      return row.finished_at;
    }
  }
  return 0;
}

export class RefreshJob {
  private readonly deps: RefreshDeps;
  private current: Promise<RefreshStats> | null = null;
  /** The reason the last run failed, for /admin/status. */
  lastError: string | null = null;
  startedAt: number | null = null;
  phase = 'idle';
  /** Whether the last run's history walk failed (the walk resumes separately). */
  walkFailed = false;
  private walking: Promise<void> | null = null;
  private currentScope: RefreshScope = { kind: 'all' };
  private queued: Promise<RefreshStats> | null = null;
  private queuedScope: RefreshScope | null = null;

  constructor(deps: RefreshDeps) {
    this.deps = deps;
  }

  get running(): boolean {
    return this.current !== null;
  }

  /**
   * Starts a refresh of `scope` (everything by default). While one runs in this process, a
   * request it already covers gets that run; any other waits and runs next, merged with other
   * waiting requests. Throws `RefreshBusyError` when another process holds the lock.
   */
  start(reason: string, scope: RefreshScope = { kind: 'all' }): Promise<RefreshStats> {
    if (this.current) {
      if (covers(this.currentScope, scope)) {
        return this.current;
      }
      this.queuedScope = this.queuedScope ? mergeScopes(this.queuedScope, scope) : scope;
      this.queued ??= this.current
        .catch(() => undefined)
        .then(() => {
          const next = this.queuedScope ?? scope;
          this.queued = null;
          this.queuedScope = null;
          return this.start(reason, next);
        });
      return this.queued;
    }
    this.currentScope = scope;
    // A history walk resuming on its own holds the lock; the refresh waits for it.
    const walk = this.walking ?? Promise.resolve();
    const run = walk
      .then(() => this.run(reason, scope))
      .finally(() => {
        this.current = null;
        this.phase = 'idle';
      });
    this.current = run;
    return run;
  }

  private async run(reason: string, scope: RefreshScope): Promise<RefreshStats> {
    const { db, catalog, hooks } = this.deps;
    const owner = lockOwner(processIdentity());
    if (!tryLock(db, LOCK, owner, LOCK_TTL_MS, lockHolderDead)) {
      throw new RefreshBusyError(
        'another process is running a refresh',
        heldLock(db)?.expiresAt ?? Date.now(),
      );
    }
    // Holding the lock means no other refresh is alive, so any cycle still marked running was
    // interrupted (a restart mid-refresh).
    db.prepare(
      "UPDATE cycles SET status = 'failed', error = 'interrupted' WHERE status = 'running'",
    ).run();
    const controller = new AbortController();
    const renew = setInterval(() => renewLock(db, owner, controller), LOCK_RENEW_MS);
    renew.unref();
    const startedAt = Date.now();
    this.startedAt = startedAt;
    this.lastError = null;
    const cycleId = Number(
      db.prepare("INSERT INTO cycles (started_at, status) VALUES (?, 'running')").run(startedAt)
        .lastInsertRowid,
    );
    log.info('refresh started', { reason, cycle: cycleId, scope: describeScope(scope) });
    try {
      const stats = await this.execute(cycleId, startedAt, owner, controller.signal, scope);
      catalog.reload();
      hooks.emit({
        event: 'refresh.completed',
        timestamp: Math.floor(Date.now() / 1000),
        user: null,
        refresh: {
          songCount: stats.songCount,
          playlists: Object.entries(stats.playlists).map(([name, count]) => ({ name, count })),
        },
      });
      log.info('refresh committed', {
        cycle: cycleId,
        seconds: Math.round(stats.durationMs / 1000),
        songs: stats.songCount,
        previousSongs: stats.previousSongCount,
        ...stats.playlists,
      });
      return stats;
    } catch (error) {
      this.lastError = (error as Error).message;
      db.prepare(
        "UPDATE cycles SET status = 'failed', finished_at = ?, error = ? WHERE id = ?",
      ).run(Date.now(), this.lastError, cycleId);
      log.error('refresh failed; the previous playlists stay in place', { error });
      throw error;
    } finally {
      clearInterval(renew);
      releaseLock(db, LOCK, owner);
    }
  }

  /**
   * Continues the listen-history walk outside a refresh, under the refresh lock, after a walk
   * that failed. Returns false when the lock is taken (another refresh or walk); throws when
   * the walk fails again.
   */
  async resumeWalk(): Promise<boolean> {
    const { db, config, services } = this.deps;
    const user = config.listenbrainzUser;
    if (!user || !config.historyWalk) {
      return true;
    }
    if (this.current || this.walking) {
      return false;
    }
    const owner = lockOwner(processIdentity());
    if (!tryLock(db, LOCK, owner, LOCK_TTL_MS, lockHolderDead)) {
      return false;
    }
    const controller = new AbortController();
    const renew = setInterval(() => renewLock(db, owner, controller), LOCK_RENEW_MS);
    renew.unref();
    const walk = syncListenIndex(db, services.lb, user, {
      recentDays: recentWindowDays(config),
      ...this.deps.walkOptions,
      signal: controller.signal,
    }).then((state) => {
      if (!state.complete) {
        throw new Error('the history walk stopped early again');
      }
    });
    this.walking = walk.catch(() => undefined);
    try {
      await walk;
      this.walkFailed = false;
      log.info('history walk resumed and caught up');
      return true;
    } finally {
      clearInterval(renew);
      releaseLock(db, LOCK, owner);
      this.walking = null;
    }
  }

  /**
   * Candidates for a `newReleases` playlist, when the configuration has one: the user's fresh
   * releases on ListenBrainz in its window, by artists played recently (counted by the history
   * walk), from artists in the library when a library server is configured, with their
   * MusicBrainz track lists; when they give fewer tracks than the playlist's size, followed
   * by the fill from earlier in the year (see src/discovery/new-releases.ts).
   */
  private async newReleases(
    ctx: GatherContext,
    library: LibraryIndex | null,
    heard: Set<string>,
    offered: Set<string>,
  ): Promise<Candidate[] | null> {
    const spec = this.deps.config.genrePlaylists.find((entry) => entry.kind === 'newReleases');
    const user = this.deps.config.listenbrainzUser;
    if (!spec || spec.kind !== 'newReleases' || !user) {
      return [];
    }
    try {
      const today = new Date().toISOString().slice(0, 10);
      // The whole feed, 90 days: the week is picked from it, and the fill takes the rest.
      const releases = await ctx.lb.freshReleases(user, FEED_DAYS);
      const inLibrary = library
        ? (artist: string) => artistVariants(artist).some((name) => library.artistNames.has(name))
        : undefined;
      const recent = this.recentListens(user, spec.recentDays, spec.recentListens);
      const eligible = eligibleReleases(releases, spec, today, inLibrary, recent);
      const tracksOf = (mbid: string) => cachedReleaseTracks(this.deps.db, ctx.mb, mbid);
      const leftOut: Record<string, number> = {};
      const screen = workScreen(
        cachedWorkLookups(this.deps.db, ctx.mb),
        { holiday: this.deps.config.excludeHoliday },
        (reason, track, release) => {
          leftOut[reason] = (leftOut[reason] ?? 0) + 1;
          log.info('new release track left out', {
            artist: release.artist_credit_name,
            title: track.title,
            reason,
          });
        },
      );
      let found = await newReleaseCandidates(eligible, spec, today, tracksOf, undefined, screen);
      let fill: LbFreshRelease[] = [];
      if (spec.fillFromYear && recent && found.length < spec.size) {
        // Earlier this year, before the feed: the artists played most lately, on MusicBrainz.
        const artists = [...recent.counts]
          .filter(([key, count]) => key.startsWith('m:') && count.window >= recent.minListens)
          .sort((a, b) => b[1].window + b[1].recent - (a[1].window + a[1].recent))
          .slice(0, FILL_ARTISTS)
          .map(([key]) => key.slice(2));
        const feedStart = windowStart(today, FEED_DAYS);
        const before = new Date(`${feedStart}T00:00:00Z`);
        before.setUTCDate(before.getUTCDate() - 1);
        const earlier = await earlierReleases(
          this.deps.db,
          ctx.mb,
          artists,
          `${today.slice(0, 4)}-01-01`,
          before.toISOString().slice(0, 10),
        );
        fill = fillReleases(releases, earlier, spec, today, recent, inLibrary);
        found = await newReleaseCandidates(
          [...eligible, ...fill],
          spec,
          today,
          tracksOf,
          {
            releases: new Set(fill),
            heard: (track) => isHeard(heard, track),
            offered: (track) => offered.has(candidateKey(track)),
            // Room for previews not found and tracks refused later.
            limit: spec.size * FILL_SLACK,
          },
          screen,
        );
      }
      const hydrated = await hydrate(ctx, found);
      log.info('new releases', {
        listed: releases.length,
        eligible: eligible.length,
        artists: new Set(eligible.map((release) => release.artist_credit_name)).size,
        fill: fill.length,
        candidates: hydrated.length,
        ...leftOut,
        earlierCandidates: hydrated.filter((candidate) => candidate.earlierRelease).length,
        rule: recent ? 'recent listens' : 'all-time listens',
        library: library ? 'filtered' : 'not configured',
      });
      const recentOf = new Map(
        recent
          ? [...eligible, ...fill].map((release) => [
              release.artist_credit_name,
              releaseListens(release, recent.counts).listens,
            ])
          : [],
      );
      for (const candidate of hydrated) {
        log.info('new release candidate', {
          artist: candidate.artist,
          title: candidate.title,
          released: candidate.releaseDate,
          listens: candidate.artistListens,
          ...(recentOf.has(candidate.artist)
            ? { recentListens: recentOf.get(candidate.artist) }
            : {}),
        });
      }
      return hydrated;
    } catch (error) {
      log.warn('new releases failed; the list served before stays until the next run', {
        error,
      });
      return null;
    }
  }

  /**
   * Reads the songs of the playlists left out of taste (SD_TASTE_EXCLUDE_PLAYLISTS) from the
   * library server. With none named the list is emptied; when the server cannot be read the
   * list read last time stays, so a passing outage does not let those songs back into taste.
   */
  private async readTasteExcluded(client: SubsonicClient): Promise<void> {
    const names = this.deps.config.tasteExcludePlaylists;
    if (names.length === 0) {
      setTasteExcluded(this.deps.db, []);
      return;
    }
    try {
      const { songs, missing } = await readPlaylistSongs(client, names);
      if (missing.length > 0) {
        log.warn('playlists named in SD_TASTE_EXCLUDE_PLAYLISTS are not on the library server', {
          missing: missing.join(', '),
        });
      }
      setTasteExcluded(this.deps.db, songs);
      log.info('songs left out of taste', {
        playlists: names.length - missing.length,
        songs: songs.length,
      });
    } catch (error) {
      log.warn('the playlists left out of taste could not be read; the last list read stays', {
        kept: tasteExcludedCount(this.deps.db),
        error,
      });
    }
  }

  /**
   * The user's recent listens by artist for the New Releases rule; null, after one log line
   * saying why, when the history walk is off or has not counted back over the whole window.
   */
  private recentListens(user: string, days: number, minListens: number): RecentListens | null {
    if (!this.deps.config.historyWalk) {
      log.warn(
        'new releases use all-time listens: recent listens are counted by the history walk, and SD_HISTORY_WALK is off',
      );
      return null;
    }
    const counted = artistListenCounts(this.deps.db, user, days);
    if (!counted.ready) {
      const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
      log.warn(
        'new releases use all-time listens this time: recent listen counts are not ready, the history walk continues counting with each refresh',
        {
          countedBackTo:
            counted.countedFromTs === null ? 'nothing yet' : day(counted.countedFromTs),
          needed: day(counted.windowFromTs),
        },
      );
      return null;
    }
    return { counts: counted.counts, minListens };
  }

  private async execute(
    cycleId: number,
    startedAt: number,
    owner: string,
    signal: AbortSignal,
    scope: RefreshScope = { kind: 'all' },
  ): Promise<RefreshStats> {
    const { db, config, catalog, services } = this.deps;
    // Only what the due playlists need is gathered: a run for new releases alone skips the
    // discovery lanes, and a run for fixed lists alone reads no source at all.
    const rebuild = unitsInScope(scope, config);
    const user = config.listenbrainzUser;
    if (!user) {
      // Without a ListenBrainz user there is nothing to discover from; only fixed lists build.
      const fixed = new Set(
        config.genrePlaylists.flatMap((spec) => (spec.kind === 'fixed' ? [spec.id] : [])),
      );
      for (const unit of rebuild) {
        if (!fixed.has(unit)) {
          rebuild.delete(unit);
        }
      }
      if (rebuild.size === 0) {
        throw new RefreshFinalError(
          'SD_LISTENBRAINZ_USER is not set, so there is nothing to discover from',
        );
      }
      log.info('SD_LISTENBRAINZ_USER is not set: only the fixed playlists are rebuilt');
    }
    const rebuildsGenres = config.genrePlaylists.some(
      (spec) => (spec.kind === 'genre' || spec.kind === 'auto') && rebuild.has(unitOf(spec)),
    );
    const needsPool = rebuild.has(DISCOVER_WEEKLY.id) || rebuildsGenres;
    const needsGather = needsPool || rebuild.has(EXPLORATION.id);
    const needsNew = config.genrePlaylists.some(
      (spec) => spec.kind === 'newReleases' && rebuild.has(spec.id),
    );
    const warnings: string[] = [];
    catalog.reload();
    services.resolver.stats.resolved = 0;
    services.resolver.stats.missed = 0;
    services.resolver.stats.cached = 0;
    services.lb.requestCount = 0;
    services.mb.requestCount = 0;
    services.itunes.requestCount = 0;

    // 1. Owned index.
    signal.throwIfAborted();
    this.phase = 'library';
    let library: LibraryIndex | null = null;
    if (config.libraryUrl && config.libraryUser && config.libraryPassword) {
      const client = new SubsonicClient({
        url: config.libraryUrl,
        user: config.libraryUser,
        password: config.libraryPassword,
      });
      try {
        library = await buildLibraryIndex(client);
      } catch (error) {
        warnings.push(`library index failed: ${(error as Error).message}`);
        log.warn('library index failed; owned tracks cannot be filtered this time', { error });
      }
      await this.readTasteExcluded(client);
      // The library seeds of the seeded playlists, for the replenisher (see `librarySeeds`).
      for (const spec of config.genrePlaylists) {
        if (library && spec.kind === 'genre' && spec.seeded?.library) {
          const names = librarySeeds(spec, library.artists, config.vocabulary);
          writeCache(db, `seeded-library:${spec.id}`, names, Date.now());
          log.info('library seeds', { playlist: spec.name, artists: names.length });
        }
      }
    } else {
      log.warn('no library server configured (SD_LIBRARY_URL); owned tracks cannot be filtered');
      if (config.tasteExcludePlaylists.length > 0) {
        log.warn(
          'SD_TASTE_EXCLUDE_PLAYLISTS names playlists on the library server, and none is configured',
        );
      }
    }

    // 2. Heard index.
    this.walkFailed = false;
    if (config.historyWalk && user) {
      signal.throwIfAborted();
      this.phase = 'history';
      try {
        const state = await syncListenIndex(db, services.lb, user, {
          recentDays: recentWindowDays(config),
          ...this.deps.walkOptions,
          signal,
        });
        if (!state.complete) {
          // The walk gives up after repeated page failures and returns what it read.
          this.walkFailed = true;
          warnings.push('history walk did not finish');
          log.warn(
            'history walk did not finish; filtering with what is indexed, and the walk resumes in the background',
          );
        }
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        this.walkFailed = true;
        warnings.push(`history walk failed: ${(error as Error).message}`);
        log.warn(
          'history walk failed; filtering with what is indexed, and the walk resumes in the background',
          { error },
        );
      }
    }
    // The bank first: a refresh that rebuilds genre playlists refills any bucket under target.
    let replenished: RefreshStats['replenish'] | undefined;
    if (
      config.bank.enabled &&
      config.bank.beforeRefresh &&
      rebuildsGenres &&
      bankShort(db, config)
    ) {
      signal.throwIfAborted();
      this.phase = 'bank';
      try {
        const run = await replenish(
          {
            db,
            config,
            services,
            ...(this.deps.reviewClient ? { reviewClient: this.deps.reviewClient } : {}),
          },
          { budget: config.bank.budget, signal },
        );
        replenished = {
          stoppedBy: run.stoppedBy,
          durationMs: run.durationMs,
          requests: run.requests,
          previews: run.previews,
          scored: run.scored,
          ...(run.proposed ? { proposed: run.proposed } : {}),
        };
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        warnings.push(`replenish failed: ${(error as Error).message}`);
        log.warn('replenishing the bank failed; the playlists draw on what it holds', { error });
      }
    }
    const heard = loadHeard(db);

    // 3. Candidates.
    signal.throwIfAborted();
    this.phase = 'candidates';
    // Pool depth follows the places the playlists ask for: Discover Weekly and the genre
    // playlists (new releases and Weekly Exploration have sources of their own).
    const slots =
      (rebuild.has(DISCOVER_WEEKLY.id) ? config.playlistSize : 0) +
      config.genrePlaylists
        .filter((spec) => rebuild.has(unitOf(spec)))
        .reduce(
          (sum, spec) =>
            sum +
            (spec.kind === 'genre' ? spec.size : spec.kind === 'auto' ? spec.size * spec.count : 0),
          0,
        );
    const depth = laneDepth(slots, config.laneDepth);
    log.info('lane depth', { slots, ...depth });
    // Genres with a playlist that has `years` or `eras`: their candidates need the song's year.
    const yearBound = new Set(
      config.genrePlaylists.flatMap((spec) =>
        spec.kind === 'genre' && (spec.years || spec.eras) ? spec.genres : [],
      ),
    );
    const ctx: GatherContext = {
      depth,
      vocabulary: config.vocabulary,
      yearMatters: (candidate) => {
        const bucket = candidateBucket(candidate, config.vocabulary);
        return bucket !== null && yearBound.has(bucket);
      },
      firstReleaseYears: (mbids) => firstReleaseYears(db, services.mb, mbids),
      lb: services.lb,
      mb: services.mb,
      // Read only by the lanes, which a run without a user never gathers (see above).
      user: user ?? '',
      library,
      warnings,
      storeTopTracks: (artist, limit, source) =>
        services.resolver.artistTopTracks(artist, limit, source),
      ...(config.deezerLane && config.historyWalk
        ? {
            deezerLane: {
              client: services.deezer,
              seeds: topArtistsByName(db, TASTE_DAYS, DEEZER_SEED_NAMES).map((a) => a.name),
              counted: countedArtistNames(db),
            },
          }
        : {}),
    };
    if (config.deezerLane && !config.historyWalk && needsGather) {
      log.warn('the Deezer lanes are seeded by the history walk, and SD_HISTORY_WALK is off');
    }
    const warningsBefore = warnings.length;
    const gathered: Gathered = needsGather
      ? await gatherCandidates(ctx)
      : {
          merged: [],
          lanes: {},
          exploration: [],
          topArtistsAllTime: [],
          artistMbidByName: new Map(),
          artistStats: [],
        };
    const sourceFailures = warnings.length - warningsBefore;

    // 4. Filters.
    const blocked = blockedKeys(db);
    const offered = offeredKeys(db, config.offerWindowDays, Date.now());
    const filtered = { blocked: 0, owned: 0, heard: 0, offered: 0, excluded: 0 };
    const holiday = (candidate: Candidate): boolean =>
      config.excludeHoliday &&
      (hasHolidayTag(candidate.tags) || isHolidayAppleGenre(candidate.genre));
    const keep = (candidate: Candidate, countStats: boolean): boolean => {
      const reason = refusal(candidate);
      if (reason && countStats) {
        filtered[reason] += 1;
      }
      return reason === null;
    };
    function refusal(
      candidate: Candidate,
    ): 'excluded' | 'blocked' | 'owned' | 'heard' | 'offered' | null {
      const key = candidateKey(candidate);
      return holiday(candidate)
        ? 'excluded'
        : blocked.has(key)
          ? 'blocked'
          : library && isOwned(library, candidate)
            ? 'owned'
            : isHeard(heard, candidate)
              ? 'heard'
              : offered.has(key)
                ? 'offered'
                : null;
    }
    const candidates = gathered.merged.filter((candidate) => keep(candidate, true));
    // Genres that hang on a year are decided with the year the song first came out.
    await confirmYears(ctx, candidates).catch((error: unknown) =>
      log.warn('first-release years could not be looked up; year claims stay unapplied', {
        error,
      }),
    );
    const exploration = gathered.exploration.filter((candidate) => {
      const key = candidateKey(candidate);
      return (
        !holiday(candidate) &&
        !blocked.has(key) &&
        !(library && isOwned(library, candidate)) &&
        !isHeard(heard, candidate)
      );
    });
    log.info('candidates filtered', { kept: candidates.length, ...filtered });

    // 5. Playlists.
    signal.throwIfAborted();
    this.phase = 'previews';
    let genres: UserGenres = { ranked: [], seeds: new Map(), fineTags: new Map() };
    // The ranking orders "auto" entries; its seeds and tags also widen every genre playlist.
    if (!rebuildsGenres) {
      // No genre playlist is due: no ranking needed.
    } else if (config.genrePlaylists.some((spec) => spec.kind === 'auto')) {
      try {
        genres = await userGenres(ctx, gathered.topArtistsAllTime);
      } catch (error) {
        warnings.push(`genre ranking failed: ${(error as Error).message}`);
      }
    } else if (config.genrePlaylists.length > 0) {
      genres = await userGenres(ctx, gathered.topArtistsAllTime).catch(() => genres);
    }
    // The AI scout reorders and trims the new artists among the candidates.
    let pool = candidates;
    let scouted: RefreshStats['aiScout'] | undefined;
    if (config.aiScout.enabled && needsPool) {
      const isKnown = knownArtists(heard, countedArtistNames(db), library, seededSongKeys(db));
      const scout = new AiScout(db, this.deps.reviewClient ?? new Anthropic(), {
        model: config.aiReview.model,
        webSearch: config.aiReview.webSearch,
        maxSearches: config.aiReview.maxSearches,
        effort: config.aiReview.effort,
        maxArtists: config.aiScout.maxArtists,
      });
      const fresh = newArtists(candidates, isKnown);
      const scores = await scout.scout(
        fresh,
        tasteProfile(
          db,
          gathered.artistStats,
          genres.ranked.map((entry) => entry.bucket),
        ),
      );
      const applied = applyScores(candidates, isKnown, scores);
      pool = applied.candidates;
      scouted = {
        model: config.aiReview.model,
        ...scout.stats,
        leftOut: applied.leftOut,
        artists: fresh
          .map((artist) => ({ artist, score: scores.get(leadArtist(artist.name)) }))
          .filter((entry) => entry.score !== undefined)
          .map(({ artist, score }) => ({ artist: artist.name, ...(score as ArtistScore) }))
          .sort((a, b) => b.score - a.score),
      };
      log.info('AI scout applied', {
        newArtists: fresh.length,
        sent: scout.stats.sent,
        cached: scout.stats.cached,
        scored: scouted.artists.length,
        leftOut: applied.leftOut,
      });
      for (const entry of scouted.artists) {
        log.info('AI scout score', {
          artist: entry.artist,
          score: entry.score,
          confidence: entry.confidence,
          reason: entry.reason,
        });
      }
    }
    const previous = latestCycle(db);
    const previousGenres = (previous?.playlists ?? [])
      .filter(
        (playlist) =>
          playlist.id.startsWith('pl-discover-') && playlist.id !== 'pl-discover-weekly',
      )
      .map((playlist) => playlist.name.replace(/^Discover: /, ''))
      .filter((bucket) => genres.ranked.some((entry) => entry.bucket === bucket));
    const notTail = notEarlierPicksSources(config);
    const previousTracks = (previous?.playlists ?? [])
      .filter((playlist) => !notTail.has(playlist.id))
      .flatMap((playlist) => playlist.trackIds)
      .map((id) => getTrackById(db, id))
      .filter((track): track is Track => track !== null);
    const starredIds = new Set(starredSongIds(db));
    // Starred tracks that are now owned leave the catalog with this cycle.
    const ownedStarred = new Set<string>();
    if (library) {
      for (const id of starredIds) {
        const track = getTrackById(db, id);
        if (
          track &&
          isOwned(library, {
            artist: track.artist,
            title: track.title,
            recordingMbid: track.recordingMbid,
            isrcs: [track.isrc],
          })
        ) {
          ownedStarred.add(id);
        }
      }
    }
    const pinnedIds = new Set([...starredIds].filter((id) => !ownedStarred.has(id)));

    const found = needsNew ? await this.newReleases(ctx, library, heard, offered) : [];
    const newReleases = found ?? [];
    // A new releases list whose sources failed is not rebuilt: the copy served before stays.
    const buildRebuild = new Set(rebuild);
    const releasesSpec = config.genrePlaylists.find((spec) => spec.kind === 'newReleases');
    if (found === null && releasesSpec) {
      buildRebuild.delete(unitOf(releasesSpec));
    }
    const carriedTracks = new Map<string, Track>();
    for (const id of (previous?.playlists ?? []).flatMap((playlist) => playlist.trackIds)) {
      const track = getTrackById(db, id);
      if (track) {
        carriedTracks.set(id, track);
      }
    }
    const passedOver = new Map<string, number>();
    const depthByPlaylist = new Map<string, PlaylistStock>();
    // The SDK finds its credential itself (ANTHROPIC_API_KEY and so on); a missing one is
    // reported by the first request, and the review then leaves the rules' result.
    const reviewer =
      config.aiReview.enabled && rebuildsGenres
        ? new AiReviewer(
            db,
            this.deps.reviewClient ?? new Anthropic(),
            {
              ...config.aiReview,
              webSearch: config.aiReview.webSearch && config.aiReview.maxSearches > 0,
            },
            config.vocabulary,
          )
        : null;
    // The bank: candidates kept from earlier runs and the replenisher, checked again against
    // what changed since (heard, owned, blocked, offered); those that fail leave the bank.
    const banked: Candidate[] = [];
    /** The playlist each banked candidate was aimed at, for the seeded playlists. */
    const aims = new Map<string, string | null>();
    let bankStats: RefreshStats['bank'] | undefined;
    if (config.bank.enabled && rebuildsGenres) {
      const expired = bankExpire(db, config.bank.days);
      const gone: string[] = [];
      for (const entry of bankEntries(db)) {
        if (refusal(entry.candidate)) {
          gone.push(entry.key);
        } else if (
          entry.preview !== 'miss' &&
          !entry.flags.short &&
          !entry.flags.version &&
          !(config.excludeHoliday && entry.flags.holiday)
        ) {
          banked.push(entry.candidate);
          aims.set(entry.key, entry.aim);
        }
      }
      bankRemove(db, gone);
      bankStats = { offered: banked.length, removed: gone.length, expired, added: 0 };
      log.info('bank', bankStats);
    }
    const bankRules = reviewer ? reviewer.rulesHashFor(listenerPlaylists(config, [])) : null;
    await services.resolver.prefetch([...pool.slice(0, 600), ...exploration, ...newReleases]);
    const considered: Candidate[] = [];
    const result = await buildPlaylists({
      candidates: pool,
      exploration,
      newReleases,
      rankedGenres: genres.ranked.map((entry) => entry.bucket),
      previousGenres,
      previousTracks,
      pinnedIds,
      aimOf: (candidate) => aims.get(candidateKey(candidate)) ?? null,
      week: Math.floor(Date.now() / WEEK_MS),
      previousSongCount: catalog.songCount,
      resolve: (candidate) => services.resolver.resolve(candidate),
      accept: (track, use) => {
        if (
          blocked.has(track.matchKey) ||
          isExcludedAppleGenre(track.genre) ||
          (config.excludeHoliday && isHolidayAppleGenre(track.genre))
        ) {
          return false;
        }
        if (
          library &&
          isOwned(library, {
            artist: track.artist,
            title: track.title,
            recordingMbid: track.recordingMbid,
            isrcs: [track.isrc],
          })
        ) {
          return false;
        }
        if (isHeard(heard, track)) {
          return false;
        }
        if (use === 'new' && offered.has(track.matchKey)) {
          return false;
        }
        return true;
      },
      cachedYear: (candidate) => services.resolver.cachedYear(candidate),
      // A fixed list leaves out only what the library holds by its artist and what was
      // blocked: heard and offered tracks stay, and the store genre does not matter.
      fixed: async (spec) => {
        const outcome = await resolveFixed(
          db,
          spec,
          (candidate) => services.resolver.resolve(candidate),
          (entry, track) =>
            blocked.has(track.matchKey) || blocked.has(candidateKey(entry))
              ? 'blocked'
              : library &&
                  (isOwned(library, { artist: entry.artist, title: entry.title }) ||
                    isOwned(library, {
                      artist: track.artist,
                      title: track.title,
                      recordingMbid: track.recordingMbid,
                      isrcs: [track.isrc],
                    }))
                ? 'owned'
                : null,
        );
        for (const skipped of outcome.skipped) {
          log.info('fixed playlist track left out', { playlist: spec.name, ...skipped });
        }
        log.info('fixed playlist', {
          playlist: spec.name,
          tracks: `${outcome.tracks.length}/${spec.tracks.length}`,
          lookedUp: outcome.lookedUp,
        });
        return outcome.tracks;
      },
      ...(config.bank.enabled
        ? {
            bank: banked,
            considered,
            ...(reviewer && bankRules
              ? {
                  fitOf: (candidate: Candidate, playlistId: string) =>
                    reviewer.cachedFit(candidate, playlistId, bankRules),
                }
              : {}),
          }
        : {}),
      passedOver,
      depth: depthByPlaylist,
      rebuild: buildRebuild,
      ...(reviewer
        ? {
            review: (drafts: ReviewDraft[]) =>
              reviewer.review(drafts, listenerPlaylists(config, drafts)),
            reviewDepth: config.aiReview.depth,
          }
        : {}),
      carried: { playlists: previous?.playlists ?? [], tracks: carriedTracks },
      vocabulary: config.vocabulary,
      expandGenre: async (bucket, options) => {
        const extra = await expandGenre(ctx, genres, bucket, options);
        const kept = extra.filter((candidate) => keep(candidate, false));
        const bySource = (list: Candidate[], prefix: string) =>
          list.filter((candidate) => candidate.source.startsWith(prefix)).length;
        log.info('genre expansion kept after heard, owned and offered', {
          bucket,
          recordings: `${bySource(kept, 'genre-recordings:')}/${bySource(extra, 'genre-recordings:')}`,
          artists: `${bySource(kept, 'genre-artists:')}/${bySource(extra, 'genre-artists:')}`,
          deezer: `${bySource(kept, 'genre-deezer:')}/${bySource(extra, 'genre-deezer:')}`,
          radio: `${bySource(kept, 'genre-radio:')}/${bySource(extra, 'genre-radio:')}`,
        });
        await services.resolver.prefetch(kept);
        return kept;
      },
      options: {
        playlistSize: config.playlistSize,
        maxPerArtist: config.maxPerArtist,
        genrePlaylists: config.genrePlaylists,
        explorationPlaylist: config.explorationPlaylist,
        earlierPicks: config.earlierPicks,
      },
    });
    log.info('candidates passed over while filling', Object.fromEntries(passedOver));
    for (const [name, eras] of Object.entries(result.eraShort)) {
      log.warn('genre playlist served below its era shares: a bucket ran out', {
        playlist: name,
        eras: eras.map((row) => `${row.era} ${row.got}/${row.places}`).join(', '),
      });
    }
    for (const [name, short] of Object.entries(result.seededShort)) {
      // In the style of the era warning above: how many, and what held the list back.
      const spec = config.genrePlaylists.find(
        (entry): entry is Extract<GenrePlaylistSpec, { kind: 'genre' }> =>
          entry.kind === 'genre' && entry.name === name,
      );
      const startedBy = spec?.seeded?.startedBy ?? null;
      log.warn('seeded playlist served below its size', {
        playlist: name,
        songs: `${short.got}/${short.size}`,
        styleCap:
          short.full.length > 0
            ? `held back ${short.styleHeld} artists (${short.full.join(', ')} full)`
            : 'held back none',
        careerRule:
          startedBy === null
            ? 'off'
            : `${careerExcludedCount(db, spec?.id ?? '')} artists left out of the bank so far (career started after ${startedBy})`,
      });
    }
    for (const [name, stock] of depthByPlaylist) {
      const eras = stock.eras
        .map(
          (row) =>
            `${row.era} ${row.artists}/${row.target} (banked ${row.banked}, ${row.weeks ?? '-'} weeks)`,
        )
        .join(', ');
      const fields = { playlist: name, artists: `${stock.artists}/${stock.target}`, eras };
      if (stock.eras.some((row) => row.weeks !== null && row.weeks < 1)) {
        log.warn('genre playlist has under one week of cover in a bucket', fields);
      } else if (stock.short) {
        log.warn('genre playlist had fewer artists to choose from than its target', fields);
      } else {
        log.info('genre playlist stock', fields);
      }
    }
    if (result.review && reviewer) {
      const { verdicts, ...counts } = result.review;
      log.info('AI review applied', {
        ...counts,
        sent: reviewer.stats.sent,
        cached: reviewer.stats.cached,
      });
      for (const verdict of verdicts.filter((entry) => entry.action !== 'keep')) {
        log.info('AI review verdict', {
          artist: verdict.artist,
          title: verdict.title,
          from: verdict.from,
          to: verdict.to ?? 'left out',
          reason: verdict.reason,
        });
      }
    }
    // The energy order: which tracks are in a playlist is settled; only their order moves.
    let energyStats: RefreshStats['energyOrder'] | undefined;
    if (config.aiEnergyOrder) {
      const ordered = result.playlists.filter(
        (playlist) => result.rebuilt.has(playlist.id) && energyOrderWanted(config, playlist.id),
      );
      const energy = new AiEnergy(db, this.deps.reviewClient ?? new Anthropic(), {
        model: config.aiReview.model,
      });
      const tracks = [...new Set(ordered.flatMap((playlist) => playlist.trackIds))].flatMap(
        (id) => result.tracks.get(id) ?? [],
      );
      const energies = await energy.energies(tracks);
      const reordered: string[] = [];
      for (const playlist of ordered) {
        const next = orderByEnergy(playlist.trackIds, (id) => energies.get(id));
        if (next !== playlist.trackIds) {
          playlist.trackIds = next;
          reordered.push(playlist.name);
        }
        log.info('energy order', {
          playlist: playlist.name,
          energies: playlist.trackIds.map((id) => energies.get(id) ?? '-').join(' '),
        });
      }
      energyStats = { model: config.aiReview.model, ...energy.stats, reordered };
    }
    if (result.songCount === catalog.songCount && catalog.songCount > 0) {
      log.warn(
        'the song count is unchanged (the playlists rebuilt had no track to spare), so clients that compare it will not resync',
      );
    }
    for (const [bucket, pool] of Object.entries(result.poolAfterWeekly)) {
      const tags = Object.entries(pool.tags)
        .sort((a, b) => b[1] - a[1])
        .map(([tag, n]) => `${tag} ${n}`)
        .join(', ');
      log.info('pool after Discover Weekly', { bucket, candidates: pool.candidates, tags });
    }

    // A week with no new track keeps the previous playlists: they are worth more than an
    // empty catalog. When sources failed (an outage) the refresh is worth retrying soon; when
    // every source answered, it is not.
    const fresh = result.playlists.filter(
      (playlist) => playlist.id !== EARLIER_PICKS.id && result.rebuilt.has(playlist.id),
    );
    if (fresh.every((playlist) => playlist.trackIds.length === 0)) {
      const reasons = warnings.length > 0 ? `: ${warnings.slice(0, 3).join('; ')}` : '';
      const message = `no new tracks were found, so the previous playlists stay in place${reasons}`;
      throw sourceFailures > 0 ? new Error(message) : new RefreshFinalError(message);
    }

    // 6. Commit.
    signal.throwIfAborted();
    this.phase = 'commit';
    const finishedAt = Date.now();
    const stats: RefreshStats = {
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      candidatesBySource: gathered.lanes,
      candidatesTotal: gathered.merged.length,
      filtered,
      previews: { ...services.resolver.stats },
      playlists: Object.fromEntries(
        result.playlists.map((playlist) => [playlist.name, playlist.trackIds.length]),
      ),
      provenance: Object.fromEntries(
        result.playlists.map((playlist) => {
          if (!result.rebuilt.has(playlist.id)) {
            return [playlist.name, previous?.stats?.provenance?.[playlist.name] ?? {}];
          }
          const counts: Record<string, number> = {};
          for (const id of playlist.trackIds) {
            const where = provenanceOf(result.tracks.get(id)?.source);
            counts[where] = (counts[where] ?? 0) + 1;
          }
          return [playlist.name, counts];
        }),
      ),
      ...(result.review && reviewer
        ? {
            aiReview: {
              model: config.aiReview.model,
              ...reviewer.stats,
              ...result.review,
            },
          }
        : {}),
      ...(scouted ? { aiScout: scouted } : {}),
      ...(bankStats ? { bank: bankStats } : {}),
      ...(replenished ? { replenish: replenished } : {}),
      ...(depthByPlaylist.size > 0 ? { depth: Object.fromEntries(depthByPlaylist) } : {}),
      ...(energyStats ? { energyOrder: energyStats } : {}),
      schedules: schedulesCovered(scope, config),
      rebuilt: [...result.rebuilt],
      songCount: result.songCount,
      previousSongCount: catalog.songCount,
      libraryTracks: library?.songCount ?? null,
      heardKeys: heard.size,
      requests: {
        listenbrainz: services.lb.requestCount,
        musicbrainz: services.mb.requestCount,
        itunes: services.itunes.requestCount,
      },
      warnings,
    };
    transaction(db, () => {
      // Checked inside the transaction: nothing is written unless this run still holds the lock.
      const holder = db.prepare('SELECT owner FROM locks WHERE name = ?').get(LOCK) as
        { owner: string } | undefined;
      if (holder?.owner !== owner) {
        throw new Error('the refresh lock was lost to another process');
      }
      for (const track of result.tracks.values()) {
        upsertTrack(db, track);
      }
      const newIds = new Set<string>();
      for (const [position, playlist] of result.playlists.entries()) {
        const fresh = result.rebuilt.has(playlist.id);
        db.prepare(
          'INSERT INTO playlists (cycle_id, id, name, comment, position, built_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          cycleId,
          playlist.id,
          playlist.name,
          playlist.comment,
          position,
          fresh ? finishedAt : (playlist.builtAt ?? previous?.finishedAt ?? finishedAt),
        );
        const insert = db.prepare(
          'INSERT INTO playlist_entries (cycle_id, playlist_id, position, track_id) VALUES (?, ?, ?, ?)',
        );
        for (const [index, trackId] of playlist.trackIds.entries()) {
          insert.run(cycleId, playlist.id, index, trackId);
          // Carried playlists were offered when they were built.
          if (fresh && playlist.id !== 'pl-earlier-picks') {
            newIds.add(trackId);
          }
        }
      }
      const offer = db.prepare(
        'INSERT OR IGNORE INTO offered (match_key, track_id, cycle_id, offered_at) VALUES (?, ?, ?, ?)',
      );
      for (const id of newIds) {
        const track = result.tracks.get(id);
        if (track) {
          offer.run(track.matchKey, id, cycleId, finishedAt);
          const candidate = result.candidateKeys.get(id);
          if (candidate) {
            offer.run(candidate, id, cycleId, finishedAt);
          }
        }
      }
      if (config.bank.enabled) {
        // What a genre playlist considered and did not take waits in the bank; what was
        // offered leaves it.
        const taken = new Set(result.candidateKeys.values());
        const kept = considered.filter(
          (candidate) =>
            !candidate.source.startsWith('bank:') && !taken.has(candidateKey(candidate)),
        );
        const bySource = new Map<string, Candidate[]>();
        for (const candidate of kept) {
          bySource.set(candidate.source, [...(bySource.get(candidate.source) ?? []), candidate]);
        }
        let added = 0;
        for (const [source, list] of bySource) {
          added += bankAdd(db, list, source, null, finishedAt);
        }
        bankRemove(db, taken);
        if (stats.bank) {
          stats.bank.added = added;
        }
      }
      for (const id of ownedStarred) {
        db.prepare('DELETE FROM stars WHERE track_id = ?').run(id);
        log.info('un-starred a track that is now in the library', { track: id });
      }
      db.prepare(
        "UPDATE cycles SET status = 'committed', finished_at = ?, song_count = ?, stats = ? WHERE id = ?",
      ).run(finishedAt, result.songCount, JSON.stringify(stats), cycleId);
      // The seeded playlists' songs stay out of taste from now on (see `registerSeededSongs`).
      registerSeededSongs(db, seededPlaylistIds(config));
    });
    return stats;
  }
}
