/**
 * Finds a playable preview for a candidate, with a SQLite cache of hits and misses.
 *
 * Order: an exact iTunes lookup by the Apple Music id MusicBrainz knows (batched across many
 * candidates by `prefetch`), then iTunes search requiring an artist match, a close title match
 * and no version mismatch (for a candidate that wants the original recording, the earliest
 * dated such hit of a wider search), then (only when enabled) Deezer by id and by search. With Deezer
 * enabled, a candidate that has a Deezer link and no Apple one (the Deezer lanes' finds) is
 * looked up on Deezer by id first, which spares an iTunes search. A candidate
 * with no preview is dropped by the caller.
 *
 * Hits are cached for `SD_PREVIEW_CACHE_DAYS`, misses for `SD_PREVIEW_MISS_DAYS`, so a weekly
 * refresh mostly reads the cache and Apple's small allowance goes to new candidates.
 */
import type { Db } from '../db.ts';
import type { Candidate } from '../discovery/candidates.ts';
import { isExcludedAppleGenre, topGenre } from '../discovery/genre.ts';
import { matchKey } from '../discovery/normalize.ts';
import { logger } from '../log.ts';
import type { Track } from '../catalog/types.ts';
import { parseDeezerTrackId, type DeezerClient, type DeezerTrack } from './deezer.ts';
import { parseAppleMusicUrl, type ItunesClient, type ItunesTrack } from './itunes.ts';
import { artistMatches, pickHit, pickOriginal, versionMismatch, versionWords } from './match.ts';

const log = logger('preview');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Search results read when the original recording is wanted (`Candidate.original`). */
const ORIGINAL_SEARCH_LIMIT = 25;

/** Deadline for a lookup made while a client waits for playback to start. */
const PLAYBACK_LOOKUP_MS = 4000;

export interface ResolverOptions {
  country: string;
  deezer: boolean;
  hitTtlDays: number;
  missTtlDays: number;
}

export interface ResolverStats {
  resolved: number;
  missed: number;
  cached: number;
}

type CachedTrack = Omit<Track, 'recordingMbid' | 'source' | 'createdAt' | 'bucket'>;

export function trackFromItunes(item: ItunesTrack, storefront: string): CachedTrack | null {
  if (!item.previewUrl || !item.trackId) {
    return null;
  }
  const year = Number(item.releaseDate?.slice(0, 4));
  return {
    id: `tr-${item.trackId}`,
    provider: 'itunes',
    providerTrackId: String(item.trackId),
    title: item.trackName,
    artist: item.artistName,
    album: item.collectionName ?? item.trackName,
    albumId: `al-${item.collectionId ?? item.trackId}`,
    artistId: `ar-${item.artistId ?? item.trackId}`,
    year: Number.isFinite(year) && year > 0 ? year : null,
    genre: item.primaryGenreName ?? null,
    trackNumber: item.trackNumber ?? null,
    discNumber: item.discNumber ?? null,
    isrc: null,
    appleUrl: item.trackViewUrl ? item.trackViewUrl.replace(/[?&]uo=\d+/, '') : null,
    previewUrl: item.previewUrl,
    artworkUrl: item.artworkUrl100 ?? null,
    storefront,
    matchKey: matchKey(item.artistName, item.trackName),
  };
}

export function trackFromDeezer(item: DeezerTrack): CachedTrack | null {
  if (!item.preview || !item.id || !item.artist) {
    return null;
  }
  const year = Number((item.release_date ?? item.album?.release_date)?.slice(0, 4));
  return {
    id: `dz-${item.id}`,
    provider: 'deezer',
    providerTrackId: String(item.id),
    title: item.title,
    artist: item.artist.name,
    album: item.album?.title ?? item.title,
    albumId: `dzal-${item.album?.id ?? item.id}`,
    artistId: `dzar-${item.artist.id}`,
    year: Number.isFinite(year) && year > 0 ? year : null,
    genre: null,
    trackNumber: item.track_position ?? null,
    discNumber: item.disk_number ?? null,
    isrc: item.isrc ?? null,
    appleUrl: item.link ?? null,
    previewUrl: item.preview,
    artworkUrl: item.album?.cover_xl ?? item.album?.cover_big ?? null,
    storefront: null,
    matchKey: matchKey(item.artist.name, item.title),
  };
}

export class PreviewResolver {
  private readonly db: Db;
  private readonly itunes: ItunesClient;
  private readonly deezer: DeezerClient | null;
  private readonly deezerClient: DeezerClient | null;
  private readonly options: ResolverOptions;
  readonly stats: ResolverStats = { resolved: 0, missed: 0, cached: 0 };

  constructor(db: Db, itunes: ItunesClient, deezer: DeezerClient | null, options: ResolverOptions) {
    this.db = db;
    this.itunes = itunes;
    this.deezer = options.deezer ? deezer : null;
    this.deezerClient = deezer;
    this.options = options;
  }

