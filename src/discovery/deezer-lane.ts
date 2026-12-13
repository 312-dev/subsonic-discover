/**
 * The Deezer discovery lanes (SD_DEEZER_LANE, off by default), seeded by the artists the user
 * has played most lately (the history walk's `artist_listens`, see listen-index.ts):
 *
 *   deezer-radio    tracks of each seed's Deezer artist radio: the seed and artists like it.
 *                   Measured on one listening history, 23 percent were heard already and 85
 *                   percent were by artists the listener knows, so this lane finds unheard
 *                   songs near artists they play.
 *   deezer-related  top tracks of artists Deezer relates to the seeds that the user has no
 *                   listens of. Measured, 84 percent of related artists were known to the
 *                   listener, so few are left, but they are new.
 *
 * A seed is looked up by name on Deezer and used only when Deezer's name normalizes to the
 * same; a credit ("A feat. B") finds no artist and is passed over for the next seed. Each lane
 * track's full Deezer record is read for its ISRC (for the owned check) and release date.
 * Every candidate carries its Deezer link, so with the Deezer preview fallback on its preview
 * is found exactly, and `via`, the seed that led to it.
 *
 * About 170 requests at the client's rate limit (40 per 5 seconds): some 20 seconds.
 */
import { logger } from '../log.ts';
import type { DeezerArtist, DeezerClient, DeezerTrack } from '../preview/deezer.ts';
import type { Candidate } from './candidates.ts';
import { normalizeName } from './normalize.ts';

const log = logger('deezer');

/** Seeds used, and names tried to find them (a credit or an unknown name finds none). */
export const SEEDS = 10;
const SEED_TRIES = 20;
export const RADIO_TRACKS_PER_SEED = 8;
export const RELATED_ARTISTS = 12;
export const TRACKS_PER_RELATED = 3;

/** The part of the Deezer client the lanes use; a test passes a fake. */
export type DeezerLaneClient = Pick<
  DeezerClient,
  'searchArtist' | 'relatedArtists' | 'artistRadio' | 'artistTop' | 'track'
>;

export interface DeezerLaneInput {
  deezer: DeezerLaneClient;
  /** The user's most played artists lately, by normalized name, most played first. */
  seeds: string[];
  /** Whether the user knows an artist already (has listens, owns it, or it is in their stats). */
  isKnown: (name: string) => boolean;
  /** An artist's MBID by name, when known, so its tags can stand in for the track's. */
  artistMbid: (name: string) => string | null;
}

export interface DeezerLanes {
  radio: Candidate[];
  related: Candidate[];
  /** The seeds found on Deezer, by Deezer's name. */
  seeds: string[];
}

/** Round-robin over lists, so each seed contributes in turn. */
function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) {
      const item = list[index];
      if (item !== undefined) {
        out.push(item);
      }
    }
  }
  return out;
}

function toCandidate(
  track: DeezerTrack,
  full: DeezerTrack | null,
  source: string,
  via: string,
  input: DeezerLaneInput,
): Candidate | null {
  const artist = full?.artist?.name ?? track.artist?.name;
  if (!artist || !track.title) {
    return null;
  }
  const date = full?.release_date ?? full?.album?.release_date ?? track.release_date;
  return {
    artist,
    title: track.title,
    album: track.album?.title ?? full?.album?.title ?? null,
    recordingMbid: null,
    isrcs: full?.isrc ? [full.isrc] : [],
    urlRels: [{ type: 'deezer', url: track.link ?? `https://www.deezer.com/track/${track.id}` }],
    artistMbid: input.artistMbid(artist),
    year: Number(date?.slice(0, 4)) || null,
    source,
    via,
  };
}

/** Reads each track's full record (ISRC, date) and turns the tracks into candidates. */
async function candidates(
  picked: Array<{ track: DeezerTrack; via: string }>,
  source: string,
  input: DeezerLaneInput,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const { track, via } of picked) {
    const full = await input.deezer.track(String(track.id));
    const candidate = toCandidate(track, full, source, via, input);
    if (candidate) {
      out.push(candidate);
    }
  }
  return out;
}

export async function deezerLanes(input: DeezerLaneInput): Promise<DeezerLanes> {
  const seeds: DeezerArtist[] = [];
  for (const name of input.seeds.slice(0, SEED_TRIES)) {
    if (seeds.length >= SEEDS) {
      break;
    }
    const found = (await input.deezer.searchArtist(name)).find(
      (artist) => normalizeName(artist.name) === name,
    );
    if (found && !seeds.some((seed) => seed.id === found.id)) {
      seeds.push(found);
    }
  }

  const radioLists: Array<Array<{ track: DeezerTrack; via: string }>> = [];
  const relatedLists: Array<Array<{ artist: DeezerArtist; via: string }>> = [];
  for (const seed of seeds) {
    radioLists.push(
      (await input.deezer.artistRadio(seed.id))
        .slice(0, RADIO_TRACKS_PER_SEED)
        .map((track) => ({ track, via: seed.name })),
    );
    relatedLists.push(
      (await input.deezer.relatedArtists(seed.id))
        .filter((artist) => !input.isKnown(artist.name))
        .map((artist) => ({ artist, via: seed.name })),
    );
  }

  const related: Array<{ artist: DeezerArtist; via: string }> = [];
  for (const entry of interleave(relatedLists)) {
    if (related.length >= RELATED_ARTISTS) {
      break;
    }
    if (!related.some((each) => each.artist.id === entry.artist.id)) {
      related.push(entry);
    }
  }
  const relatedTracks: Array<Array<{ track: DeezerTrack; via: string }>> = [];
  for (const { artist, via } of related) {
    // A member's side project lists the band's songs among its top tracks; only tracks
    // credited to an artist new to the user stay.
    relatedTracks.push(
      (await input.deezer.artistTop(artist.id, TRACKS_PER_RELATED))
        .filter((track) => !input.isKnown(track.artist?.name ?? artist.name))
        .map((track) => ({ track, via })),
    );
  }

  const lanes = {
    radio: await candidates(interleave(radioLists), 'deezer-radio', input),
    related: await candidates(interleave(relatedTracks), 'deezer-related', input),
    seeds: seeds.map((seed) => seed.name),
  };
  log.info('Deezer lanes', {
    seeds: lanes.seeds.length,
    radio: lanes.radio.length,
    newArtists: related.length,
    related: lanes.related.length,
  });
  return lanes;
}
