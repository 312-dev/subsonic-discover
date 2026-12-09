/**
 * The New Releases playlist: what came out in the last `days` days from artists the user
 * listens to, up to `perArtist` tracks each.
 *
 * - Releases come from ListenBrainz's fresh releases for the user. It lists only artists the
 *   user has played at least 10 times, and its `confidence` is the user's listen count for the
 *   artist, which `minListens` is checked against. One request covers every artist.
 * - New music only: albums, EPs and singles, not live, compilation, remix or demo releases.
 *   A release dated in the window that is a reissue in disguise (a remaster under a new
 *   release group) cannot be told from MusicBrainz's data; a track whose recording was first
 *   released before the window is left out, which catches the ones MusicBrainz files under
 *   the original recordings.
 * - Tracks come from the release's MusicBrainz track list: the title track first (a single's
 *   song), then the rest in track order.
 * - Order: newest release first, then the artist the user listens to most.
 */
import type { LbFreshRelease } from '../sources/listenbrainz-types.ts';
import type { MbReleaseTrack } from '../sources/musicbrainz.ts';
import type { Candidate } from './candidates.ts';
import { normalizeName } from './normalize.ts';

const RELEASE_TYPES = new Set(['album', 'ep', 'single']);
const NOT_NEW = new Set(['live', 'compilation', 'remix', 'demo', 'dj-mix', 'mixtape/street']);

/** The first day after the window: a release dated after `today` minus `days` is in it. */
function windowStart(today: string, days: number): string {
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - days + 1);
  return start.toISOString().slice(0, 10);
}

/** The releases that qualify, newest first, then by the artist's listens. */
export function eligibleReleases(
  releases: LbFreshRelease[],
  options: { days: number; minListens: number },
  today: string,
  inLibrary?: (artist: string) => boolean,
): LbFreshRelease[] {
  const from = windowStart(today, options.days);
  return releases
    .filter(
      (release) =>
        release.release_date >= from &&
        release.release_date <= today &&
        RELEASE_TYPES.has(String(release.release_group_primary_type).toLowerCase()) &&
        !NOT_NEW.has(String(release.release_group_secondary_type ?? '').toLowerCase()) &&
        (release.confidence ?? 0) >= options.minListens &&
        (!inLibrary || inLibrary(release.artist_credit_name)),
    )
    .sort(
      (a, b) =>
        b.release_date.localeCompare(a.release_date) || (b.confidence ?? 0) - (a.confidence ?? 0),
    );
}

/**
 * Candidates from the qualifying releases, at most `perArtist` per artist, in playlist
 * order. `releaseTracks` reads a release's track list (MusicBrainz, one request a second).
 */
export async function newReleaseCandidates(
  releases: LbFreshRelease[],
  options: { days: number; perArtist: number },
  today: string,
  releaseTracks: (releaseMbid: string) => Promise<MbReleaseTrack[]>,
): Promise<Candidate[]> {
  const from = windowStart(today, options.days);
  const perArtist = new Map<string, number>();
  const out: Candidate[] = [];
  for (const release of releases) {
    const artist = release.artist_mbids[0] ?? normalizeName(release.artist_credit_name);
    const room = options.perArtist - (perArtist.get(artist) ?? 0);
    if (room <= 0) {
      continue;
    }
    const tracks = (await releaseTracks(release.release_mbid)).filter(
      (track) => !track.firstReleaseDate || track.firstReleaseDate >= from,
    );
    const title = normalizeName(release.release_name);
    const ordered = [
      ...tracks.filter((track) => normalizeName(track.title) === title),
      ...tracks.filter((track) => normalizeName(track.title) !== title),
    ].slice(0, room);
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
      });
    }
    perArtist.set(artist, (perArtist.get(artist) ?? 0) + ordered.length);
  }
  return out;
}
