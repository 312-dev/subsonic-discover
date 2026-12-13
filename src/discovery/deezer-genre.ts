/**
 * The Deezer lane of a genre playlist (with SD_DEEZER_LANE on): Deezer artist radio of the
 * user's own top artists in that genre, and the top tracks of artists Deezer relates to them
 * that the user does not know. A widening lane, run only when the playlist's draft is short
 * (see `expandGenre` in genres.ts).
 *
 * Deezer has no MusicBrainz identifiers and dates a track by the album it read it from, which
 * is often a later compilation (Eminem's "Lose Yourself" is dated 2005 there). So each track's
 * ISRC is read from Deezer, matched to a MusicBrainz recording of the same artist (one search
 * per 40 ISRCs; see `enrichDeezerTracks`), and
 * the recording's ListenBrainz metadata gives its genre tags and first-release year, like any
 * other candidate (the bank, with a Last.fm key, takes them from the MusicBrainz search and
 * Last.fm instead: see `artistTags`). A track whose ISRC finds no recording is left out: its
 * genre and year cannot be told.
 *
 * Measured on 2026-12-12 with public stand-in seeds (three artists per genre, seven genres):
 * 89 percent of the tracks' ISRCs found a recording; of the artist radio tracks 46 to 95
 * percent fell in the seed's genre, of the related artists' tracks 48 to 96 percent, all with
 * a Deezer preview. A genre costs up to about 280 Deezer requests (a full record per track,
 * for its ISRC: some 35 seconds at 40 per 5 seconds), up to 6 MusicBrainz searches and 3
 * ListenBrainz metadata requests.
 */
import type { LbRecordingMetadata } from '../sources/listenbrainz-types.ts';
import type { DeezerClient, DeezerTrack } from '../preview/deezer.ts';
import { fromMetadata, type Candidate } from './candidates.ts';
import type { MbIsrcRecording } from '../sources/musicbrainz.ts';
import { lastfmTagScopes } from './lastfm-tags.ts';
import { matchKey, normalizeName } from './normalize.ts';
import type { LastfmTag } from '../sources/lastfm.ts';

export const GENRE_SEEDS = 5;
export const RADIO_TRACKS = 20;
export const RELATED_ARTISTS = 8;
export const TRACKS_PER_RELATED = 3;

export interface DeezerGenreInput extends DeezerEnrichment {
  deezer: Pick<
    DeezerClient,
    'searchArtist' | 'artistRadio' | 'relatedArtists' | 'artistTop' | 'track'
  >;
  /** The user's top artists in the genre, most played first. */
  seeds: string[];
  /** Whether the user knows an artist (has listens, owns it). */
  isKnown: (name: string) => boolean;
  source: string;
}

export async function deezerGenreLane(input: DeezerGenreInput): Promise<Candidate[]> {
  const picked = new Map<number, DeezerTrack>();
  const related = new Map<number, string>();
  for (const name of input.seeds.slice(0, GENRE_SEEDS)) {
    const seed = (await input.deezer.searchArtist(name)).find(
      (artist) => normalizeName(artist.name) === normalizeName(name),
    );
    if (!seed) {
      continue;
    }
    for (const track of (await input.deezer.artistRadio(seed.id)).slice(0, RADIO_TRACKS)) {
      picked.set(track.id, track);
    }
    for (const artist of await input.deezer.relatedArtists(seed.id)) {
      if (related.size < RELATED_ARTISTS * GENRE_SEEDS && !input.isKnown(artist.name)) {
        related.set(artist.id, artist.name);
      }
    }
  }
  for (const id of [...related.keys()].slice(0, RELATED_ARTISTS * GENRE_SEEDS)) {
    for (const track of await input.deezer.artistTop(id, TRACKS_PER_RELATED)) {
      picked.set(track.id, track);
    }
  }
  return enrichDeezerTracks([...picked.values()], input, input.source);
}

/** What `enrichDeezerTracks` asks of Deezer, MusicBrainz and ListenBrainz. */
export interface DeezerEnrichment {
  deezer: Pick<DeezerClient, 'track'>;
  recordingsByIsrc: (isrcs: string[]) => Promise<Map<string, MbIsrcRecording[]>>;
  recordingMetadata: (mbids: string[]) => Promise<LbRecordingMetadata>;
  /**
   * Whether a track is worth looking up at all, judged on what Deezer already gave (artist and
   * title): a track it rejects costs no request. Without it every track is looked up.
   */
  worth?: (track: DeezerTrack) => boolean;
  /**
   * An artist's Last.fm tags. With it, ListenBrainz is not asked: a candidate is built from
   * the MusicBrainz search that matched its ISRC (title, credit, first-release date, length
   * and the recording's own tags) and genre-tagged from those recording tags and these artist
   * tags (lastfm-tags.ts).
   */
  artistTags?: (artist: string) => Promise<LastfmTag[]>;
}

