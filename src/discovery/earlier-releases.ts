/**
 * Releases from earlier in the year for New Releases' fill (`newReleases.fillFromYear`): the
 * albums, EPs and singles first released between 1 January and the start of the fresh
 * releases feed (90 days back) by the artists the user plays now.
 *
 * ListenBrainz's fresh releases reach back 90 days, so the rest of the year comes from
 * MusicBrainz: a browse of each artist's release groups (one request, more for an artist with
 * over 100), then for each group in range its official releases (one request), the earliest
 * dated one taken. MusicBrainz allows one request a second, so the answers are kept in
 * `mb_cache`: an artist's groups for `GROUPS_DAYS` days (a group dated in the past does not
 * move, and a new one is in the feed first), a group's release for good.
 *
 * The releases come back in the fresh releases feed's shape, so the playlist's rules (types,
 * recent listens, order, tracks) apply to both alike.
 */
import type { Db } from '../db.ts';
import { logger } from '../log.ts';
import type { LbFreshRelease } from '../sources/listenbrainz-types.ts';
import type { MbGroupRelease, MbReleaseGroup, MusicBrainzClient } from '../sources/musicbrainz.ts';
import { NOT_NEW } from './new-releases.ts';

const log = logger('new-releases');

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days an artist's release groups are reused before they are browsed again. */
export const GROUPS_DAYS = 28;

/** The MusicBrainz lookups the fill makes; a test passes a fake. */
export type EarlierClient = Pick<MusicBrainzClient, 'releaseGroups' | 'groupReleases'>;

/** A cached answer, or undefined when there is none or it is older than `maxDays`. */
export function readCache<T>(db: Db, key: string, maxDays: number, now: number): T | undefined {
  const row = db.prepare('SELECT value, checked_at FROM mb_cache WHERE key = ?').get(key) as
    { value: string; checked_at: number } | undefined;
  return row && now - row.checked_at < maxDays * DAY_MS ? (JSON.parse(row.value) as T) : undefined;
}

export function writeCache(db: Db, key: string, value: unknown, now: number): void {
  db.prepare('INSERT OR REPLACE INTO mb_cache (key, value, checked_at) VALUES (?, ?, ?)').run(
    key,
    JSON.stringify(value),
    now,
  );
}

/**
 * The release groups of `artists` first released from `from` to `to` (YYYY-MM-DD, both
 * included), each as its earliest dated official release, in the fresh releases feed's shape.
 * An artist whose lookup fails is skipped, logged.
 */
export async function earlierReleases(
  db: Db,
  mb: EarlierClient,
  artists: string[],
  from: string,
  to: string,
  now = Date.now(),
): Promise<LbFreshRelease[]> {
  const out: LbFreshRelease[] = [];
  let looked = 0;
  for (const artist of artists) {
    try {
      let groups = readCache<MbReleaseGroup[]>(db, `artist-groups:${artist}`, GROUPS_DAYS, now);
      if (!groups) {
        groups = await mb.releaseGroups(artist);
        writeCache(db, `artist-groups:${artist}`, groups, now);
        looked += 1;
      }
      for (const group of groups) {
        // A date with only a year or month cannot be placed in the range.
        const date = group.firstReleaseDate;
        if (date.length !== 10 || date < from || date > to) {
          continue;
        }
        let release = readCache<MbGroupRelease | null>(
          db,
          `group-release:${group.id}`,
          Number.POSITIVE_INFINITY,
          now,
        );
        if (release === undefined) {
          release =
            (await mb.groupReleases(group.id))
              .filter((entry) => entry.date)
              .sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
          writeCache(db, `group-release:${group.id}`, release, now);
          looked += 1;
        }
        if (!release) {
          continue;
        }
        out.push({
          artist_credit_name: release.credit,
          artist_mbids: release.artistMbids.length > 0 ? release.artistMbids : [artist],
          caa_id: null,
          caa_release_mbid: null,
          release_date: date,
          release_group_mbid: group.id,
          release_group_primary_type: group.primaryType,
          // The feed carries one secondary type; the one that rules a release out comes first.
          release_group_secondary_type:
            group.secondaryTypes.find((type) => NOT_NEW.has(type.toLowerCase())) ??
            group.secondaryTypes[0] ??
            null,
          release_mbid: release.id,
          release_name: group.title,
        });
      }
    } catch (error) {
      log.warn('earlier releases of an artist could not be read', { artist, error });
    }
  }
  log.info('earlier releases looked up', {
    artists: artists.length,
    lookups: looked,
    releases: out.length,
  });
  return out;
}