  /**
   * The match key, which leaves out a title's version; a candidate that wants one exact version
   * adds its words, and one that wants the original recording adds that, so the recording
   * cached under the same name for other lookups is not reused for it.
   */
  private cacheKey(candidate: Candidate): string {
    const version = candidate.exactVersion ? versionWords(candidate.title) : [];
    const exact = version.length > 0 ? `|version:${version.join(' ')}` : '';
    const original = candidate.original ? '|original' : '';
    return `v1:${matchKey(candidate.artist, candidate.title)}${exact}${original}`;
  }

  /** The release year of a candidate's cached preview, or null; never asks the store. */
  cachedYear(candidate: Candidate): number | null {
    const cached = this.readCache(this.cacheKey(candidate));
    return cached?.year ?? null;
  }

  /** The cached answer: a track, null for a cached miss, or undefined when not cached. */
  private readCache(key: string): CachedTrack | null | undefined {
    const row = this.db
      .prepare('SELECT result, expires_at FROM preview_cache WHERE key = ?')
      .get(key) as { result: string | null; expires_at: number } | undefined;
    if (!row || row.expires_at < Date.now()) {
      return undefined;
    }
    return row.result ? (JSON.parse(row.result) as CachedTrack) : null;
  }

  private writeCache(key: string, track: CachedTrack | null): void {
    const ttl = (track ? this.options.hitTtlDays : this.options.missTtlDays) * DAY_MS;
    this.db
      .prepare(
        'INSERT INTO preview_cache (key, result, expires_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET result = excluded.result, expires_at = excluded.expires_at',
      )
      .run(key, track ? JSON.stringify(track) : null, Date.now() + ttl);
  }

  /**
   * Exact lookups for every uncached candidate that carries an Apple Music link, batched by
   * storefront. Cheap: a hundred candidates cost one or two Apple calls.
   */
  async prefetch(candidates: Candidate[]): Promise<void> {
    const byStorefront = new Map<string, Map<string, Candidate[]>>();
    for (const candidate of candidates) {
      if (this.readCache(this.cacheKey(candidate)) !== undefined) {
        continue;
      }
      for (const rel of candidate.urlRels) {
        const parsed = parseAppleMusicUrl(rel.url);
        if (!parsed) {
          continue;
        }
        const ids = byStorefront.get(parsed.storefront) ?? new Map<string, Candidate[]>();
        ids.set(parsed.id, [...(ids.get(parsed.id) ?? []), candidate]);
        byStorefront.set(parsed.storefront, ids);
        break;
      }
    }
    for (const [storefront, ids] of byStorefront) {
      let found: ItunesTrack[];
      try {
        found = await this.itunes.lookup([...ids.keys()], storefront);
      } catch (error) {
        log.warn('batched lookup failed', { storefront, error });
        continue;
      }
      for (const item of found) {
        const track = trackFromItunes(item, storefront);
        for (const candidate of ids.get(String(item.trackId)) ?? []) {
          if (track && !isExcludedAppleGenre(track.genre)) {
            this.writeCache(this.cacheKey(candidate), track);
          }
        }
      }
    }
  }

  /**
   * A playable track for the candidate, or null. Uses and fills the cache. The track's year
   * is the candidate's first-release year when known: a store dates a song by the album it
   * lists it on, often a remaster or a compilation. The cache keeps the store's own date.
   */
  async resolve(candidate: Candidate): Promise<Track | null> {
    const key = this.cacheKey(candidate);
    let cached = this.readCache(key);
    if (cached !== undefined) {
      this.stats.cached += 1;
    } else {
      try {
        cached = await this.lookupUncached(candidate);
      } catch {
        // A failed lookup is not a miss, so it is not cached; the next refresh tries again.
        this.stats.missed += 1;
        return null;
      }
      this.writeCache(key, cached);
    }
    if (!cached || isExcludedAppleGenre(cached.genre)) {
      this.stats.missed += 1;
      return null;
    }
    this.stats.resolved += 1;
    return {
      ...cached,
      year: candidate.firstReleaseYear ?? cached.year,
      genre: topGenre(candidate.tags) ?? cached.genre,
      isrc: cached.isrc ?? candidate.isrcs[0] ?? null,
      recordingMbid: candidate.recordingMbid,
      source: candidate.source,
      createdAt: Date.now(),
    };
  }

