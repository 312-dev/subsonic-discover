/**
 * The discovery refresh: one run from sources to a committed cycle.
 *
 *   1. owned index from the library server (optional)
 *   2. heard index from ListenBrainz history (incremental)
 *   3. candidates from every source, hydrated and merged
 *   4. filters: blocked, owned, heard, offered before (never repeat)
 *   5. playlists, resolving previews lazily
 *   6. one transaction writes tracks, playlists and the never-repeat keys, and un-stars
 *      starred tracks that are now in the library
 *
 * The API keeps serving the previous cycle until step 6 commits. A database lock keeps two
 * refreshes (server and CLI) from running at once.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import type { Catalog } from './catalog/store.ts';
import { getTrackById, latestCycle, starredSongIds, upsertTrack } from './catalog/store.ts';
import type { RefreshStats, Track } from './catalog/types.ts';
import type { Config } from './config.ts';
import { releaseLock, transaction, tryLock, type Db } from './db.ts';
import { buildPlaylists } from './discovery/build.ts';
import { candidateKey, type Candidate } from './discovery/candidates.ts';
import { expandGenre, userGenres, type UserGenres } from './discovery/genres.ts';
import { hasHolidayTag, isExcludedAppleGenre, isHolidayAppleGenre } from './discovery/genre.ts';
import { gatherCandidates, type GatherContext } from './discovery/sources.ts';
import type { HookDispatcher } from './hooks/dispatcher.ts';
import { logger } from './log.ts';
import { DeezerClient } from './preview/deezer.ts';
import { ItunesClient } from './preview/itunes.ts';
import { PreviewResolver } from './preview/resolver.ts';
import { buildLibraryIndex, isOwned, type LibraryIndex } from './sources/library.ts';
import { isHeard, loadHeard, syncListenIndex, type WalkOptions } from './sources/listen-index.ts';
import { ListenBrainzClient } from './sources/listenbrainz.ts';
import { MusicBrainzClient } from './sources/musicbrainz.ts';
import { SubsonicClient } from './sources/subsonic-client.ts';

const log = logger('refresh');

const LOCK = 'refresh';
const LOCK_TTL_MS = 5 * 60 * 1000;

/** Lock owners are `host:pid:uuid`, so a holder on this host can be checked for liveness. */
function lockOwner(): string {
  return `${hostname()}:${process.pid}:${randomUUID()}`;
}

/**
 * True when the holder ran on this host and has exited: its pid is gone, or the pid is this
 * process's own (a container restarted with the same pid 1 under a new owner id).
 */
