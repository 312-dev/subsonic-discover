/**
 * Discovery candidates: the shape every source is reduced to, the adapters that produce it,
 * and the merge that interleaves sources into one ranked list.
 */
import { primaryBucket, type TagScopes, type YearEvidence } from './genre.ts';
import type { Vocabulary } from './vocabulary.ts';
import { matchKey, normalizeName } from './normalize.ts';
import type {
  LbPlaylistTrack,
  LbPopularRecording,
  LbRecordingMetadata,
  LbRecordingStat,
  LbSimilarRecording,
  LbUrlRel,
} from '../sources/listenbrainz-types.ts';

/** A track suggestion before a preview has been found for it. */
export interface Candidate {
  artist: string;
  title: string;
  album: string | null;
  recordingMbid: string | null;
  isrcs: string[];
  /** Apple Music and Deezer links from MusicBrainz, which allow an exact preview lookup. */
  urlRels: LbUrlRel[];
  /** Curated genre tags, when metadata has been fetched. */
  tags?: TagScopes;
  /**
   * The artist's MBID, when the track was found through the artist (similar artists, library
   * corners). Without a recording MBID the artist's curated tags stand in for the record's.
   */
  artistMbid?: string | null;
  /** A store genre name (Apple's `primaryGenreName`), used when there are no tags. */
  genre?: string | null;
  /** The earliest year known for it; it may be a reissue's (see `firstReleaseYear`). */
  year: number | null;
  /**
   * The year the recording was first released, when ListenBrainz or MusicBrainz report it.
   * Unlike `year`, never a reissue's.
   */
  firstReleaseYear?: number | null;
  /** The recording's length in milliseconds, when MusicBrainz knows it. */
  lengthMs?: number | null;
  /** A new release's date (YYYY-MM-DD), for the New Releases playlist. */
  releaseDate?: string;
  /** From New Releases' fill: released earlier in the year, not in the playlist's window. */
  earlierRelease?: boolean;
  /**
   * The title names the one version wanted ("Dogs (early version rough mix)", a new release),
   * so a store track without that version's words is not a stand-in for it.
   */
  exactVersion?: boolean;
  /**
   * The original recording is wanted (a fixed playlist's song): of the store tracks that
   * match, the one the store dates earliest, from a wider search (see `pickOriginal`).
   */
  original?: boolean;
  /** The user's listen count for the artist, for the New Releases playlist. */
  artistListens?: number;
  /** The user's artist that led to it (the Deezer lanes' seed). */
  via?: string;
  /** Which source lane produced this, e.g. "recommendations" or "weekly-jams". */
  source: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isMbid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** The MBID is the last path segment of a `https://musicbrainz.org/recording/{mbid}` URL. */
export function recordingMbidFromIdentifier(
  identifier: string | string[] | undefined,
): string | null {
  const first = Array.isArray(identifier) ? identifier[0] : identifier;
  const segment = first?.split('/').pop();
  return segment && UUID.test(segment) ? segment : null;
}

/**
 * What is known of a candidate's year: its first release when reported, and the earliest of
 * every year seen (its own, and `more`: the cached preview's, the resolved track's).
 */
export function candidateYears(
  candidate: Pick<Candidate, 'year' | 'firstReleaseYear'>,
  more: Array<number | null | undefined> = [],
): YearEvidence {
  const confirmed = candidate.firstReleaseYear ?? null;
  const seen = [confirmed, candidate.year, ...more].filter(
    (year): year is number => typeof year === 'number' && year > 0,
  );
  const bound = seen.length > 0 ? Math.min(...seen) : null;
  return {
    confirmed,
    bound,
    source:
      confirmed !== null ? 'first release' : bound !== null ? 'earliest release seen' : 'unknown',
  };
}

/** The genre bucket of a candidate: its curated tags and year, else its store genre. */
export function candidateBucket(
  candidate: Pick<Candidate, 'tags' | 'genre' | 'year' | 'firstReleaseYear'>,
  vocabulary?: Vocabulary,
): string | null {
  return primaryBucket(candidate.tags, candidate.genre, candidateYears(candidate), vocabulary);
}

/** Where a candidate (by its `source`) came from, for the refresh stats. */
export function provenanceOf(source: string | null | undefined): string {
  if (source === 'new-releases') {
    return 'new releases';
  }
  if (source?.startsWith('genre-radio:')) {
    return 'tag radio';
  }
  if (
    source?.startsWith('genre-artists:') ||
    source?.startsWith('genre-recordings:') ||
    source?.startsWith('genre-deezer:')
  ) {
    return 'personal';
  }
  return 'pool';
}

export function candidateKey(candidate: Pick<Candidate, 'artist' | 'title'>): string {
  return matchKey(candidate.artist, candidate.title);
}

/**
 * A JSPF track from a generated playlist, or null when it names neither artist nor title.
 * About one in four thousand generated tracks is a bare identifier.
 */
export function fromPlaylistTrack(track: LbPlaylistTrack, source: string): Candidate | null {
  if (!track.creator || !track.title) {
    return null;
  }
  return {
    artist: track.creator,
    title: track.title,
    album: track.album ?? null,
    recordingMbid: recordingMbidFromIdentifier(track.identifier),
    isrcs: [],
    urlRels: [],
    year: null,
    source,
  };
}

/** Recommendations arrive as bare MBIDs; everything else comes from the metadata call. */
export function fromMetadata(
  mbid: string,
  metadata: LbRecordingMetadata,
  source: string,
): Candidate | null {
  const entry = metadata[mbid];
  if (!entry?.recording?.name || !entry.artist?.name) {
    return null;
  }
  // The release ListenBrainz names is often a later compilation or reissue; the recording's
  // first release date, when known, is the year the song came out.
  const first = Number(entry.recording.first_release_date?.slice(0, 4)) || null;
  const year = first ?? entry.release?.year ?? NaN;
  return {
    artist: entry.artist.name,
    title: entry.recording.name,
    album: entry.release?.name ?? null,
    recordingMbid: mbid,
    isrcs: entry.recording.isrcs ?? [],
    urlRels: entry.recording.url_rels ?? [],
    tags: entry.tag,
    year: Number.isFinite(year) && year ? year : null,
    firstReleaseYear: first,
    lengthMs: entry.recording.length ?? null,
    source,
  };
}

export function fromRecordingStat(stat: LbRecordingStat, source: string): Candidate {
  return {
    artist: stat.artist_name,
    title: stat.track_name,
    album: stat.release_name,
    recordingMbid: stat.recording_mbid,
    isrcs: [],
    urlRels: [],
    year: null,
    source,
  };
}

export function fromSimilarRecording(recording: LbSimilarRecording, source: string): Candidate {
  return {
    artist: recording.artist_credit_name,
    title: recording.recording_name,
    album: recording.release_name,
    recordingMbid: recording.recording_mbid,
    isrcs: [],
    urlRels: [],
    year: null,
    source,
  };
}

export function fromPopularRecording(recording: LbPopularRecording, source: string): Candidate {
  return {
    artist: recording.artist_name,
    title: recording.recording_name,
    album: recording.release_name ?? null,
    recordingMbid: recording.recording_mbid,
    isrcs: [],
    urlRels: [],
    // Popularity entries carry recording-level tags with genre ids already.
    tags: recording.tags ? { recording: recording.tags } : undefined,
    year: null,
    source,
  };
}

/**
 * `count` evenly spaced picks from `items`, always including the first.
 *
 * Statistics are ranked by play count and the head of that ranking is whatever the listener
 * has been on lately; spreading over the list reaches the rest of it.
 */
export function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) {
    return items;
  }
  const step = items.length / count;
  return Array.from({ length: count }, (_, index) => items[Math.floor(index * step)] as T);
}

