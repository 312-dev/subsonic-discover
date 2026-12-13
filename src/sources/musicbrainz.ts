/**
 * MusicBrainz client: related bands (through shared members), a release's track list, an
 * artist's release groups and a group's releases (New Releases' fill from earlier this year),
 * and a work's genres and recordings (New Releases' holiday and old-song checks).
 *
 * MusicBrainz allows one request per second per address and blocks callers that exceed it, so
 * every request goes through one serial queue spaced 1.1 s apart. It also requires a
 * descriptive User-Agent, which `request` sends.
 */
import {
  HttpError,
  pageBackoff,
  readJson,
  request,
  serverErrorBackoff,
  sleep,
  UpstreamPageError,
} from '../http.ts';
import { logger } from '../log.ts';

const log = logger('musicbrainz');

const INTERVAL_MS = 1100;
const MAX_MEMBERS_PER_SEED = 4;

export interface MbRelatedArtist {
  mbid: string;
  name: string;
  /** The seed band the listener already plays. */
  seedName: string;
  /** The member who connects the two. */
  via: string;
}

interface MbArtistRef {
  id: string;
  name: string;
  type?: string | null;
}

interface MbRelation {
  artist?: MbArtistRef;
  direction: string;
  type: string;
}

export interface MbReleaseTrack {
  recordingMbid: string;
  title: string;
  position: number;
  /** When the recording first came out (YYYY-MM-DD, or shorter), if MusicBrainz knows. */
  firstReleaseDate?: string;
  /** The works (songs) the recording performs, when MusicBrainz links them. */
  workMbids?: string[];
}

/**
 * A recording found by ISRC: its first release date (may be empty) and artist credit, and
 * what the search also returns: its title, length, ISRCs and its own tags (free-form tags
 * with vote counts; MusicBrainz genres are among them).
 */
export interface MbIsrcRecording {
  mbid: string;
  firstReleaseDate: string;
  credit: string;
  /** The credited artists' MBIDs, lead first. */
  artistMbids?: string[];
  title?: string;
  lengthMs?: number | null;
  isrcs?: string[];
  tags?: Array<{ name: string; count: number }>;
}

/** A recording of a work, from a browse by work. */
export interface MbWorkRecording {
  mbid: string;
  title: string;
  /** MusicBrainz's note telling it from others: "live, 2001-12-22: Brixton Academy". */
  disambiguation: string;
  /** YYYY-MM-DD, or shorter, or empty when MusicBrainz has no date. */
  firstReleaseDate: string;
  artistMbids: string[];
}

/** A recording from a search by artist and title. */
export interface MbArtistRecording {
  mbid: string;
  title: string;
  /** MusicBrainz's note telling it from others: "live, Tampa, FL, USA". */
  disambiguation: string;
  /** YYYY-MM-DD, or shorter, or empty when MusicBrainz has no date. */
  firstReleaseDate: string;
  lengthMs: number | null;
}

/** A release group from a browse by artist. */
export interface MbReleaseGroup {
  id: string;
  title: string;
  /** YYYY-MM-DD, or shorter, or empty when MusicBrainz has no date. */
  firstReleaseDate: string;
  primaryType: string | null;
  secondaryTypes: string[];
}

/** An official release of a release group, with its credit. */
export interface MbGroupRelease {
  id: string;
  date: string;
  credit: string;
  artistMbids: string[];
}

/** An artist's start as MusicBrainz knows it (see `artistCareer`). */
export interface MbArtistCareer {
  begin: number | null;
  earliestGroup: number | null;
  groupsComplete: boolean;
}

/** One artist search result. */
export interface MbArtistMatch {
  mbid: string;
  name: string;
  score: number;
}

/** Release groups an artist lookup with `inc=release-groups` lists at most. */
const ARTIST_GROUPS = 25;

/** Release groups per browse page; the most MusicBrainz allows. */
const BROWSE_LIMIT = 100;
/** Pages read per artist at most: an artist with more groups than this is cut short. */
const BROWSE_PAGES = 3;
/** ISRCs per search request; 40 keeps the query well inside the URL limit. */
const ISRC_BATCH = 40;

export class MusicBrainzClient {
  private readonly api: string;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly intervalMs: number;
  requestCount = 0;

  constructor(options: { api: string; intervalMs?: number }) {
    this.api = options.api.replace(/\/+$/, '');
    this.intervalMs = options.intervalMs ?? INTERVAL_MS;
  }

