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
import {
  candidateKey,
  candidateYears,
  pickDiverse,
  provenanceOf,
  type Candidate,
} from './candidates.ts';
import { primaryBucket, strongestTagIn, type YearEvidence } from './genre.ts';
import { AUTO_UNIT, unitOf, unitOfPlaylist } from './schedules.ts';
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

/**
 * A genre playlist to build, from the config's `playlists` (see docs/PLAYLISTS.md). A
 * `genre` entry is one playlist of one or more genre buckets; an `auto` entry stands for the
 * user's top `count` genres, each its own playlist, skipping genres a `genre` entry covers.
 */
export type GenrePlaylistSpec = (
  | {
      kind: 'genre';
      id: string;
      name: string;
      /** Bucket names; a record in any of them qualifies. */
      genres: string[];
      /** Inclusive release years; a record of unknown year is left out when set. */
      years: { from: number | null; to: number | null } | null;
      size: number;
      /** Fewer tracks than this and the playlist is not published this week. */
      minTracks: number;
      /** May repeat tracks that earlier genre playlists hold, without reserving its own. */
      shared: boolean;
      color: string | null;
      /** Seeds for each personal lane that widens it (your top recordings and artists in it). */
      seeds: number;
      /** Whether ListenBrainz tag radio may fill what the personal lanes leave. */
      tagRadio: boolean;
    }
  | { kind: 'auto'; count: number; size: number; minTracks: number }
  | {
      kind: 'newReleases';
      id: string;
      name: string;
      /** Releases of the last this many days. */
      days: number;
      size: number;
      perArtist: number;
      /** The user's listens for the artist needed (ListenBrainz lists 10 or more). */
      minListens: number;
      minTracks: number;
      color: string | null;
    }
) & {
  /**
   * When this playlist resets, if not on the global schedule (`SD_REFRESH_DAY`): a weekday or
   * "daily", and an hour (null: `SD_REFRESH_HOUR`).
   */
  refresh?: { day: number | 'daily'; hour: number | null } | null;
};

export interface BuildOptions {
  playlistSize: number;
  maxPerArtist: number;
  /** Genre playlists, built in this order; an earlier one keeps a track from later ones. */
  genrePlaylists: GenrePlaylistSpec[];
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
   * not for the Earlier picks tail) first offered before the offer window (an earlier week).
   */
  accept: (track: Track, use: 'new' | 'earlier') => boolean;
  /** New releases, in playlist order, for a `newReleases` playlist (see new-releases.ts). */
  newReleases?: Candidate[];
  /** Extra candidates for a genre bucket, personal lanes first, tag radio last if allowed. */
  expandGenre: (
    bucket: string,
    options?: { seeds: number; tagRadio: boolean },
  ) => Promise<Candidate[]>;
  /**
   * The release year of a candidate's preview when it is already cached, else null. It is
   * read without a network call. ListenBrainz often dates a single by a later reissue, and the
   * store's year is used when it is earlier (see `bucketFor`).
   */
  cachedYear?: (candidate: Candidate) => number | null;
  /** The genre definitions; the shipped ones when not given. */
  vocabulary?: Vocabulary;
  /**
   * Counts of candidates passed over while filling, by provenance and reason (for example
   * "personal: not accepted"), for the refresh log.
   */
  passedOver?: Map<string, number>;
  /**
   * The units to rebuild (see schedules.ts); all when not given. The others keep their
   * playlists from `carried` as they are, and their tracks are not offered again elsewhere.
   */
  rebuild?: Set<string>;
  /** The served playlists of the previous cycle and their tracks, for units not rebuilt. */
  carried?: { playlists: Playlist[]; tracks: Map<string, Track> };
  options: BuildOptions;
}