/**
 * Deezer tracks as candidates with MusicBrainz tags and first-release years: each track's
 * ISRC (from the track as listed, else its full Deezer record) is matched to the earliest MusicBrainz recording of it
 * credited to the same lead artist as on Deezer. An ISRC is not unique on MusicBrainz (an
 * audiobook chapter wrongly carries a Maroon 5 code), so a recording credited to someone else
 * is never taken; with no matching recording the track is left out.
 */
export async function enrichDeezerTracks(
  tracks: DeezerTrack[],
  input: DeezerEnrichment,
  source: string,
): Promise<Candidate[]> {
  const isrcs = new Map<number, string>();
  tracks = input.worth ? tracks.filter(input.worth) : tracks;
  for (const track of tracks) {
    // Playlist items and search results carry the ISRC; an artist's top tracks and radio do
    // not, and need the full record.
    const isrc = track.isrc ?? (await input.deezer.track(String(track.id)))?.isrc;
    if (isrc) {
      isrcs.set(track.id, isrc);
    }
  }
  const found = await input.recordingsByIsrc([...new Set(isrcs.values())]);
  const lead = (name: string) => matchKey(name, '').split('|')[0] ?? '';
  const chosen = new Map<number, string>();
  const records = new Map<number, MbIsrcRecording>();
  for (const track of tracks) {
    const isrc = isrcs.get(track.id);
    const recording = (isrc ? (found.get(isrc) ?? []) : []).find(
      (entry) => lead(entry.credit) === lead(track.artist?.name ?? ''),
    );
    if (recording) {
      chosen.set(track.id, recording.mbid);
      records.set(track.id, recording);
    }
  }
  if (input.artistTags) {
    return fromSearch(tracks, records, isrcs, input.artistTags, source);
  }
  const wanted = [...new Set(chosen.values())];
  const metadata = wanted.length > 0 ? await input.recordingMetadata(wanted) : {};
  const out: Candidate[] = [];
  for (const track of tracks) {
    const mbid = chosen.get(track.id);
    const candidate = mbid ? fromMetadata(mbid, metadata, source) : null;
    if (candidate) {
      out.push({
        ...candidate,
        isrcs: [...new Set([isrcs.get(track.id) as string, ...candidate.isrcs])],
        // The Deezer link lets the preview be found exactly when the Deezer fallback is on.
        urlRels: [
          { type: 'deezer', url: track.link ?? `https://www.deezer.com/track/${track.id}` },
          ...candidate.urlRels,
        ],
      });
    }
  }
  return out;
}

/** Candidates from the MusicBrainz ISRC search and Last.fm artist tags (see `artistTags`). */
async function fromSearch(
  tracks: DeezerTrack[],
  records: Map<number, MbIsrcRecording>,
  isrcs: Map<number, string>,
  artistTags: (artist: string) => Promise<LastfmTag[]>,
  source: string,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const track of tracks) {
    const recording = records.get(track.id);
    if (!recording) {
      continue;
    }
    const first = Number(recording.firstReleaseDate.slice(0, 4)) || null;
    const artist = recording.credit || (track.artist?.name ?? '');
    const tags = lastfmTagScopes(
      (recording.tags ?? []).map((tag) => ({ name: tag.name, count: tag.count })),
      await artistTags(track.artist?.name ?? artist),
    );
    out.push({
      artist,
      title: recording.title ?? track.title,
      album: track.album?.title ?? null,
      recordingMbid: recording.mbid,
      isrcs: [...new Set([isrcs.get(track.id) as string, ...(recording.isrcs ?? [])])],
      // The Deezer link lets the preview be found exactly when the Deezer fallback is on.
      urlRels: [{ type: 'deezer', url: track.link ?? `https://www.deezer.com/track/${track.id}` }],
      tags,
      year: first,
      firstReleaseYear: first,
      lengthMs: recording.lengthMs ?? null,
      source,
    });
  }
  return out;
}
