/**
 * The New Releases playlist: what came out in the last `days` days from artists the user
 * listens to now, up to `perArtist` tracks each.
 *
 * - Releases come from ListenBrainz's fresh releases for the user. It lists only artists the
 *   user has played at least 10 times, and its `confidence` is the user's listen count for the
 *   artist over all time, which `minListens` is checked against. One request covers every
 *   artist.
 * - Recent listens: the artist also needs `recentListens` listens in the last `recentDays`
 *   days, counted from the history walk's `artist_listens` table (see listen-index.ts). A
 *   release credited to several artists qualifies through any of them: each artist MBID, and
 *   the credited name and its lead artist, are looked up, and the largest count is used.
 * - Order: by recent listens, the last 90 days counting double, so an artist played often
 *   this season comes before one played often months ago; then newest release first.
 * - Until the history walk has counted back over the whole window, or when the walk is off
 *   (SD_HISTORY_WALK=false), the recent rule is skipped: all-time listens only, newest
 *   release first, then the artist the user has played most.
 * - New music only: albums, EPs and singles, not live, compilation, remix or demo releases.
 *   A release dated in the window that is a reissue in disguise (a remaster under a new
 *   release group) cannot be told from MusicBrainz's data; a track whose recording was first
 *   released before the window is left out, which catches the ones MusicBrainz files under
 *   the original recordings.
 * - Work checks (`workScreen`): a track whose song (its MusicBrainz work) the release's artist
 *   recorded before is left out, which catches a reissue MusicBrainz files as a new recording
 *   (J.J. Cale's "Roll On", 2009, out again as a 2026 single); so is a new recording of a
 *   holiday song, when the work is filed as one and the recording is not (a Christmas single
 *   Apple files as "Folk"). Only the tracks a playlist would take are checked.
 * - Tracks come from the release's MusicBrainz track list: the title track first (a single's
 *   song), then the rest in track order.
 * - Fill (`fillFromYear`, on by default): when the week's releases give fewer tracks than
 *   `size`, releases from earlier in the calendar year follow, by artists that pass the
 *   recent-listens rule, with no track the user has heard (`fillReleases`), after the week's.
 *   The per-artist cap covers both; a track offered before is not offered again, so the fill
 *   drains over the weeks. It needs the recent counts, so it waits while they are not ready.
 */
import { isAbortError } from '../http.ts';
import { logger } from '../log.ts';
import { artistKeys, type ArtistListens } from '../sources/listen-index.ts';
import type { LbFreshRelease } from '../sources/listenbrainz-types.ts';
import type { MbReleaseTrack, MbWorkRecording } from '../sources/musicbrainz.ts';
import type { Candidate } from './candidates.ts';
import { isHolidayGenre } from './genre.ts';
import { normalizeName } from './normalize.ts';

/** Recent listens by artist key, and how many an artist needs (see listen-index.ts). */
export interface RecentListens {
  counts: Map<string, ArtistListens>;
  minListens: number;
}

/**
 * The user's recent listens of a release's artists: `listens` in the whole window, and
 * `score`, the same with the last 90 days counted twice; each the largest over the release's
 * artist keys.
 */
export function releaseListens(
  release: LbFreshRelease,
  counts: Map<string, ArtistListens>,
): { listens: number; score: number } {
  let listens = 0;
  let score = 0;
  for (const key of artistKeys(release.artist_mbids, release.artist_credit_name)) {
    const count = counts.get(key);
    if (count) {
      listens = Math.max(listens, count.window);
      score = Math.max(score, count.window + count.recent);
    }
  }
  return { listens, score };
}

const RELEASE_TYPES = new Set(['album', 'ep', 'single']);
export const NOT_NEW = new Set([
  'live',
  'compilation',
  'remix',
  'demo',
  'dj-mix',
  'mixtape/street',
]);

/** Album, EP or single, and not live, compilation, remix or demo. */
function isNewMusic(release: LbFreshRelease): boolean {
  return (
    RELEASE_TYPES.has(String(release.release_group_primary_type).toLowerCase()) &&
    !NOT_NEW.has(String(release.release_group_secondary_type ?? '').toLowerCase())
  );
}

/** The first day after the window: a release dated after `today` minus `days` is in it. */
export function windowStart(today: string, days: number): string {
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - days + 1);
  return start.toISOString().slice(0, 10);
}

/**
 * The releases that qualify, in playlist order. With `recent`, by the artist's recent
 * listens, then newest first; without it (counts not ready), newest first, then by the
 * artist's all-time listens.
 */