export interface BuildResult {
  playlists: Playlist[];
  tracks: Map<string, Track>;
  genres: string[];
  songCount: number;
  /**
   * The pool left after Discover Weekly, by bucket: how many candidates and their strongest
   * tag in it, the headroom behind each genre playlist (for the refresh log).
   */
  poolAfterWeekly: Record<string, { candidates: number; tags: Record<string, number> }>;
  /** Track id to the key of the candidate it was resolved from, for the never-repeat table. */
  candidateKeys: Map<string, string>;
  /** The ids of the playlists built this run; the rest were carried over unchanged. */
  rebuilt: Set<string>;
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
  return primaryBucket(
    candidate.tags,
    candidate.genre ?? track?.genre,
    yearsOf(candidate, input, track),
    input.vocabulary,
  );
}

function yearsOf(candidate: Candidate, input: BuildInput, track?: Track): YearEvidence {
  return candidateYears(candidate, [input.cachedYear?.(candidate), track?.year]);
}

/** The year a playlist's `years` range is checked against: the first release, else the earliest seen. */
function yearOf(candidate: Candidate, input: BuildInput, track?: Track): number | null {
  const years = yearsOf(candidate, input, track);
  return years.confirmed ?? years.bound;
}

type GenreEntry = Extract<GenrePlaylistSpec, { kind: 'genre' }>;

function inYears(year: number | null, years: GenreEntry['years']): boolean {
  if (!years) {
    return true;
  }
  return (
    year !== null &&
    (years.from === null || year >= years.from) &&
    (years.to === null || year <= years.to)
  );
}

/**
 * Fills one genre playlist, topping up from the genres' expansion when the candidates run
 * short. Returns null, releasing its tracks, when it ends below `minTracks`. A shared
 * playlist picks with a copy of the picker, so it may take tracks earlier playlists hold and
 * leaves its own picks free for later ones.
 */