/**
 * Similarity results split back into one list per seed, in seed order.
 *
 * Scores are raw co-occurrence counts that scale with how widely played the seed is, so a
 * pooled sort lets the most popular seed take every slot. Ranked per seed and interleaved,
 * every seed contributes.
 */
export function bySeed<T extends { reference_mbid: string | null }>(
  entries: T[],
  seedMbids: string[],
): T[][] {
  const groups = new Map<string, T[]>(seedMbids.map((mbid) => [mbid, []]));
  const unattributed: T[] = [];
  for (const entry of entries) {
    const group = entry.reference_mbid ? groups.get(entry.reference_mbid) : undefined;
    (group ?? unattributed).push(entry);
  }
  const lists = [...groups.values()].filter((group) => group.length > 0);
  return unattributed.length > 0 ? [...lists, unattributed] : lists;
}

/** Highest score first, one entry per id. */
export function rankSimilar<T extends { score: number }>(
  entries: T[],
  idOf: (entry: T) => string,
  limit = 200,
): T[] {
  const best = new Map<string, T>();
  for (const entry of entries) {
    const existing = best.get(idOf(entry));
    if (!existing || entry.score > existing.score) {
      best.set(idOf(entry), entry);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Several sources reduced to one list without repeats, interleaved round-robin.
 *
 * Interleaved rather than concatenated because sources differ in length by an order of
 * magnitude; a fifty-track playlist in front would bury twenty recommendations. Deduplicated
 * on normalized artist and title rather than recording MBID, because MusicBrainz gives a
 * single, an album cut and a remaster of one performance three different recording ids.
 * The first lane to offer a song keeps it.
 */
export function mergeSources(sources: Candidate[][]): Candidate[] {
  const seen = new Set<string>();
  const merged: Candidate[] = [];
  const longest = Math.max(0, ...sources.map((source) => source.length));
  for (let index = 0; index < longest; index += 1) {
    for (const source of sources) {
      const item = source[index];
      if (!item) {
        continue;
      }
      const key = candidateKey(item);
      if (!normalizeName(item.title) || seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Takes items in order, allowing at most `maxPerArtist` per lead artist, until `limit`.
 *
 * Returns the picked items; the caller keeps the rest for other playlists.
 */
export function pickDiverse<T>(
  items: Iterable<T>,
  artistOf: (item: T) => string,
  limit: number,
  maxPerArtist: number,
): T[] {
  const perArtist = new Map<string, number>();
  const picked: T[] = [];
  for (const item of items) {
    if (picked.length >= limit) {
      break;
    }
    const artist = matchKey(artistOf(item), '').split('|')[0] ?? '';
    const count = perArtist.get(artist) ?? 0;
    if (count >= maxPerArtist) {
      continue;
    }
    perArtist.set(artist, count + 1);
    picked.push(item);
  }
  return picked;
}