export function eligibleReleases(
  releases: LbFreshRelease[],
  options: { days: number; minListens: number },
  today: string,
  inLibrary?: (artist: string) => boolean,
  recent?: RecentListens | null,
): LbFreshRelease[] {
  const from = windowStart(today, options.days);
  const listens = new Map(
    recent ? releases.map((release) => [release, releaseListens(release, recent.counts)]) : [],
  );
  const scoreOf = (release: LbFreshRelease) => listens.get(release)?.score ?? 0;
  return releases
    .filter(
      (release) =>
        release.release_date >= from &&
        release.release_date <= today &&
        isNewMusic(release) &&
        (release.confidence ?? 0) >= options.minListens &&
        (!recent || (listens.get(release)?.listens ?? 0) >= recent.minListens) &&
        (!inLibrary || inLibrary(release.artist_credit_name)),
    )
    .sort((a, b) =>
      recent
        ? scoreOf(b) - scoreOf(a) || b.release_date.localeCompare(a.release_date)
        : b.release_date.localeCompare(a.release_date) || (b.confidence ?? 0) - (a.confidence ?? 0),
    );
}

/**
 * The fill from earlier in the year, in playlist order: releases first out between 1 January
 * and the window, from the fresh releases feed (`feed`, the last 90 days) and from
 * MusicBrainz (`earlier`, before that; see earlier-releases.ts). The feed's `listen_count`
 * cannot tell a release the user has played (it was 0 on every one of 1,278 releases on
 * 2026-12-11, 17 of them with a heard title track), so `newReleaseCandidates` checks each
 * fill release's tracks against the heard index. The same rules as the week's: new music only, the
 * artist in the library when one is configured, `recent.minListens` recent listens, and
 * `minListens` all-time listens, for which a release MusicBrainz found counts its recent
 * listens (all-time listens are at least as many). By recent listens, then newest first.
 */
export function fillReleases(
  feed: LbFreshRelease[],
  earlier: LbFreshRelease[],
  options: { days: number; minListens: number },
  today: string,
  recent: RecentListens,
  inLibrary?: (artist: string) => boolean,
): LbFreshRelease[] {
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const weekFrom = windowStart(today, options.days);
  const inFeed = new Set(feed.map((release) => release.release_group_mbid));
  const listens = new Map<LbFreshRelease, { listens: number; score: number }>();
  const listensOf = (release: LbFreshRelease) => {
    let found = listens.get(release);
    if (!found) {
      found = releaseListens(release, recent.counts);
      listens.set(release, found);
    }
    return found;
  };
  return [...feed, ...earlier.filter((release) => !inFeed.has(release.release_group_mbid))]
    .filter(
      (release) =>
        release.release_date >= yearStart &&
        release.release_date < weekFrom &&
        isNewMusic(release) &&
        Math.max(release.confidence ?? 0, listensOf(release).listens) >= options.minListens &&
        listensOf(release).listens >= recent.minListens &&
        (!inLibrary || inLibrary(release.artist_credit_name)),
    )
    .sort(
      (a, b) =>
        listensOf(b).score - listensOf(a).score || b.release_date.localeCompare(a.release_date),
    );
}

/** The fill releases among those passed to `newReleaseCandidates`, and the heard check. */
export interface FillOptions {
  releases: Set<LbFreshRelease>;
  /** Whether the user has heard a track; a fill release with a heard track is left out. */
  heard: (track: { artist: string; title: string; recordingMbid: string }) => boolean;
  /** Whether a track was offered before; it is not taken, as the playlist would refuse it. */
  offered: (track: { artist: string; title: string }) => boolean;
  /**
   * Fill candidates wanted at most: once reached, no further fill release's track list is
   * read (MusicBrainz, one request a second, and a year holds hundreds of releases).
   */
  limit: number;
}

/** A live recording, by MusicBrainz's disambiguation ("live, 2001-12-22: ...") or its title. */
const LIVE = /\blive\b/i;

/** The MusicBrainz lookups the work checks need; a refresh answers them from `mb_cache`. */
export interface WorkLookups {
  workGenres(workMbid: string): Promise<string[]>;
  workRecordings(workMbid: string): Promise<MbWorkRecording[]>;
}

/**
 * Whether a track of a release is new music by its works: null when it is, else why not.
 * `before` is the first day the playlist counts as new (the window's, or 1 January for the
 * fill).
 */
export type TrackScreen = (
  track: MbReleaseTrack,
  release: LbFreshRelease,
  before: string,
) => Promise<string | null>;

/**
 * The work checks: with `holiday`, a work filed under a holiday genre leaves the track out
 * ("holiday song"); and a work any of the release's artists has a recording of that first
 * came out before `before` leaves it out ("earlier recording by the artist"). Another
 * artist's earlier recording does not count: a cover of an old song is new music. Nor does a
 * live one (MusicBrainz notes "live, <date>" or the title says "Live"): a song played on
 * television before its studio release is still new. A lookup
 * that fails leaves the track in. `leftOut` hears each reason, for the log.
 */