async function makeGenrePlaylist(
  spec: GenreEntry,
  picker: Picker,
  input: BuildInput,
): Promise<Playlist | null> {
  const own: Picker = spec.shared
    ? {
        used: new Set(),
        usedKeys: new Set(),
        tracks: new Map(),
        candidateKeys: new Map(),
      }
    : picker;
  const wanted = (candidate: Candidate) => {
    const bucket = bucketFor(candidate, input);
    return (
      bucket !== null &&
      spec.genres.includes(bucket) &&
      inYears(yearOf(candidate, input), spec.years)
    );
  };
  const label = spec.genres.length === 1 ? spec.genres[0] : undefined;
  const { maxPerArtist } = input.options;
  let tracks = await fill(
    own,
    input.candidates.filter(
      (candidate) => !own.usedKeys.has(candidateKey(candidate)) && wanted(candidate),
    ),
    spec.size,
    maxPerArtist,
    input,
    label,
  );
  for (const genre of spec.genres) {
    if (tracks.length >= spec.size) {
      break;
    }
    const extra = (
      await input.expandGenre(genre, { seeds: spec.seeds, tagRadio: spec.tagRadio })
    ).filter((candidate) => inYears(yearOf(candidate, input), spec.years));
    tracks = tracks.concat(
      await fill(own, extra, spec.size - tracks.length, maxPerArtist, input, genre),
    );
  }
  if (tracks.length < spec.minTracks) {
    // Not enough for a playlist; release the tracks for later ones.
    for (const track of tracks) {
      own.used.delete(track.id);
      own.tracks.delete(track.id);
    }
    return null;
  }
  if (spec.shared) {
    for (const track of tracks) {
      picker.tracks.set(track.id, own.tracks.get(track.id) ?? track);
    }
  }
  return {
    id: spec.id,
    name: spec.name,
    comment: `30 second previews: ${label ?? spec.name} you do not own yet`,
    trackIds: tracks.map((track) => track.id),
  };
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
  const passOver = (candidate: Candidate, reason: string) => {
    const key = `${provenanceOf(candidate.source)}: ${reason}`;
    input.passedOver?.set(key, (input.passedOver.get(key) ?? 0) + 1);
  };
  for (const candidate of candidates) {
    if (picked.length >= limit) {
      break;
    }
    const key = candidateKey(candidate);
    if (picker.usedKeys.has(key)) {
      passOver(candidate, 'already tried');
      continue;
    }
    const artist = key.split('|')[0] ?? '';
    if ((perArtist.get(artist) ?? 0) >= maxPerArtist) {
      passOver(candidate, 'artist cap');
      continue;
    }
    picker.usedKeys.add(key);
    const track = await input.resolve(candidate);
    if (!track) {
      passOver(candidate, 'no preview');
      continue;
    }
    if (picker.used.has(track.id) || picker.usedKeys.has(`track:${track.matchKey}`)) {
      passOver(candidate, 'same track already picked');
      continue;
    }
    if (!input.accept(track, 'new')) {
      passOver(candidate, 'not accepted');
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
 * the last unique track of the first playlist that has more than one. Only playlists this run
 * rebuilt (`mutable`) are changed; carried ones stay as they were served. Returns the final
 * count, which can stay equal when no rebuilt playlist has a track to spare.
 */
export function ensureCountChanges(
  playlists: Playlist[],
  pinnedIds: Set<string>,
  previousCount: number,
  spareEarlier: string[],
  /** The playlists that may change: those rebuilt this run (all when not given). */
  mutable: (id: string) => boolean = () => true,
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

  const earlier = playlists.find(
    (playlist) => playlist.id === EARLIER_PICKS.id && mutable(playlist.id),
  );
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
  // A playlist is not emptied for this: that would unpublish it. A run that rebuilt only
  // one-track playlists leaves the count as it is.
  for (const playlist of playlists.filter(
    (entry) => mutable(entry.id) && entry.trackIds.length > 1,
  )) {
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
  const settings = {
    refreshDay: 1 as number | 'daily',
    refreshHour: 0,
    genrePlaylists: options.genrePlaylists,
    explorationPlaylist: options.explorationPlaylist,
  };
  const rebuilds = (unit: string) => !input.rebuild || input.rebuild.has(unit);
  const rebuilt = new Set<string>();
  // Playlists not rebuilt stay as they are, and their tracks are taken: no other playlist
  // repeats a track that is still served.
  const carriedOf = (unit: string) =>
    (input.carried?.playlists ?? []).filter(
      (playlist) => unitOfPlaylist(playlist.id, settings) === unit,
    );
  for (const playlist of input.carried?.playlists ?? []) {
    const unit = unitOfPlaylist(playlist.id, settings);
    if (unit === null || rebuilds(unit)) {
      continue;
    }
    for (const id of playlist.trackIds) {
      const track = input.carried?.tracks.get(id);
      picker.used.add(id);
      if (track) {
        picker.usedKeys.add(`track:${track.matchKey}`);
        picker.tracks.set(id, track);
      }
    }
  }
  const keep = (unit: string): boolean => {
    if (rebuilds(unit)) {
      return false;
    }
    playlists.push(...carriedOf(unit).map((playlist) => ({ ...playlist })));
    return true;
  };

  // Discover Weekly.
  if (!keep(DISCOVER_WEEKLY.id)) {
    const weekly = await fill(
      picker,
      input.candidates,
      options.playlistSize,
      options.maxPerArtist,
      input,
    );
    playlists.push({
      ...DISCOVER_WEEKLY,
      comment:
        '30 second previews of tracks you do not own, picked from your ListenBrainz listening',
      trackIds: weekly.map((track) => track.id),
    });
    rebuilt.add(DISCOVER_WEEKLY.id);
  }
  const poolAfterWeekly: BuildResult['poolAfterWeekly'] = {};
  for (const candidate of input.candidates) {
    const bucket = picker.usedKeys.has(candidateKey(candidate))
      ? null
      : bucketFor(candidate, input);
    if (bucket) {
      const entry = (poolAfterWeekly[bucket] ??= { candidates: 0, tags: {} });
      entry.candidates += 1;
      const tag = strongestTagIn(candidate.tags, bucket, input.vocabulary) ?? '(store genre)';
      entry.tags[tag] = (entry.tags[tag] ?? 0) + 1;
    }
  }
  // Genre playlists, in definition order. An "auto" entry becomes one playlist per top genre
  // that no fixed entry covers, previous weeks' genres first so pinned rows survive.
  const fixed = new Set(
    options.genrePlaylists.flatMap((spec) => (spec.kind === 'genre' ? spec.genres : [])),
  );
  /** The buckets of the genre playlists built, in order. */
  const chosen: string[] = [];
  for (const spec of options.genrePlaylists) {
    if (keep(unitOf(spec))) {
      if (spec.kind === 'genre') {
        chosen.push(...spec.genres.filter((genre) => !chosen.includes(genre)));
      }
      if (spec.kind === 'auto') {
        chosen.push(
          ...carriedOf(AUTO_UNIT).map((playlist) => playlist.name.replace(/^Discover: /, '')),
        );
      }
      continue;
    }
    if (spec.kind === 'newReleases') {
      const tracks = await fill(picker, input.newReleases ?? [], spec.size, spec.perArtist, input);
      if (tracks.length >= spec.minTracks) {
        playlists.push({
          id: spec.id,
          name: spec.name,
          comment: `30 second previews: new releases of the last ${spec.days} days from artists you listen to`,
          trackIds: tracks.map((track) => track.id),
        });
        rebuilt.add(spec.id);
      } else {
        for (const track of tracks) {
          picker.used.delete(track.id);
          picker.tracks.delete(track.id);
        }
      }
      continue;
    }
    if (spec.kind === 'genre') {
      const playlist = await makeGenrePlaylist(spec, picker, input);
      if (playlist) {
        playlists.push(playlist);
        rebuilt.add(playlist.id);
        chosen.push(...spec.genres.filter((genre) => !chosen.includes(genre)));
      }
      continue;
    }
    let made = 0;
    for (const bucket of new Set([...input.previousGenres, ...input.rankedGenres])) {
      if (made >= spec.count) {
        break;
      }
      if (fixed.has(bucket) || chosen.includes(bucket)) {
        continue;
      }
      const playlist = await makeGenrePlaylist(
        {
          kind: 'genre',
          id: genrePlaylistId(bucket),
          name: genrePlaylistName(bucket),
          genres: [bucket],
          years: null,
          size: spec.size,
          minTracks: spec.minTracks,
          shared: false,
          color: null,
          seeds: 5,
          tagRadio: true,
        },
        picker,
        input,
      );
      if (playlist) {
        playlists.push(playlist);
        rebuilt.add(playlist.id);
        chosen.push(bucket);
        made += 1;
      }
    }
  }

  // Pass-through of the user's ListenBrainz Weekly Exploration.
  if (options.explorationPlaylist && !keep(EXPLORATION.id)) {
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
    rebuilt.add(EXPLORATION.id);
  }

  // Earlier picks: last cycle's tracks that are still worth offering.
  let spare: Track[] = [];
  if (!keep(EARLIER_PICKS.id)) {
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
    spare = earlierPool.filter((track) => !earlier.includes(track));
    for (const track of spare.slice(0, 1)) {
      picker.tracks.set(track.id, track);
    }
    rebuilt.add(EARLIER_PICKS.id);
  }

  const songCount = ensureCountChanges(
    playlists,
    input.pinnedIds,
    input.previousSongCount,
    spare.slice(0, 1).map((track) => track.id),
    (id) => rebuilt.has(id),
  );

  return {
    // A playlist with no tracks is never published: clients would list it empty.
    playlists: playlists.filter((playlist) => playlist.trackIds.length > 0),
    tracks: picker.tracks,
    genres: chosen,
    songCount,
    candidateKeys: picker.candidateKeys,
    poolAfterWeekly,
    rebuilt,
  };
}