  private async lookupUncached(candidate: Candidate): Promise<CachedTrack | null> {
    const wanted = {
      artist: candidate.artist,
      title: candidate.title,
      album: candidate.album,
      exactVersion: candidate.exactVersion === true,
    };
    // A candidate a Deezer lane found carries its Deezer link and no Apple one: with the
    // Deezer fallback on, one Deezer request finds its preview exactly, before any search.
    if (
      this.deezer &&
      !candidate.urlRels.some((rel) => parseAppleMusicUrl(rel.url)) &&
      candidate.urlRels.some((rel) => parseDeezerTrackId(rel.url))
    ) {
      const direct = await this.lookupDeezer(candidate, true);
      if (direct) {
        return direct;
      }
    }
    try {
      for (const rel of candidate.urlRels) {
        const parsed = parseAppleMusicUrl(rel.url);
        if (!parsed) {
          continue;
        }
        const [item] = await this.itunes.lookup([parsed.id], parsed.storefront);
        const track = item ? trackFromItunes(item, parsed.storefront) : null;
        if (track) {
          return track;
        }
      }
      // Brackets usually hold a remaster note that stores spell differently, so they are left
      // out of the search, unless the version in them is the one wanted.
      const title = candidate.exactVersion
        ? candidate.title.replace(/[()[\]]/g, ' ')
        : candidate.title.replace(/\(.*?\)|\[.*?\]/g, '');
      const term = `${candidate.artist} ${title}`.replace(/\s+/g, ' ').trim();
      // The original is looked for among more results: remakes and compilations crowd it.
      const hits = await this.itunes.search(
        term,
        this.options.country,
        candidate.original ? ORIGINAL_SEARCH_LIMIT : undefined,
      );
      const hit = (candidate.original ? pickOriginal : pickHit)(
        hits
          .filter((item) => item.previewUrl)
          .map((item) => ({
            item,
            artist: item.artistName,
            title: item.trackName,
            album: item.collectionName ?? '',
            released: item.releaseDate ?? null,
          })),
        wanted,
      );
      if (hit) {
        const track = trackFromItunes(hit.item, this.options.country);
        if (track) {
          return track;
        }
      }
    } catch (error) {
      log.warn('iTunes lookup failed', { artist: candidate.artist, title: candidate.title, error });
      throw error;
    }
    if (this.deezer) {
      return this.lookupDeezer(candidate);
    }
    return null;
  }

  /** Deezer by the candidate's Deezer link, then (unless `byIdOnly`) by search. */
  private async lookupDeezer(candidate: Candidate, byIdOnly = false): Promise<CachedTrack | null> {
    const deezer = this.deezer as DeezerClient;
    for (const rel of candidate.urlRels) {
      const id = parseDeezerTrackId(rel.url);
      if (id) {
        const item = await deezer.track(id);
        const track = item ? trackFromDeezer(item) : null;
        if (track) {
          return track;
        }
      }
    }
    if (byIdOnly) {
      return null;
    }
    const hits = await deezer.search(candidate.artist, candidate.title);
    const hit = pickHit(
      hits
        .filter((item) => item.preview && item.artist)
        .map((item) => ({
          item,
          artist: item.artist?.name ?? '',
          title: item.title,
          album: item.album?.title ?? '',
        })),
      {
        artist: candidate.artist,
        title: candidate.title,
        album: candidate.album,
        exactVersion: candidate.exactVersion === true,
      },
    );
    return hit ? trackFromDeezer(hit.item) : null;
  }

  /**
   * An artist's best-known songs from the iTunes catalogue, already resolved: one search call
   * returns several playable tracks, which are written to the cache so `resolve` finds them.
   */
  async artistTopTracks(artist: string, limit: number, source: string): Promise<Candidate[]> {
    const hits = await this.itunes.search(
      artist,
      this.options.country,
      Math.max(10, limit * 4),
      'artistTerm',
    );
    const out: Candidate[] = [];
    const seen = new Set<string>();
    for (const item of hits) {
      if (out.length >= limit) {
        break;
      }
      const hit = {
        artist: item.artistName,
        title: item.trackName,
        album: item.collectionName ?? '',
      };
      if (
        !item.previewUrl ||
        !artistMatches(item.artistName, artist) ||
        versionMismatch(hit, { artist, title: '' }) !== null
      ) {
        continue;
      }
      const track = trackFromItunes(item, this.options.country);
      if (!track || isExcludedAppleGenre(track.genre) || seen.has(track.matchKey)) {
        continue;
      }
      seen.add(track.matchKey);
      const candidate: Candidate = {
        artist: item.artistName,
        title: item.trackName,
        album: item.collectionName ?? null,
        recordingMbid: null,
        isrcs: [],
        urlRels: [],
        genre: item.primaryGenreName ?? null,
        year: track.year,
        source,
      };
      this.writeCache(this.cacheKey(candidate), track);
      out.push(candidate);
    }
    return out;
  }

  /**
   * A fresh preview URL for a track whose stored URL stopped working, or null. Looks the
   * track up by its store id, so it costs one call and cannot pick a different song. A
   * listener is waiting, so it bypasses the refresh's rate limiter and gives up after a few
   * seconds.
   */
  async refreshPreviewUrl(track: Track, timeoutMs = PLAYBACK_LOOKUP_MS): Promise<string | null> {
    try {
      if (track.provider === 'itunes') {
        const item = await this.itunes.lookupNow(
          track.providerTrackId,
          track.storefront ?? this.options.country,
          timeoutMs,
        );
        return item?.previewUrl ?? null;
      }
      const item = await this.deezerClient?.track(track.providerTrackId, timeoutMs);
      return item?.preview ?? null;
    } catch (error) {
      log.warn('preview re-resolution failed', { track: track.id, error });
      return null;
    }
  }
}

/** Exposed for tests: whether a store hit would be rejected as the wrong version. */
export { versionMismatch };
