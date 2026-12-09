/**
 * MusicBrainz client: related bands (through shared members) and a release's track list.
 *
 * MusicBrainz allows one request per second per address and blocks callers that exceed it, so
 * every request goes through one serial queue spaced 1.1 s apart. It also requires a
 * descriptive User-Agent, which `request` sends.
 */
import { HttpError, pageBackoff, readJson, request, sleep, UpstreamPageError } from '../http.ts';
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
}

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
      // MusicBrainz sheds load with 503; one retry, a 4xx is not retried.
      if (response.status >= 500) {
        await response.body?.cancel();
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

  /** The tracks of a release, in order. */
  async releaseTracks(releaseMbid: string): Promise<MbReleaseTrack[]> {
    const body = await this.getJson<{
      media?: Array<{
        tracks?: Array<{
          position: number;
          title: string;
          recording?: { id: string; 'first-release-date'?: string };
        }>;
      }>;
    }>(`/release/${releaseMbid}?inc=recordings&fmt=json`);
    const tracks: MbReleaseTrack[] = [];
    for (const medium of body.media ?? []) {
      for (const track of medium.tracks ?? []) {
        if (track.recording?.id) {
          tracks.push({
            recordingMbid: track.recording.id,
            title: track.title,
            position: tracks.length + 1,
            ...(track.recording['first-release-date']
              ? { firstReleaseDate: track.recording['first-release-date'] }
              : {}),
          });
        }
      }
    }
    return tracks;
  }
}