export function workScreen(
  lookups: WorkLookups,
  options: { holiday: boolean },
  leftOut?: (reason: string, track: MbReleaseTrack, release: LbFreshRelease) => void,
): TrackScreen {
  return async (track, release, before) => {
    for (const work of track.workMbids ?? []) {
      let reason: string | null = null;
      try {
        if (options.holiday && (await lookups.workGenres(work)).some(isHolidayGenre)) {
          reason = 'holiday song';
        } else if (
          (await lookups.workRecordings(work)).some(
            (recording) =>
              recording.mbid !== track.recordingMbid &&
              recording.firstReleaseDate !== '' &&
              recording.firstReleaseDate < before &&
              !LIVE.test(`${recording.title} ${recording.disambiguation}`) &&
              recording.artistMbids.some((id) => release.artist_mbids.includes(id)),
          )
        ) {
          reason = 'earlier recording by the artist';
        }
      } catch {
        continue;
      }
      if (reason) {
        leftOut?.(reason, track, release);
        return reason;
      }
    }
    return null;
  };
}

const log = logger('new-releases');

/** Track lists that fail to read in a row before the upstream counts as down and the list fails. */
const UNREAD_LIMIT = 3;

/**
 * Candidates from the qualifying releases, at most `perArtist` per artist, in playlist
 * order. `releaseTracks` reads a release's track list (MusicBrainz, one request a second);
 * a release whose list cannot be read is passed over, and `UNREAD_LIMIT` failures in a row
 * fail the call.
 * The releases of `fill` are from earlier in the year: a track first released before that
 * year is left out, as is the whole release when the user has heard any of its tracks, and
 * their candidates are marked `earlierRelease`. `screen` (see `workScreen`) checks each track
 * the playlist would take, in order, until the artist's share is full.
 */
export async function newReleaseCandidates(
  releases: LbFreshRelease[],
  options: { days: number; perArtist: number },
  today: string,
  releaseTracks: (releaseMbid: string) => Promise<MbReleaseTrack[]>,
  fill?: FillOptions,
  screen?: TrackScreen,
): Promise<Candidate[]> {
  const weekFrom = windowStart(today, options.days);
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const perArtist = new Map<string, number>();
  const out: Candidate[] = [];
  let filled = 0;
  let unread = 0;
  for (const release of releases) {
    const artist = release.artist_mbids[0] ?? normalizeName(release.artist_credit_name);
    const room = options.perArtist - (perArtist.get(artist) ?? 0);
    if (room <= 0) {
      continue;
    }
    const earlier = fill?.releases.has(release) ?? false;
    if (earlier && filled >= (fill?.limit ?? Number.POSITIVE_INFINITY)) {
      continue;
    }
    let all: MbReleaseTrack[];
    try {
      all = await releaseTracks(release.release_mbid);
      unread = 0;
    } catch (error) {
      unread += 1;
      if (isAbortError(error) || unread >= UNREAD_LIMIT) {
        throw error;
      }
      log.warn('new release passed over: its track list could not be read', {
        artist: release.artist_credit_name,
        release: release.release_mbid,
        error,
      });
      continue;
    }
    if (
      earlier &&
      all.some((track) =>
        fill?.heard({
          artist: release.artist_credit_name,
          title: track.title,
          recordingMbid: track.recordingMbid,
        }),
      )
    ) {
      continue;
    }
    const from = earlier ? yearStart : weekFrom;
    const tracks = all.filter(
      (track) =>
        (!track.firstReleaseDate || track.firstReleaseDate >= from) &&
        !(earlier && fill?.offered({ artist: release.artist_credit_name, title: track.title })),
    );
    const title = normalizeName(release.release_name);
    const ordered: MbReleaseTrack[] = [];
    for (const track of [
      ...tracks.filter((track) => normalizeName(track.title) === title),
      ...tracks.filter((track) => normalizeName(track.title) !== title),
    ]) {
      if (ordered.length >= room) {
        break;
      }
      if (!screen || (await screen(track, release, from)) === null) {
        ordered.push(track);
      }
    }
    for (const track of ordered) {
      out.push({
        artist: release.artist_credit_name,
        title: track.title,
        album: release.release_name,
        recordingMbid: track.recordingMbid,
        isrcs: [],
        urlRels: [],
        year: Number(release.release_date.slice(0, 4)) || null,
        firstReleaseYear: Number(release.release_date.slice(0, 4)) || null,
        source: 'new-releases',
        releaseDate: release.release_date,
        exactVersion: true,
        artistListens: release.confidence ?? 0,
        ...(earlier ? { earlierRelease: true } : {}),
      });
    }
    perArtist.set(artist, (perArtist.get(artist) ?? 0) + ordered.length);
    if (earlier) {
      filled += ordered.length;
    }
  }
  return out;
}
