/**
 * The career rule of a seeded playlist (`seeded.startedBy`, see build.ts): an artist whose
 * first release is after that year is not banked for it. The first release is the earliest
 * release date among the artist's Deezer albums, singles and compilations (one request,
 * remembered for good in `mb_cache`); MusicBrainz is not asked. An artist left out is kept in
 * `mb_cache` too, with the year found, for the refresh's shortfall warning.
 */
import type { Db } from '../db.ts';
import { readCache, writeCache } from '../discovery/earlier-releases.ts';
import { normalizeName } from '../discovery/normalize.ts';
import type { DeezerClient } from '../preview/deezer.ts';

/**
 * The year of an artist's earliest release on Deezer, or null when Deezer lists none with a
 * date. Throws when Deezer cannot be read, so nothing is remembered.
 */
export async function firstReleaseYear(
  db: Db,
  deezer: Pick<DeezerClient, 'artistAlbums'>,
  artistId: number,
  now: number,
): Promise<number | null> {
  const key = `deezer-first-release:${artistId}`;
  const cached = readCache<number | null>(db, key, Infinity, now);
  if (cached !== undefined) {
    return cached;
  }
  const years = (await deezer.artistAlbums(artistId))
    .map((album) => Number(album.release_date?.slice(0, 4)))
    .filter((year) => Number.isInteger(year) && year > 1000);
  const year = years.length > 0 ? Math.min(...years) : null;
  writeCache(db, key, year, now);
  return year;
}

/** Remembers an artist the career rule left out of a seeded playlist's bank. */
export function recordCareerExcluded(
  db: Db,
  playlistId: string,
  artist: string,
  year: number,
  now: number,
): void {
  writeCache(db, `career-excluded:${playlistId}:${normalizeName(artist)}`, { artist, year }, now);
}

/** How many artists the career rule has left out of a seeded playlist's bank. */
export function careerExcludedCount(db: Db, playlistId: string): number {
  return (
    db
      .prepare('SELECT COUNT(*) AS n FROM mb_cache WHERE key LIKE ?')
      .get(`career-excluded:${playlistId}:%`) as { n: number }
  ).n;
}
