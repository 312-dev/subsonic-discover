/**
 * Turns ranked candidates into this cycle's playlists.
 *
 * Previews are resolved lazily, in rank order, only until each playlist is full: Apple allows
 * about twenty calls a minute, so resolving every candidate up front would take an hour.
 *
 * Playlists, in display order:
 *   Discover Weekly     the head of the merged list, at most `maxPerArtist` per artist
 *   Discover: <Genre>   one per chosen genre bucket (auto: the user's top genres that fill)
 *   Weekly Exploration  optional pass-through of the user's ListenBrainz playlist
 *   Earlier picks       a tail of last cycle's tracks; see `ensureCountChanges`
 */
import type { Playlist, Track } from '../catalog/types.ts';
import { candidateKey, pickDiverse, type Candidate } from './candidates.ts';
import { findBucket, primaryBucket } from './genre.ts';
import type { Vocabulary } from './vocabulary.ts';

export const DISCOVER_WEEKLY = { id: 'pl-discover-weekly', name: 'Discover Weekly' };
export const EXPLORATION = { id: 'pl-weekly-exploration', name: 'Weekly Exploration' };
export const EARLIER_PICKS = { id: 'pl-earlier-picks', name: 'Earlier picks' };

export function genrePlaylistId(bucket: string): string {
  return `pl-discover-${bucket
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;
}

export function genrePlaylistName(bucket: string): string {
  return `Discover: ${bucket}`;
}

export interface BuildOptions {
  playlistSize: number;
  maxPerArtist: number;
  genreMode: 'auto' | 'list' | 'off';
  /** Explicit genre names (list mode). */
  genres: string[];
  genreCount: number;
  genreMinTracks: number;
  genrePlaylistSize: number;
  explorationPlaylist: boolean;
  earlierPicks: number;
}

export interface BuildInput {
  candidates: Candidate[];
  exploration: Candidate[];
  /** User's genre buckets, most listened first (auto mode). */
  rankedGenres: string[];
  /** Genre buckets of the previous cycle, kept first in auto mode so pinned rows survive. */
  previousGenres: string[];
  /** Last cycle's tracks, newest playlist order, for the Earlier picks tail. */
  previousTracks: Track[];
  /** Track ids that will stay in the catalog regardless (starred tracks). */
  pinnedIds: Set<string>;
  previousSongCount: number;
  resolve: (candidate: Candidate) => Promise<Track | null>;
  /**
   * False when a resolved track must not be offered: blocked, owned, heard, or (for new picks,
   * not for the Earlier picks tail) offered in a previous cycle.
   */
  accept: (track: Track, use: 'new' | 'earlier') => boolean;
  /** Extra candidates for a genre bucket. */
  expandGenre: (bucket: string) => Promise<Candidate[]>;
  /**
   * The release year of a candidate's preview when it is already cached, else null. It is
   * read without a network call. ListenBrainz often dates a single by a later reissue, and the
   * store's year is used when it is earlier (see `bucketFor`).
   */
  cachedYear?: (candidate: Candidate) => number | null;
  /** The genre definitions; the shipped ones when not given. */
  vocabulary?: Vocabulary;
  options: BuildOptions;
}

export interface BuildResult {
  playlists: Playlist[];
  tracks: Map<string, Track>;
  genres: string[];
  songCount: number;
  /** Track id to the key of the candidate it was resolved from, for the never-repeat table. */
  candidateKeys: Map<string, string>;
}

interface Picker {
  used: Set<string>;
  usedKeys: Set<string>;
  tracks: Map<string, Track>;
  /** Track id to the key of the candidate it was resolved from. */
  candidateKeys: Map<string, string>;
}

/**
 * A candidate's genre bucket, dated by the earliest year known for it: its own (from
 * ListenBrainz), the cached preview's, and the resolved track's when there is one. The era
 * rule in `primaryBucket` needs the year the song came out, not a reissue's.
 */
function bucketFor(candidate: Candidate, input: BuildInput, track?: Track): string | null {
  const years = [candidate.year, input.cachedYear?.(candidate), track?.year].filter(
    (year): year is number => typeof year === 'number' && year > 0,
  );
  const year = years.length > 0 ? Math.min(...years) : null;
  return primaryBucket(candidate.tags, candidate.genre ?? track?.genre, year, input.vocabulary);
}

/**
 * Resolves candidates in order until `limit` tracks are collected, keeping at most
 * `maxPerArtist` per artist. Candidates skipped for artist diversity are not resolved.
 */
async function fill(
  picker: Picker,
  candidates: Candidate[],
  limit: number,
  maxPerArtist: number,
  input: BuildInput,
  wantBucket?: string,
): Promise<Track[]> {
  const perArtist = new Map<string, number>();
  const picked: Track[] = [];
  for (const candidate of candidates) {
    if (picked.length >= limit) {
      break;
    }
    const key = candidateKey(candidate);
    if (picker.usedKeys.has(key)) {
      continue;
    }
    const artist = key.split('|')[0] ?? '';
    if ((perArtist.get(artist) ?? 0) >= maxPerArtist) {
      continue;
    }
    picker.usedKeys.add(key);
    const track = await input.resolve(candidate);
    if (
      !track ||
      picker.used.has(track.id) ||
      picker.usedKeys.has(`track:${track.matchKey}`) ||
      !input.accept(track, 'new')
    ) {
      continue;
    }
    picker.used.add(track.id);
    picker.usedKeys.add(`track:${track.matchKey}`);
    picker.candidateKeys.set(track.id, key);
    perArtist.set(artist, (perArtist.get(artist) ?? 0) + 1);
    picker.tracks.set(track.id, {
      ...track,
      bucket: wantBucket ?? bucketFor(candidate, input, track),
    });
    picked.push(track);
  }
  return picked;
}

/** The distinct songs a set of playlists and pinned ids puts in the catalog. */
export function catalogSize(playlists: Playlist[], pinnedIds: Set<string>): number {
  const ids = new Set(pinnedIds);
  for (const playlist of playlists) {
    for (const id of playlist.trackIds) {
      ids.add(id);
    }
  }
  return ids.size;
}

/**
 * Makes the catalog's song count differ from the previous cycle's.
 *
 * Symfonium only re-syncs a Subsonic provider when the server's total song count changes: it
 * probes `search3` at `songOffset = <local count> - 1` and looks for exactly one song. A refresh
 * that swaps thirty tracks for thirty others keeps the count, so the client would never see
 * the new playlists. When the count would be unchanged this removes one track that appears
 * only in Earlier picks; failing that it adds one spare earlier track; failing that it drops
 * the last unique track of Discover Weekly. Returns the final count.
 */
export function ensureCountChanges(
  playlists: Playlist[],
  pinnedIds: Set<string>,
  previousCount: number,
  spareEarlier: string[],
): number {
  let count = catalogSize(playlists, pinnedIds);
  if (count !== previousCount || previousCount === 0) {
    return count;
  }
  const occurrences = new Map<string, number>();
  for (const playlist of playlists) {
    for (const id of playlist.trackIds) {
      occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
    }
  }
  const removable = (id: string) => occurrences.get(id) === 1 && !pinnedIds.has(id);

  const earlier = playlists.find((playlist) => playlist.id === EARLIER_PICKS.id);
  if (earlier) {
    const index = earlier.trackIds.findLastIndex(removable);
    if (index !== -1) {
      earlier.trackIds.splice(index, 1);
      return catalogSize(playlists, pinnedIds);
    }
    const spare = spareEarlier.find((id) => !occurrences.has(id) && !pinnedIds.has(id));
    if (spare) {
      earlier.trackIds.push(spare);
      return catalogSize(playlists, pinnedIds);
    }
  }
  for (const playlist of playlists) {
    const index = playlist.trackIds.findLastIndex(removable);
    if (index !== -1) {
      playlist.trackIds.splice(index, 1);
      count = catalogSize(playlists, pinnedIds);
      break;
    }
  }
  return count;
}

export async function buildPlaylists(input: BuildInput): Promise<BuildResult> {
  const { options } = input;
  const picker: Picker = {
    used: new Set(),
    usedKeys: new Set(),
    tracks: new Map(),
    candidateKeys: new Map(),
  };
  const playlists: Playlist[] = [];

  // Discover Weekly.
  const weekly = await fill(
    picker,
    input.candidates,
    options.playlistSize,
    options.maxPerArtist,
    input,
  );
  playlists.push({
    ...DISCOVER_WEEKLY,
    comment: '30 second previews of tracks you do not own, picked from your ListenBrainz listening',
    trackIds: weekly.map((track) => track.id),
  });

  // Genre playlists.
  const chosen: string[] = [];
  if (options.genreMode !== 'off') {
    const explicit = options.genreMode === 'list';
    const order = explicit
      ? options.genres.map((genre) => findBucket(genre, input.vocabulary) ?? genre)
      : [...new Set([...input.previousGenres, ...input.rankedGenres])];
    const limit = explicit ? order.length : options.genreCount;
    for (const bucket of order) {
      if (chosen.length >= limit) {
        break;
      }
      const inBucket = input.candidates.filter(
        (candidate) =>
          !picker.usedKeys.has(candidateKey(candidate)) && bucketFor(candidate, input) === bucket,
      );
      let tracks = await fill(
        picker,
        inBucket,
        options.genrePlaylistSize,
        options.maxPerArtist,
        input,
        bucket,
      );
      if (tracks.length < options.genrePlaylistSize) {
        const extra = await input.expandGenre(bucket);
        tracks = tracks.concat(
          await fill(
            picker,
            extra,
            options.genrePlaylistSize - tracks.length,
            options.maxPerArtist,
            input,
            bucket,
          ),
        );
      }
      if (!explicit && tracks.length < options.genreMinTracks) {
        // Not enough for a playlist; release the tracks for later genres.
        for (const track of tracks) {
          picker.used.delete(track.id);
          picker.tracks.delete(track.id);
        }
        continue;
      }
      chosen.push(bucket);
      playlists.push({
        id: genrePlaylistId(bucket),
        name: genrePlaylistName(bucket),
        comment: `30 second previews: ${bucket} you do not own yet`,
        trackIds: tracks.map((track) => track.id),
      });
    }
  }

  // Pass-through of the user's ListenBrainz Weekly Exploration.
  if (options.explorationPlaylist) {
    const tracks = await fill(
      picker,
      input.exploration,
      input.exploration.length,
      Number.MAX_SAFE_INTEGER,
      input,
    );
    playlists.push({
      ...EXPLORATION,
      comment: 'Your ListenBrainz Weekly Exploration, without tracks you own or have heard',
      trackIds: tracks.map((track) => track.id),
    });
  }

  // Earlier picks: last cycle's tracks that are still worth offering.
  const earlierPool = input.previousTracks.filter(
    (track) => !picker.used.has(track.id) && input.accept(track, 'earlier'),
  );
  const earlier = pickDiverse(
    earlierPool,
    (track) => track.artist,
    options.earlierPicks,
    options.maxPerArtist,
  );
  for (const track of earlier) {
    picker.tracks.set(track.id, track);
  }
  playlists.push({
    ...EARLIER_PICKS,
    comment: 'Tracks from the previous refresh',
    trackIds: earlier.map((track) => track.id),
  });
  const spare = earlierPool.filter((track) => !earlier.includes(track));
  for (const track of spare.slice(0, 1)) {
    picker.tracks.set(track.id, track);
  }

  const songCount = ensureCountChanges(
    playlists,
    input.pinnedIds,
    input.previousSongCount,
    spare.slice(0, 1).map((track) => track.id),
  );

  return {
    // A playlist with no tracks is never published: clients would list it empty.
    playlists: playlists.filter((playlist) => playlist.trackIds.length > 0),
    tracks: picker.tracks,
    genres: chosen,
    songCount,
    candidateKeys: picker.candidateKeys,
  };
}