export function lockHolderDead(holder: string): boolean {
  const [host, pidText] = holder.split(':');
  const pid = Number(pidText);
  if (host !== hostname() || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM means the pid exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export interface Services {
  lb: ListenBrainzClient;
  mb: MusicBrainzClient;
  itunes: ItunesClient;
  deezer: DeezerClient;
  resolver: PreviewResolver;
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
  return { lb, mb, itunes, deezer, resolver };
}

export interface RefreshDeps {
  db: Db;
  config: Config;
  catalog: Catalog;
  hooks: HookDispatcher;
  services: Services;
  walkOptions?: WalkOptions;
}

export class RefreshBusyError extends Error {
  override name = 'RefreshBusyError';
}

/** Match keys that must never be offered again: blocked songs and earlier offers. */
function keySet(db: Db, table: 'blocklist' | 'offered'): Set<string> {
  const rows = db.prepare(`SELECT match_key FROM ${table}`).all() as Array<{ match_key: string }>;
  return new Set(rows.map((row) => row.match_key));
}

export class RefreshJob {
  private readonly deps: RefreshDeps;
  private current: Promise<RefreshStats> | null = null;
  /** The reason the last run failed, for /admin/status. */
  lastError: string | null = null;
  startedAt: number | null = null;
  phase = 'idle';

  constructor(deps: RefreshDeps) {
    this.deps = deps;
  }

  get running(): boolean {
    return this.current !== null;
  }

  /**
   * Starts a refresh, or returns the one already running in this process. Throws
   * `RefreshBusyError` when another process holds the lock.
   */
  start(reason: string): Promise<RefreshStats> {
    if (this.current) {
      return this.current;
    }
    const run = this.run(reason).finally(() => {
      this.current = null;
      this.phase = 'idle';
    });
    this.current = run;
    return run;
  }

  private async run(reason: string): Promise<RefreshStats> {
    const { db, catalog, hooks } = this.deps;
    const owner = lockOwner();
    if (!tryLock(db, LOCK, owner, LOCK_TTL_MS, lockHolderDead)) {
      throw new RefreshBusyError('another refresh is already running');
    }
    // Holding the lock means no other refresh is alive, so any cycle still marked running was
    // interrupted (a restart mid-refresh).
    db.prepare(
      "UPDATE cycles SET status = 'failed', error = 'interrupted' WHERE status = 'running'",
    ).run();
    const renew = setInterval(() => tryLock(db, LOCK, owner, LOCK_TTL_MS), 60_000);
    renew.unref();
    const startedAt = Date.now();
    this.startedAt = startedAt;
    this.lastError = null;
    const cycleId = Number(
      db.prepare("INSERT INTO cycles (started_at, status) VALUES (?, 'running')").run(startedAt)
        .lastInsertRowid,
    );
    log.info('refresh started', { reason, cycle: cycleId });
    try {
      const stats = await this.execute(cycleId, startedAt);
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

  private async execute(cycleId: number, startedAt: number): Promise<RefreshStats> {
    const { db, config, catalog, services } = this.deps;
    const user = config.listenbrainzUser;
    if (!user) {
      throw new Error('SD_LISTENBRAINZ_USER is not set, so there is nothing to discover from');
    }
    const warnings: string[] = [];
    catalog.reload();
    services.resolver.stats.resolved = 0;
    services.resolver.stats.missed = 0;
    services.resolver.stats.cached = 0;
    services.lb.requestCount = 0;
    services.mb.requestCount = 0;
    services.itunes.requestCount = 0;

    // 1. Owned index.
    this.phase = 'library';
    let library: LibraryIndex | null = null;
    if (config.libraryUrl && config.libraryUser && config.libraryPassword) {
      try {
        library = await buildLibraryIndex(
          new SubsonicClient({
            url: config.libraryUrl,
            user: config.libraryUser,
            password: config.libraryPassword,
          }),
        );
      } catch (error) {
        warnings.push(`library index failed: ${(error as Error).message}`);
        log.warn('library index failed; owned tracks cannot be filtered this time', { error });
      }
    } else {
      log.warn('no library server configured (SD_LIBRARY_URL); owned tracks cannot be filtered');
    }

    // 2. Heard index.
    if (config.historyWalk) {
      this.phase = 'history';
      try {
        await syncListenIndex(db, services.lb, user, this.deps.walkOptions);
      } catch (error) {
        warnings.push(`history walk failed: ${(error as Error).message}`);
        log.warn('history walk failed; filtering with what is indexed', { error });
      }
    }
    const heard = loadHeard(db);

    // 3. Candidates.
    this.phase = 'candidates';
    const ctx: GatherContext = {
      lb: services.lb,
      mb: services.mb,
      user,
      library,
      warnings,
      storeTopTracks: (artist, limit, source) =>
        services.resolver.artistTopTracks(artist, limit, source),
    };
    const gathered = await gatherCandidates(ctx);

    // 4. Filters.
    const blocked = keySet(db, 'blocklist');
    const offered = keySet(db, 'offered');
    const filtered = { blocked: 0, owned: 0, heard: 0, offered: 0, excluded: 0 };
    const holiday = (candidate: Candidate): boolean =>
      config.excludeHoliday &&
      (hasHolidayTag(candidate.tags) || isHolidayAppleGenre(candidate.genre));
    const keep = (candidate: Candidate, countStats: boolean): boolean => {
      const key = candidateKey(candidate);
      const reason = holiday(candidate)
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
      if (reason && countStats) {
        filtered[reason] += 1;
      }
      return reason === null;
    };
    const candidates = gathered.merged.filter((candidate) => keep(candidate, true));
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
    this.phase = 'previews';
    let genres: UserGenres = { ranked: [], seeds: new Map(), fineTags: new Map() };
    if (config.genreMode === 'auto') {
      try {
        genres = await userGenres(ctx, gathered.topArtistsAllTime);
      } catch (error) {
        warnings.push(`genre ranking failed: ${(error as Error).message}`);
      }
    } else if (config.genreMode === 'list') {
      genres = await userGenres(ctx, gathered.topArtistsAllTime).catch(() => genres);
    }
    const previous = latestCycle(db);
    const previousGenres = (previous?.playlists ?? [])
      .filter(
        (playlist) =>
          playlist.id.startsWith('pl-discover-') && playlist.id !== 'pl-discover-weekly',
      )
      .map((playlist) => playlist.name.replace(/^Discover: /, ''))
      .filter((bucket) => genres.ranked.some((entry) => entry.bucket === bucket));
    const previousTracks = (previous?.playlists ?? [])
      .filter((playlist) => playlist.id !== 'pl-earlier-picks')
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

    await services.resolver.prefetch([...candidates.slice(0, 600), ...exploration]);
    const result = await buildPlaylists({
      candidates,
      exploration,
      rankedGenres: genres.ranked.map((entry) => entry.bucket),
      previousGenres,
      previousTracks,
      pinnedIds,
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
      expandGenre: async (bucket) => {
        const extra = await expandGenre(ctx, genres, bucket);
        const kept = extra.filter((candidate) => keep(candidate, false));
        await services.resolver.prefetch(kept);
        return kept;
      },
      options: {
        playlistSize: config.playlistSize,
        maxPerArtist: config.maxPerArtist,
        genreMode: config.genreMode,
        genres: config.genres,
        genreCount: config.genreCount,
        genreMinTracks: config.genreMinTracks,
        genrePlaylistSize: config.genrePlaylistSize,
        explorationPlaylist: config.explorationPlaylist,
        earlierPicks: config.earlierPicks,
      },
    });

    // 6. Commit.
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
      for (const track of result.tracks.values()) {
        upsertTrack(db, track);
      }
      const newIds = new Set<string>();
      for (const [position, playlist] of result.playlists.entries()) {
        db.prepare(
          'INSERT INTO playlists (cycle_id, id, name, comment, position) VALUES (?, ?, ?, ?, ?)',
        ).run(cycleId, playlist.id, playlist.name, playlist.comment, position);
        const insert = db.prepare(
          'INSERT INTO playlist_entries (cycle_id, playlist_id, position, track_id) VALUES (?, ?, ?, ?)',
        );
        for (const [index, trackId] of playlist.trackIds.entries()) {
          insert.run(cycleId, playlist.id, index, trackId);
          if (playlist.id !== 'pl-earlier-picks') {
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
      for (const id of ownedStarred) {
        db.prepare('DELETE FROM stars WHERE track_id = ?').run(id);
        log.info('un-starred a track that is now in the library', { track: id });
      }
      db.prepare(
        "UPDATE cycles SET status = 'committed', finished_at = ?, song_count = ?, stats = ? WHERE id = ?",
      ).run(finishedAt, result.songCount, JSON.stringify(stats), cycleId);
    });
    return stats;
  }
}
