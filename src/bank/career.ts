/**
 * The career rule of a seeded playlist (`seeded.startedBy`, see build.ts): an artist whose
 * career started after that year is not banked for it.
 *
 * Deezer is asked first: the earliest release date among the artist's Deezer albums, singles
 * and compilations (one request, remembered for good). Deezer lists only reissues or later
 * albums for some old artists, so its year can be decades late; when it would leave an artist
 * out, MusicBrainz is asked to confirm (`musicBrainzStart`): the artist's begin year, else the
 * earliest first release among its release groups. The artist is left out only when both put
 * the start after the year. An artist left out is kept in `mb_cache` with both years, for the
 * refresh's shortfall warning.
 */
import type { Db } from '../db.ts';
import { readCache, writeCache } from '../discovery/earlier-releases.ts';
import { normalizeName } from '../discovery/normalize.ts';
import type { DeezerClient } from '../preview/deezer.ts';
import type { MusicBrainzClient } from '../sources/musicbrainz.ts';

/**
 * Where an artist left out is recorded. The version moves whenever the rule changes, so an
 * exclusion made under an earlier rule is neither counted nor trusted (see
 * `clearOldExclusions`).
 */
const EXCLUDED_PREFIX = 'career-excluded:v2:';

/**
 * The year of an artist's earliest release on Deezer, or null when Deezer lists none with a
 * date. Throws when Deezer cannot be read, so nothing is remembered. This is Deezer's answer
 * only: it never leaves an artist out alone (see the module comment).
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

/**
 * When MusicBrainz says an artist started: its life-span's begin year, else the earliest first
 * release among its release groups (only when the lookup lists them all). Null when there is
 * no answer: no such artist, no dates, or a name that does not single one artist out.
 *
 * The artist is matched by `mbid` when given (from the MusicBrainz recording its song was
 * matched to). Otherwise by a name search: the best-scored result is taken only when its
 * normalized name is the artist's and no other result has that name too. With namesakes
 * (two bands called the same) nothing is taken, so a younger namesake cannot condemn an old
 * artist and an older one cannot vouch for a young one; the caller then keeps the artist.
 *
 * Every answer is remembered for good. Throws when MusicBrainz cannot be read, and nothing is
 * remembered, so a later run asks again.
 */
export async function musicBrainzStart(
  db: Db,
  mb: Pick<MusicBrainzClient, 'artistCareer' | 'searchArtists'>,
  artist: { name: string; mbid: string | null },
  now: number,
): Promise<number | null> {
  let mbid = artist.mbid;
  if (!mbid) {
    const nameKey = `musicbrainz-artist-by-name:v1:${normalizeName(artist.name)}`;
    const known = readCache<string | null>(db, nameKey, Infinity, now);
    if (known !== undefined) {
      mbid = known;
    } else {
      const wanted = normalizeName(artist.name);
      const results = await mb.searchArtists(artist.name);
      const top = [...results].sort((a, b) => b.score - a.score)[0];
      const namesakes = results.filter((entry) => normalizeName(entry.name) === wanted);
      mbid = top && normalizeName(top.name) === wanted && namesakes.length === 1 ? top.mbid : null;
      writeCache(db, nameKey, mbid, now);
    }
    if (!mbid) {
      return null;
    }
  }
  const key = `musicbrainz-career-start:v1:${mbid}`;
  const cached = readCache<number | null>(db, key, Infinity, now);
  if (cached !== undefined) {
    return cached;
  }
  const career = await mb.artistCareer(mbid);
  const year = career
    ? (career.begin ?? (career.groupsComplete ? career.earliestGroup : null))
    : null;
  writeCache(db, key, year, now);
  return year;
}

/** Remembers an artist the career rule left out of a seeded playlist's bank. */
export function recordCareerExcluded(
  db: Db,
  playlistId: string,
  artist: string,
  years: { deezer: number; musicbrainz: number },
  now: number,
): void {
  writeCache(
    db,
    `${EXCLUDED_PREFIX}${playlistId}:${normalizeName(artist)}`,
    { artist, ...years },
    now,
  );
}

/** How many artists the career rule has left out of a seeded playlist's bank. */
export function careerExcludedCount(db: Db, playlistId: string): number {
  return (
    db
      .prepare('SELECT COUNT(*) AS n FROM mb_cache WHERE key LIKE ?')
      .get(`${EXCLUDED_PREFIX}${playlistId}:%`) as { n: number }
  ).n;
}

/**
 * Drops exclusions recorded under an earlier version of the rule (Deezer alone, which left
 * out old artists it listed only by reissues). Their artists are judged again when a lane
 * next finds them.
 */
export function clearOldExclusions(db: Db): void {
  db.prepare("DELETE FROM mb_cache WHERE key LIKE 'career-excluded:%' AND key NOT LIKE ?").run(
    `${EXCLUDED_PREFIX}%`,
  );
}