  private schedule<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.then(
      () => sleep(this.intervalMs),
      () => sleep(this.intervalMs),
    );
    return result;
  }

  private async getJson<T>(path: string): Promise<T> {
    const url = `${this.api}/ws/2${path}`;
    const fetchOnce = () =>
      this.schedule(() => {
        this.requestCount += 1;
        return request(url, { headers: { Accept: 'application/json' } });
      });
    for (let pages = 0; ; pages += 1) {
      let response = await fetchOnce();
      // MusicBrainz sheds load with 503: each retry waits longer, so one busy spell does not
      // fail a lookup a whole playlist depends on. A 4xx is not retried.
      for (let retry = 0; response.status >= 500; retry += 1) {
        const wait = serverErrorBackoff(retry);
        if (wait === null) {
          break;
        }
        await response.body?.cancel();
        await sleep(wait);
        response = await fetchOnce();
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new HttpError(response.status, url);
      }
      try {
        return await readJson<T>(response, url);
      } catch (error) {
        // An HTML page in place of JSON (a bot check or maintenance page) is waited out.
        const wait = error instanceof UpstreamPageError ? pageBackoff(pages) : null;
        if (wait === null) {
          throw error;
        }
        log.warn(
          `${(error as Error).message}; waiting ${Math.round(wait / 1000)} s before retrying`,
        );
        await sleep(wait);
      }
    }
  }

  /** The year a recording was first released, or null when MusicBrainz has no date for it. */
  async firstReleaseYear(mbid: string): Promise<number | null> {
    try {
      const body = await this.getJson<{ 'first-release-date'?: string }>(
        `/recording/${mbid}?fmt=json`,
      );
      return Number(body['first-release-date']?.slice(0, 4)) || null;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * When an artist began, for the career rule (bank/career.ts): the year of its life-span's
   * begin date, and the earliest first-release year among the release groups the lookup lists
   * (at most `ARTIST_GROUPS`; `groupsComplete` is false when the list may be cut short). Null
   * when MusicBrainz has no such artist.
   */
  async artistCareer(mbid: string): Promise<MbArtistCareer | null> {
    try {
      const body = await this.getJson<{
        'life-span'?: { begin?: string | null };
        'release-groups'?: Array<{ 'first-release-date'?: string }>;
      }>(`/artist/${mbid}?inc=release-groups&fmt=json`);
      const groups = body['release-groups'] ?? [];
      const years = groups
        .map((group) => Number(group['first-release-date']?.slice(0, 4)))
        .filter((year) => Number.isInteger(year) && year > 1000);
      return {
        begin: Number(body['life-span']?.begin?.slice(0, 4)) || null,
        earliestGroup: years.length > 0 ? Math.min(...years) : null,
        groupsComplete: groups.length < ARTIST_GROUPS,
      };
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /** Artists whose name matches `name`, with the search's score (100 is the best match). */
  async searchArtists(name: string): Promise<MbArtistMatch[]> {
    const phrase = name.replace(/[\\"]/g, ' ').trim();
    const query = encodeURIComponent(`artist:"${phrase}"`);
    const body = await this.getJson<{
      artists?: Array<{ id: string; name?: string; score?: number }>;
    }>(`/artist/?query=${query}&limit=10&fmt=json`);
    return (body.artists ?? []).map((artist) => ({
      mbid: artist.id,
      name: artist.name ?? '',
      score: artist.score ?? 0,
    }));
  }

  private async relations(mbid: string): Promise<MbRelation[]> {
    const body = await this.getJson<{ relations?: MbRelation[] }>(
      `/artist/${mbid}?inc=artist-rels&fmt=json`,
    );
    return body.relations ?? [];
  }

  /**
   * The other bands the members of these bands play in.
   *
   * Two hops: band to members (people), then each member out to their other groups. A seed
   * that fails is logged and skipped.
   */
  async relatedBands(
    seeds: Array<{ mbid: string; name: string }>,
    maxSeeds = 3,
  ): Promise<MbRelatedArtist[]> {
    const seedMbids = new Set(seeds.map((seed) => seed.mbid));
    const seen = new Set<string>();
    const related: MbRelatedArtist[] = [];
    for (const seed of seeds.slice(0, maxSeeds)) {
      try {
        const members = (await this.relations(seed.mbid))
          .filter(
            (relation) =>
              relation.type === 'member of band' &&
              relation.direction === 'backward' &&
              relation.artist,
          )
          .slice(0, MAX_MEMBERS_PER_SEED);
        for (const member of members) {
          const person = member.artist as MbArtistRef;
          for (const relation of await this.relations(person.id)) {
            const band = relation.artist;
            if (
              relation.type !== 'member of band' ||
              relation.direction !== 'forward' ||
              !band ||
              band.type !== 'Group' ||
              seedMbids.has(band.id) ||
              seen.has(band.id)
            ) {
              continue;
            }
            seen.add(band.id);
            related.push({ mbid: band.id, name: band.name, seedName: seed.name, via: person.name });
          }
        }
      } catch (error) {
        log.warn('related bands failed for seed', { seed: seed.name, error });
      }
    }
    return related;
  }

  /** An artist's albums, EPs and singles: a browse of release groups by artist. */
  async releaseGroups(artistMbid: string): Promise<MbReleaseGroup[]> {
    const out: MbReleaseGroup[] = [];
    for (let page = 0; page < BROWSE_PAGES; page += 1) {
      const body = await this.getJson<{
        'release-group-count'?: number;
        'release-groups'?: Array<{
          id: string;
          title: string;
          'first-release-date'?: string;
          'primary-type'?: string | null;
          'secondary-types'?: string[];
        }>;
      }>(
        `/release-group?artist=${artistMbid}&type=album|ep|single&limit=${BROWSE_LIMIT}&offset=${page * BROWSE_LIMIT}&fmt=json`,
      );
      const groups = body['release-groups'] ?? [];
      out.push(
        ...groups.map((group) => ({
          id: group.id,
          title: group.title,
          firstReleaseDate: group['first-release-date'] ?? '',
          primaryType: group['primary-type'] ?? null,
          secondaryTypes: group['secondary-types'] ?? [],
        })),
      );
      if (groups.length < BROWSE_LIMIT || out.length >= (body['release-group-count'] ?? 0)) {
        break;
      }
    }
    return out;
  }

  /** A release group's official releases with their artist credits. */
  async groupReleases(groupMbid: string): Promise<MbGroupRelease[]> {
    const body = await this.getJson<{
      releases?: Array<{
        id: string;
        date?: string;
        'artist-credit'?: Array<{ name: string; joinphrase?: string; artist?: { id: string } }>;
      }>;
    }>(`/release?release-group=${groupMbid}&status=official&inc=artist-credits&limit=25&fmt=json`);
    return (body.releases ?? []).map((release) => ({
      id: release.id,
      date: release.date ?? '',
      credit: (release['artist-credit'] ?? [])
        .map((part) => `${part.name}${part.joinphrase ?? ''}`)
        .join(''),
      artistMbids: (release['artist-credit'] ?? [])
        .map((part) => part.artist?.id)
        .filter((id): id is string => Boolean(id)),
    }));
  }

  /** The tracks of a release, in order, with the works each recording performs. */
  async releaseTracks(releaseMbid: string): Promise<MbReleaseTrack[]> {
    const body = await this.getJson<{
      media?: Array<{
        tracks?: Array<{
          position: number;
          title: string;
          recording?: {
            id: string;
            'first-release-date'?: string;
            relations?: Array<{ type: string; work?: { id: string } }>;
          };
        }>;
      }>;
    }>(`/release/${releaseMbid}?inc=recordings+recording-level-rels+work-rels&fmt=json`);
    const tracks: MbReleaseTrack[] = [];
    for (const medium of body.media ?? []) {
      for (const track of medium.tracks ?? []) {
        if (track.recording?.id) {
          const works = (track.recording.relations ?? [])
            .filter((relation) => relation.type === 'performance' && relation.work?.id)
            .map((relation) => relation.work?.id as string);
          tracks.push({
            recordingMbid: track.recording.id,
            title: track.title,
            position: tracks.length + 1,
            ...(track.recording['first-release-date']
              ? { firstReleaseDate: track.recording['first-release-date'] }
              : {}),
            ...(works.length > 0 ? { workMbids: works } : {}),
          });
        }
      }
    }
    return tracks;
  }

  /**
   * Recordings by ISRC, from the search API (40 ISRCs a request), each with its first release
   * date and artist credit, earliest first. An ISRC is not always unique on MusicBrainz: a
   * reissue, an edit or a wrongly entered audiobook chapter can carry another recording's
   * code, so the caller checks the credit. The search sheds load with 503 more often than
   * lookups, so a request is tried up to three times. An ISRC the search answered with no
   * recording maps to an empty list; one whose request failed is left out of the map.
   */
  async recordingsByIsrc(isrcs: string[]): Promise<Map<string, MbIsrcRecording[]>> {
    const out = new Map<string, MbIsrcRecording[]>();
    for (let index = 0; index < isrcs.length; index += ISRC_BATCH) {
      const batch = isrcs.slice(index, index + ISRC_BATCH);
      const query = encodeURIComponent(`isrc:(${batch.join(' OR ')})`);
      let body: {
        recordings?: Array<{
          id: string;
          title?: string;
          length?: number | null;
          isrcs?: string[];
          tags?: Array<{ name: string; count: number }>;
          'first-release-date'?: string;
          'artist-credit'?: Array<{ name: string; joinphrase?: string; artist?: { id: string } }>;
        }>;
      } | null = null;
      for (let attempt = 0; attempt < 3 && !body; attempt += 1) {
        try {
          body = await this.getJson(`/recording/?query=${query}&limit=100&fmt=json`);
        } catch (error) {
          if (attempt === 2) {
            log.warn('recordings by ISRC failed', { isrcs: batch.length, error });
          }
        }
      }
      for (const recording of body?.recordings ?? []) {
        const entry: MbIsrcRecording = {
          mbid: recording.id,
          firstReleaseDate: recording['first-release-date'] ?? '',
          credit: (recording['artist-credit'] ?? [])
            .map((part) => `${part.name}${part.joinphrase ?? ''}`)
            .join(''),
          artistMbids: (recording['artist-credit'] ?? [])
            .map((part) => part.artist?.id)
            .filter((id): id is string => Boolean(id)),
          ...(recording.title ? { title: recording.title } : {}),
          lengthMs: recording.length ?? null,
          isrcs: recording.isrcs ?? [],
          tags: recording.tags ?? [],
        };
        for (const isrc of recording.isrcs ?? []) {
          if (batch.includes(isrc)) {
            out.set(isrc, [...(out.get(isrc) ?? []), entry]);
          }
        }
      }
      if (body) {
        for (const isrc of batch) {
          if (!out.has(isrc)) {
            out.set(isrc, []);
          }
        }
      }
    }
    for (const list of out.values()) {
      list.sort((a, b) =>
        (a.firstReleaseDate || '9999').localeCompare(b.firstReleaseDate || '9999'),
      );
    }
    return out;
  }

  /**
   * An artist's recordings titled `title` (the search's phrase match, so "Rock Candy (demo)"
   * comes back too), each with its first release date, length and disambiguation: one page of
   * `BROWSE_LIMIT`, best matches first.
   */
  async artistRecordings(artistMbid: string, title: string): Promise<MbArtistRecording[]> {
    const phrase = title.replace(/[\\"]/g, ' ').trim();
    const query = encodeURIComponent(`arid:${artistMbid} AND recording:"${phrase}"`);
    const body = await this.getJson<{
      recordings?: Array<{
        id: string;
        title?: string;
        disambiguation?: string;
        length?: number | null;
        'first-release-date'?: string;
      }>;
    }>(`/recording/?query=${query}&limit=${BROWSE_LIMIT}&fmt=json`);
    return (body.recordings ?? []).map((recording) => ({
      mbid: recording.id,
      title: recording.title ?? '',
      disambiguation: recording.disambiguation ?? '',
      firstReleaseDate: recording['first-release-date'] ?? '',
      lengthMs: recording.length ?? null,
    }));
  }

  /** A work's curated genres, lower case. */
  async workGenres(workMbid: string): Promise<string[]> {
    const body = await this.getJson<{ genres?: Array<{ name: string }> }>(
      `/work/${workMbid}?inc=genres&fmt=json`,
    );
    return (body.genres ?? []).map((genre) => genre.name.toLowerCase());
  }

  /**
   * Recordings of a work with their first release dates and artists: one browse page of
   * `BROWSE_LIMIT`. A standard recorded by hundreds of artists is cut short at that.
   */
  async workRecordings(workMbid: string): Promise<MbWorkRecording[]> {
    const body = await this.getJson<{
      recordings?: Array<{
        id: string;
        title: string;
        disambiguation?: string;
        'first-release-date'?: string;
        'artist-credit'?: Array<{ artist?: { id: string } }>;
      }>;
    }>(`/recording?work=${workMbid}&inc=artist-credits&limit=${BROWSE_LIMIT}&fmt=json`);
    return (body.recordings ?? []).map((recording) => ({
      mbid: recording.id,
      title: recording.title,
      disambiguation: recording.disambiguation ?? '',
      firstReleaseDate: recording['first-release-date'] ?? '',
      artistMbids: (recording['artist-credit'] ?? [])
        .map((part) => part.artist?.id)
        .filter((id): id is string => Boolean(id)),
    }));
  }
}
