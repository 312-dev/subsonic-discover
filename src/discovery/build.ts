/**
 * Turns ranked candidates into this cycle's playlists.
 *
 * Previews are resolved lazily, in rank order, only until each playlist is full: Apple allows
 * about twenty calls a minute, so resolving every candidate up front would take an hour.
 *
 * Playlists, in display order:
 *   Discover Weekly     the head of the merged list, at most `maxPerArtist` per artist
 *   Discover: <Genre>   one per chosen genre bucket (auto: the user's top genres that fill);
 *                       a seeded one (such as Roots) only from the banked songs its
 *                       seeds' lanes found, shuffled by the week, one song per artist
 *   <fixed list>        the exact tracks a `fixed` definition lists, in its order, every week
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
import { defaultVocabulary, type Vocabulary } from './vocabulary.ts';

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
      /**
       * The mix of eras, by first-release year (see `selectByEras`); none: any year in `years`.
       */
      eras?: Era[];
      /** What the list should feel like, in plain words, for the AI review. */
      brief?: string;
      /**
       * A seeded playlist (see `SeededSettings`): steered by a fixed list of seed artists
       * instead of the listener's taste. Not given: a taste-driven genre playlist.
       */
      seeded?: SeededSettings;
    }
  | { kind: 'auto'; count: number; size: number; minTracks: number }
  | {
      kind: 'newReleases';
      id: string;
      name: string;
      /** Releases of the last this many days (ListenBrainz serves at most 90). */
      days: number;
      size: number;
      perArtist: number;
      /** The user's all-time listens for the artist needed (ListenBrainz lists 10 or more). */
      minListens: number;
      /** The user's listens for the artist needed in the last `recentDays` days. */
      recentListens: number;
      recentDays: number;
      /** When the week is thin, fill with releases from earlier in the year. */
      fillFromYear: boolean;
      minTracks: number;
      color: string | null;
    }
  | {
      /**
       * A list of exact tracks, in order, the same every refresh: no taste, no rotation.
       * Only tracks the library holds are left out (see `BuildInput.fixed`).
       */
      kind: 'fixed';
      id: string;
      name: string;
      tracks: FixedTrack[];
      color: string | null;
    }
) & {
  /**
   * When this playlist resets, if not on the global schedule (`SD_REFRESH_DAY`): a weekday or
   * "daily", and an hour (null: `SD_REFRESH_HOUR`).
   */
  refresh?: { day: number | 'daily'; hour: number | null } | null;
  /** False: keep the built order when SD_AI_ENERGY_ORDER orders playlists by energy. */
  energyOrder?: boolean;
};

/** One track of a fixed playlist; `year` is the song's first release, when given. */
export interface FixedTrack {
  artist: string;
  title: string;
  year: number | null;
}

/**
 * A seeded playlist's settings ("seeded" in the config): its bank lanes start from `artists`
 * (and, with `library`, the library's artists in its genres whose careers pass the rule
 * below) instead of the listener's taste; it is filled only from what those lanes banked for
 * it, shuffled by the week instead of ranked by taste; an artist whose career started after
 * `startedBy` is not banked for it (the named `artists` exempt); and no style area takes more
 * than `styleCap` of a build.
 */
export interface SeededSettings {
  artists: string[];
  library: boolean;
  startedBy: number | null;
  styleCap: number | null;
}

/**
 * A share of a genre playlist for an era of first-release years, inclusive, either end open.
 * `share` of the playlist's places is filled from the era first; `max`, when set, is the most
 * of its places the era may take. Both are fractions of the size (0.75 of 20 is 15).
 */
export interface Era {
  from: number | null;
  to: number | null;
  share: number;
  max: number | null;
}

/** Whether a year is in an era; an unknown year is in none. */
export function inEra(year: number | null, era: Pick<Era, 'from' | 'to'>): boolean {
  return (
    year !== null && (era.from === null || year >= era.from) && (era.to === null || year <= era.to)
  );
}

/** Places an era must fill and may take, in a list of `size` places. */
export function eraPlaces(era: Era, size: number): { target: number; cap: number } {
  return {
    target: Math.round(era.share * size),
    cap:
      era.max === null ? size : Math.max(Math.round(era.share * size), Math.floor(era.max * size)),
  };
}

/**
 * Picks `size` items from `items` (best first) honouring the eras and the artist cap: first
 * each era's target from the best of that era, then the rest from the best of what is left,
 * leaving out an era that has reached its `max`. An item of no era (unknown year, or a year no
 * era covers) fills only the rest. Returns the picks in the order of `items`.
 */
export function selectByEras<T>(
  items: T[],
  size: number,
  eras: Era[],
  yearOf: (item: T) => number | null,
  artistOf: (item: T) => string,
  maxPerArtist: number,
  groups?: { groupOf: (item: T) => string; max: number },
): T[] {
  const eraOf = (item: T) => eras.findIndex((era) => inEra(yearOf(item), era));
  const places = eras.map((era) => eraPlaces(era, size));
  const counts = eras.map(() => 0);
  const perArtist = new Map<string, number>();
  const perGroup = new Map<string, number>();
  const picked = new Set<T>();
  const take = (item: T, era: number) => {
    picked.add(item);
    perArtist.set(artistOf(item), (perArtist.get(artistOf(item)) ?? 0) + 1);
    if (groups) {
      const group = groups.groupOf(item);
      perGroup.set(group, (perGroup.get(group) ?? 0) + 1);
    }
    if (era >= 0) {
      counts[era] = (counts[era] ?? 0) + 1;
    }
  };
  const free = (item: T) =>
    !picked.has(item) &&
    (perArtist.get(artistOf(item)) ?? 0) < maxPerArtist &&
    (!groups || (perGroup.get(groups.groupOf(item)) ?? 0) < groups.max);
  for (const [index, place] of places.entries()) {
    for (const item of items) {
      if ((counts[index] ?? 0) >= place.target || picked.size >= size) {
        break;
      }
      if (free(item) && eraOf(item) === index) {
        take(item, index);
      }
    }
  }
  for (const item of items) {
    if (picked.size >= size) {
      break;
    }
    const era = eraOf(item);
    if (free(item) && (era < 0 || (counts[era] ?? 0) < (places[era]?.cap ?? size))) {
      take(item, era);
    }
  }
  return items.filter((item) => picked.has(item));
}

export interface BuildOptions {
  playlistSize: number;
  maxPerArtist: number;
  /** Genre playlists, built in this order; an earlier one keeps a track from later ones. */
  genrePlaylists: GenrePlaylistSpec[];
  explorationPlaylist: boolean;
  earlierPicks: number;
}

/**
 * With a review, each genre playlist is drafted this many times its size (SD_AI_REVIEW_DEPTH),
 * and the review's fit scores pick the playlist from the draft (see `applyReview`).
 */
export const REVIEW_DEPTH = 3;

/**
 * Genre playlists leave out recordings shorter than this (skits, interludes, intros) when
 * MusicBrainz knows the length.
 */
export const MIN_LENGTH_MS = 75_000;

/** A genre playlist track the rules drafted, as sent for review. */
export interface ReviewDraft {
  trackId: string;
  playlist: {
    id: string;
    name: string;
    genres: string[];
    years?: { from: number | null; to: number | null } | null;
    eras?: Era[];
    brief?: string;
  };
  /** The bucket the rules drafted it under. */
  bucket: string;
  track: Track;
  /** The candidate it came from: its tags and year evidence; null when not known. */
  candidate: Candidate | null;
  years: YearEvidence;
}

/** A review's verdict on one track: the bucket it belongs in, or null to leave it out. */
export interface ReviewVerdict {
  bucket: string | null;
  action: 'keep' | 'move' | 'drop';
  reason: string;
  confidence: 'high' | 'medium' | 'low';
  /**
   * How well it serves the playlist it would be in, its brief and character, from 1 to 10;
   * null when the verdict has none (a drop, or one cached before fit scores).
   */
  fit: number | null;
  /** True when the verdict came from an earlier refresh's review. */
  cached: boolean;
}

/** What the review changed, for the refresh stats. */
export interface ReviewSummary {
  reviewed: number;
  kept: number;
  moved: number;
  dropped: number;
  /** Tracks the review moved that could not be placed (no playlist, artist cap or years). */
  unplaced: number;
  verdicts: Array<{
    artist: string;
    title: string;
    recordingMbid: string | null;
    from: string;
    to: string | null;
    action: ReviewVerdict['action'];
    reason: string;
    confidence: ReviewVerdict['confidence'];
    fit: ReviewVerdict['fit'];
    cached: boolean;
  }>;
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
  /**
   * A `fixed` playlist's tracks, in its order: resolved to previews, less those the library
   * holds and those blocked, but never less heard or offered ones (see fixed.ts). Not given:
   * fixed playlists are not built.
   */
  fixed?: (spec: Extract<GenrePlaylistSpec, { kind: 'fixed' }>) => Promise<Track[]>;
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
  /**
   * A final check of the genre playlists (see ai-review.ts): verdicts by track id. A track it
   * has no verdict for keeps the rules' placement. Not given, the rules decide alone.
   */
  review?: (drafts: ReviewDraft[]) => Promise<Map<string, ReviewVerdict>>;
  /**
   * Hears, per genre playlist by name, the stock of distinct artists it was filled from (for
   * the refresh stats and the under-target warning).
   */
  depth?: Map<string, PlaylistStock>;
  /**
   * Banked candidates for the genre playlists (see src/bank/store.ts), already checked against
   * heard, owned, offered and blocked; drawn after the week's candidates.
   */
  bank?: Candidate[];
  /** A candidate's cached fit for a playlist (1 to 10), or null when it has none. */
  fitOf?: (candidate: Candidate, playlistId: string) => number | null;
  /**
   * The playlist id a banked candidate was aimed at (see src/bank/store.ts), or null. A seeded
   * playlist takes only the banked candidates aimed at it, and no other playlist takes those.
   */
  aimOf?: (candidate: Candidate) => string | null;
  /** The week number, which seeds a seeded playlist's shuffle; 0 when not given. */
  week?: number;
  /** Hears every candidate a genre playlist considered, for the bank. */
  considered?: Candidate[];
  /** Times its size each genre playlist is drafted for the review; `REVIEW_DEPTH` when not given. */
  reviewDepth?: number;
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
  /** What the review changed; null when there was no review. */
  review: ReviewSummary | null;
  /**
   * Genre playlists served below an era's share, by name: the era, its places and the tracks
   * it got (its bucket ran out of candidates with a preview).
   */
  eraShort: Record<string, Array<{ era: string; places: number; got: number }>>;
  /**
   * Seeded playlists served below their size, by name: how many songs they got, how many
   * distinct artists the style cap held back, and the style areas it found full.
   */
  seededShort: Record<string, { size: number; got: number; styleHeld: number; full: string[] }>;
}

interface Picker {
  used: Set<string>;
  usedKeys: Set<string>;
  tracks: Map<string, Track>;
  /** Track id to the key of the candidate it was resolved from. */
  candidateKeys: Map<string, string>;
  /** Track id to the candidate it was resolved from, for the AI review's evidence. */
  candidates: Map<string, Candidate>;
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
 * short. With `eras`, each era's share is filled first from the best candidates of that era,
 * then the rest from the best of all, an era at its `max` left out (see `selectByEras`); an
 * era still short after the week's candidates is topped up from the expansion as well.
 * Returns null, releasing its tracks, when it ends below `minTracks`. A shared playlist picks
 * with a copy of the picker, so it may take tracks earlier playlists hold and leaves its own
 * picks free for later ones.
 */
async function makeGenrePlaylist(
  spec: GenreEntry,
  picker: Picker,
  input: BuildInput,
  seenBy?: Map<string, Candidate[]>,
): Promise<Playlist | null> {
  const own: Picker = spec.shared
    ? {
        used: new Set(),
        usedKeys: new Set(),
        tracks: new Map(),
        candidateKeys: new Map(),
        candidates: new Map(),
      }
    : picker;
  const wanted = (candidate: Candidate) => {
    const bucket = bucketFor(candidate, input);
    return (
      bucket !== null &&
      spec.genres.includes(bucket) &&
      inYears(yearOf(candidate, input), spec.years) &&
      !((candidate.lengthMs ?? MIN_LENGTH_MS) < MIN_LENGTH_MS)
    );
  };
  const label = spec.genres.length === 1 ? spec.genres[0] : undefined;
  const seeded = spec.seeded;
  const maxPerArtist = seeded ? 1 : input.options.maxPerArtist;
  // A review picks the playlist from a larger draft (see `applyReview`).
  const draftSize = input.review
    ? Math.ceil(spec.size * (input.reviewDepth ?? REVIEW_DEPTH))
    : spec.size;
  const eras = spec.eras ?? [];
  const places = eras.map((era) => eraPlaces(era, draftSize));
  const counts = eras.map(() => 0);
  const eraOf = (candidate: Candidate) =>
    eras.findIndex((era) => inEra(yearOf(candidate, input), era));
  // A seeded playlist's style cap holds in the draft too, so the review has a mix to pick from.
  const areaCap = styleCapOf(spec, draftSize);
  const areas = new Map<string, number>();
  const areaOf = (candidate: Candidate) =>
    styleArea(bucketFor(candidate, input), yearOf(candidate, input));
  const areaRoom = (candidate: Candidate) => (areas.get(areaOf(candidate)) ?? 0) < areaCap;
  const counted = (candidate: Candidate) => {
    const era = eraOf(candidate);
    if (era >= 0) {
      counts[era] = (counts[era] ?? 0) + 1;
    }
    if (seeded) {
      areas.set(areaOf(candidate), (areas.get(areaOf(candidate)) ?? 0) + 1);
    }
  };
  const perArtist = new Map<string, number>();
  const rank = new Map<Candidate, number>();
  const seen: Candidate[] = [];
  let tracks: Track[] = [];
  const topUp = async (pool: Candidate[], bucket: string | undefined, limit: number) => {
    if (tracks.length < limit) {
      tracks = tracks.concat(
        await fill(own, pool, limit - tracks.length, maxPerArtist, input, bucket, {
          perArtist,
          admit: (candidate) => {
            const era = eraOf(candidate);
            return (
              areaRoom(candidate) &&
              (era < 0 || (counts[era] ?? 0) < (places[era]?.cap ?? draftSize))
            );
          },
          picked: counted,
        }),
      );
    }
  };
  /** Places held back for eras short of their share, which the expansion may still fill. */
  const owed = () =>
    places.reduce((sum, place, index) => sum + Math.max(0, place.target - (counts[index] ?? 0)), 0);
  const draft = async (pool: Candidate[], bucket: string | undefined) => {
    for (const candidate of pool) {
      if (!rank.has(candidate)) {
        rank.set(candidate, rank.size);
        seen.push(candidate);
      }
    }
    for (const [index, place] of places.entries()) {
      const room = Math.min(place.target - (counts[index] ?? 0), draftSize - tracks.length);
      if (room > 0) {
        tracks = tracks.concat(
          await fill(own, pool, room, maxPerArtist, input, bucket, {
            perArtist,
            admit: (candidate) => eraOf(candidate) === index && areaRoom(candidate),
            picked: counted,
          }),
        );
      }
    }
    await topUp(pool, bucket, draftSize - owed());
  };
  const short = () => tracks.length < draftSize || owed() > 0;
  // The week's candidates, then the bank's; with fit scores, best fit first (an unscored
  // candidate ranks as the middle of the scale), the gathered order between equals. A seeded
  // playlist takes only the banked candidates aimed at it, shuffled by the week: the week's
  // candidates come from the listener's taste, and so does a ranking by it.
  const pooled = seeded
    ? []
    : input.candidates.filter(
        (candidate) => !own.usedKeys.has(candidateKey(candidate)) && wanted(candidate),
      );
  const inPool = new Set(pooled.map(candidateKey));
  const seededIds = seededIdsOf(input.options.genrePlaylists);
  const owned = (candidate: Candidate) => {
    const aim = input.aimOf?.(candidate) ?? null;
    return seeded ? aim === spec.id : aim === null || !seededIds.has(aim);
  };
  const banked = (input.bank ?? []).filter(
    (candidate) =>
      !inPool.has(candidateKey(candidate)) &&
      !own.usedKeys.has(candidateKey(candidate)) &&
      owned(candidate) &&
      wanted(candidate),
  );
  const fitOf = input.fitOf;
  let ordered = [...pooled, ...banked];
  if (seeded) {
    ordered = shuffled(ordered, `${input.week ?? 0}:${spec.id}`);
  } else if (fitOf) {
    const fits = new Map(ordered.map((candidate) => [candidate, fitOf(candidate, spec.id)]));
    ordered.sort((a, b) => (fits.get(b) ?? UNSCORED_FIT) - (fits.get(a) ?? UNSCORED_FIT));
  }
  await draft(ordered, label);
  // The expansion asks the listener's taste lanes, which a seeded playlist never does.
  for (const genre of seeded ? [] : spec.genres) {
    if (!short()) {
      break;
    }
    const extra = (
      await input.expandGenre(genre, { seeds: spec.seeds, tagRadio: spec.tagRadio })
    ).filter(
      (candidate) =>
        !own.usedKeys.has(candidateKey(candidate)) &&
        inYears(yearOf(candidate, input), spec.years) &&
        !((candidate.lengthMs ?? MIN_LENGTH_MS) < MIN_LENGTH_MS),
    );
    await draft(extra, genre);
  }
  // An era nothing could fill gives its places to the rest, so the list is not short for it.
  await topUp(seen, label, draftSize);
  input.depth?.set(spec.name, stockOf(spec, seen, input));
  input.considered?.push(...seen);
  seenBy?.set(spec.id, seen);
  // Best first, as the candidates were ranked, whichever era filled them.
  const rankOf = (track: Track) => {
    const candidate = own.candidates.get(track.id);
    return candidate ? (rank.get(candidate) ?? rank.size) : rank.size;
  };
  tracks.sort((a, b) => rankOf(a) - rankOf(b));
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
      const candidate = own.candidates.get(track.id);
      if (candidate) {
        picker.candidates.set(track.id, candidate);
      }
    }
  }
  return {
    id: spec.id,
    name: spec.name,
    comment: `30 second previews: ${label ?? spec.name} you do not own yet`,
    trackIds: tracks.map((track) => track.id),
  };
}

/** A bucket's stock: a genre playlist's era (or "rest", the places no era owns). */
export interface BucketStock {
  era: string;
  places: number;
  /** Distinct artists wanted: `DEPTH_TARGET` per place. */
  target: number;
  /** Distinct artists to choose from: the week's pool, the lanes and the bank. */
  artists: number;
  /** Of those, the artists with a banked candidate. */
  banked: number;
  /**
   * Weeks the stock lasts at one draw a week of `places` artists (artists / places; a bucket
   * with no places has none to cover).
   */
  weeks: number | null;
}

/** Distinct artists a genre playlist had to choose from, per era, against its target. */
export interface PlaylistStock {
  /** Distinct artists wanted: `DEPTH_TARGET` times the places. */
  target: number;
  artists: number;
  banked: number;
  candidates: number;
  /** Per bucket: its era, or one row for the whole list when it has no eras. */
  eras: BucketStock[];
  /** True when the playlist or one of its eras had fewer artists than its target. */
  short: boolean;
}

/** Distinct artists per place a genre playlist should have to choose from. */
export const DEPTH_TARGET = 3;

export function eraLabel(era: Pick<Era, 'from' | 'to'>): string {
  return era.from !== null && era.to !== null
    ? `${era.from}-${era.to}`
    : era.from !== null
      ? `${era.from}+`
      : `-${era.to}`;
}

/** Whether a candidate came from the bank (its source is `bank:<key>`). */
export function isBanked(candidate: Pick<Candidate, 'source'>): boolean {
  return candidate.source.startsWith('bank:');
}

/** First-release years, inclusive, either end open. */
export interface YearRange {
  from: number | null;
  to: number | null;
}

/**
 * The years a genre playlist's "rest" can draw from: its `years` less its named eras, less
 * the years another genre playlist's definition claims from its genre outright (a claim with
 * no `whenTagged`, such as Classic Rock taking Hard Rock before 1990): a record of those
 * years lands in the other playlist, never in this one. Empty when nothing is left, as for a
 * playlist whose eras cover every year.
 */
export function restYears(
  spec: Pick<GenreEntry, 'id' | 'genres' | 'years' | 'eras'>,
  genrePlaylists: GenrePlaylistSpec[],
  vocabulary: Vocabulary = defaultVocabulary(),
): YearRange[] {
  const lo = (value: number | null) => value ?? Number.NEGATIVE_INFINITY;
  const hi = (value: number | null) => value ?? Number.POSITIVE_INFINITY;
  let ranges: Array<[number, number]> = [
    [lo(spec.years?.from ?? null), hi(spec.years?.to ?? null)],
  ];
  const cut = (from: number, to: number) => {
    ranges = ranges.flatMap(([a, b]): Array<[number, number]> => {
      if (to < a || from > b) {
        return [[a, b]];
      }
      return [
        ...(from > a ? [[a, from - 1] as [number, number]] : []),
        ...(to < b ? [[to + 1, b] as [number, number]] : []),
      ];
    });
  };
  for (const era of spec.eras ?? []) {
    cut(lo(era.from), hi(era.to));
  }
  // A claim moves every record of one genre, so it empties the rest only for a single-genre
  // playlist; a playlist of several genres keeps the years another of its genres may fill.
  if (spec.genres.length === 1) {
    const others = genrePlaylists.flatMap((other) =>
      other.kind === 'genre' && other.id !== spec.id ? other.genres : [],
    );
    for (const name of others) {
      for (const claim of vocabulary.byName(name)?.claims ?? []) {
        if (claim.whenTagged || claim.from.toLowerCase() !== spec.genres[0]?.toLowerCase()) {
          continue;
        }
        cut(
          lo(claim.yearFrom ?? null),
          claim.yearBefore !== undefined ? claim.yearBefore - 1 : hi(null),
        );
      }
    }
  }
  return ranges.map(([from, to]) => ({
    from: Number.isFinite(from) ? from : null,
    to: Number.isFinite(to) ? to : null,
  }));
}

/**
 * The buckets of a genre playlist and their stock among `candidates` (already the ones it
 * wants): per era its places and distinct lead artists, plus "rest" for places no era owns;
 * a playlist without eras is one bucket, "all". An artist counts once per bucket. With
 * `rest` (see `restYears`) empty, the rest's places are filled from the eras' surplus at the
 * build and it wants no stock of its own: its target is 0.
 */
export function bucketStock(
  spec: Pick<GenreEntry, 'size' | 'eras'>,
  candidates: Candidate[],
  yearOf: (candidate: Candidate) => number | null,
  rest?: YearRange[],
): BucketStock[] {
  const lead = (candidate: Candidate) => candidateKey(candidate).split('|')[0] ?? '';
  const row = (era: string, places: number, members: Candidate[], wanted = true): BucketStock => {
    const artists = new Set(members.map(lead)).size;
    return {
      era,
      places,
      target: wanted ? places * DEPTH_TARGET : 0,
      artists,
      banked: new Set(members.filter(isBanked).map(lead)).size,
      weeks: places > 0 ? Math.round((artists / places) * 10) / 10 : null,
    };
  };
  const eras = spec.eras ?? [];
  if (eras.length === 0) {
    return [row('all', spec.size, candidates)];
  }
  const rows = eras.map((era) =>
    row(
      eraLabel(era),
      eraPlaces(era, spec.size).target,
      candidates.filter((candidate) => inEra(yearOf(candidate), era)),
    ),
  );
  const owned = rows.reduce((sum, entry) => sum + entry.places, 0);
  if (owned < spec.size) {
    rows.push(
      row(
        'rest',
        spec.size - owned,
        candidates.filter((candidate) => !eras.some((era) => inEra(yearOf(candidate), era))),
        rest === undefined || rest.length > 0,
      ),
    );
  }
  return rows;
}

/**
 * The stock a genre playlist was filled from: the distinct lead artists among the candidates
 * it wanted (its genres and years, not taken by an earlier playlist, not blocked, owned,
 * heard or offered before), from the week's pool, its lanes and the bank, before previews are
 * looked up (a banked candidate whose preview was not found is not offered at all).
 */
function stockOf(spec: GenreEntry, seen: Candidate[], input: BuildInput): PlaylistStock {
  const lead = (candidate: Candidate) => candidateKey(candidate).split('|')[0] ?? '';
  const rows = bucketStock(
    spec,
    seen,
    (candidate) => yearOf(candidate, input),
    restYears(spec, input.options.genrePlaylists, input.vocabulary),
  );
  const target = spec.size * DEPTH_TARGET;
  const artists = new Set(seen.map(lead)).size;
  return {
    target,
    artists,
    banked: new Set(seen.filter(isBanked).map(lead)).size,
    candidates: seen.length,
    eras: rows,
    short: artists < target || rows.some((entry) => entry.artists < entry.target),
  };
}

interface Drafted {
  playlist: Playlist;
  spec: GenreEntry;
}

/** The artist part of a track's dedupe key, as `fill` caps artists by. */
function artistOf(picker: Picker, id: string): string {
  const key = picker.candidateKeys.get(id) ?? picker.tracks.get(id)?.matchKey ?? '';
  return key.split('|')[0] ?? '';
}

/** A track without a fit score ranks as the middle of the 1 to 10 scale. */
const UNSCORED_FIT = 5.5;

/**
 * Sends the drafted genre playlists for review and applies the verdicts. Each playlist is
 * picked from the tracks the review leaves in its genres (or has no verdict for), best fit
 * first (the rules' order between equals), honouring its eras and the artist cap, up to its
 * size (`selectByEras`). Then it takes tracks the review moved to one of its genres from other
 * playlists, when the artist cap, its `years` and its eras' `max` allow. In a full playlist a
 * moved track takes the place of the lowest-ranked track the playlist drafted itself whose era
 * keeps its share without it (one of the moved track's era, of no era, or of an era over its
 * share); with no such track the move is not taken. A track
 * moved to a genre with no playlist is left out, as is a dropped one. A playlist that ends
 * below its `minTracks` is not published. Tracks left out are released for the playlists after.
 */
async function applyReview(
  drafted: Drafted[],
  playlists: Playlist[],
  picker: Picker,
  input: BuildInput,
): Promise<ReviewSummary> {
  const summary: ReviewSummary = {
    reviewed: 0,
    kept: 0,
    moved: 0,
    dropped: 0,
    unplaced: 0,
    verdicts: [],
  };
  const drafts: ReviewDraft[] = drafted.flatMap(({ playlist, spec }) =>
    playlist.trackIds.flatMap((trackId) => {
      const track = picker.tracks.get(trackId);
      if (!track) {
        return [];
      }
      const candidate = picker.candidates.get(trackId) ?? null;
      return [
        {
          trackId,
          playlist: {
            id: playlist.id,
            name: playlist.name,
            genres: spec.genres,
            years: spec.years,
            ...(spec.eras ? { eras: spec.eras } : {}),
            ...(spec.brief ? { brief: spec.brief } : {}),
          },
          bucket: track.bucket ?? spec.genres[0] ?? '',
          track,
          candidate,
          years: candidate
            ? yearsOf(candidate, input, track)
            : { confirmed: null, bound: track.year, source: 'store' },
        },
      ];
    }),
  );
  if (drafts.length === 0 || !input.review) {
    return summary;
  }
  const verdicts = await input.review(drafts).catch(() => new Map<string, ReviewVerdict>());
  const { maxPerArtist } = input.options;
  const areaOfId = (id: string): string => {
    const candidate = picker.candidates.get(id);
    const track = picker.tracks.get(id);
    return styleArea(
      candidate ? bucketFor(candidate, input, track) : (track?.bucket ?? null),
      yearOfId(id),
    );
  };
  const yearOfId = (id: string): number | null => {
    const candidate = picker.candidates.get(id);
    const track = picker.tracks.get(id);
    return candidate ? yearOf(candidate, input, track) : (track?.year ?? null);
  };
  const final = new Map<string, string[]>();
  const movers: Array<{ id: string; bucket: string }> = [];
  for (const { playlist, spec } of drafted) {
    const keep: string[] = [];
    for (const id of playlist.trackIds) {
      const verdict = verdicts.get(id);
      if (!verdict || (verdict.bucket !== null && spec.genres.includes(verdict.bucket))) {
        keep.push(id);
      } else if (verdict.bucket !== null && !spec.seeded) {
        // A seeded playlist's song judged another genre is left out, not moved: its songs
        // stay its own (see `makeGenrePlaylist`).
        movers.push({ id, bucket: verdict.bucket });
      }
    }
    const fit = (id: string) => verdicts.get(id)?.fit ?? UNSCORED_FIT;
    const ranked = keep
      .map((id, index) => ({ id, index }))
      .sort((a, b) => fit(b.id) - fit(a.id) || a.index - b.index)
      .map((entry) => entry.id);
    final.set(
      playlist.id,
      selectByEras(
        ranked,
        spec.size,
        spec.eras ?? [],
        yearOfId,
        (id) => artistOf(picker, id),
        spec.seeded ? 1 : maxPerArtist,
        spec.seeded ? { groupOf: areaOfId, max: styleCapOf(spec, spec.size) } : undefined,
      ),
    );
  }
  const movedTo = new Map<string, string>();
  for (const { id, bucket } of movers) {
    // Never into a seeded playlist: it takes only the songs its own lanes found.
    const target = drafted.find(({ spec }) => !spec.seeded && spec.genres.includes(bucket));
    const list = target ? final.get(target.playlist.id) : undefined;
    const track = picker.tracks.get(id);
    const artist = artistOf(picker, id);
    const eras = target?.spec.eras ?? [];
    const era = eras.findIndex((entry) => inEra(yearOfId(id), entry));
    const eraFull =
      era >= 0 &&
      (list ?? []).filter((other) => inEra(yearOfId(other), eras[era] as Era)).length >=
        eraPlaces(eras[era] as Era, target?.spec.size ?? 0).cap;
    if (
      target &&
      list &&
      track &&
      !list.includes(id) &&
      !eraFull &&
      list.filter((other) => artistOf(picker, other) === artist).length < maxPerArtist &&
      inYears(yearOfId(id), target.spec.years)
    ) {
      if (list.length >= target.spec.size) {
        // Full: the review placed this track here by name, which outweighs the rules' lowest
        // pick. Only a track the playlist drafted itself gives way, never an earlier move, and
        // never one whose era would fall below its share: it must be of the moved track's era,
        // of no era, or of an era holding more than its share.
        const eraIndex = (other: string) =>
          eras.findIndex((entry) => inEra(yearOfId(other), entry));
        const held = (index: number) => list.filter((other) => eraIndex(other) === index).length;
        const last = list.findLastIndex((other) => {
          if (movedTo.has(other)) {
            return false;
          }
          const index = eraIndex(other);
          return (
            index < 0 ||
            index === era ||
            held(index) > eraPlaces(eras[index] as Era, target.spec.size).target
          );
        });
        if (last < 0) {
          continue;
        }
        list.splice(last, 1);
      }
      list.push(id);
      movedTo.set(id, target.playlist.name);
      picker.tracks.set(id, { ...track, bucket });
    }
  }
  for (const { playlist, spec } of drafted) {
    const ids = final.get(playlist.id) ?? [];
    playlist.trackIds = ids.length >= spec.minTracks ? ids : [];
  }
  for (const draft of drafts) {
    const verdict = verdicts.get(draft.trackId);
    if (!verdict) {
      continue;
    }
    summary.reviewed += 1;
    const placed = playlists.find((playlist) => playlist.trackIds.includes(draft.trackId));
    const to = movedTo.get(draft.trackId) ?? placed?.name ?? null;
    if (verdict.bucket === null) {
      summary.dropped += 1;
    } else if (draft.playlist.genres.includes(verdict.bucket)) {
      summary.kept += 1;
    } else if (movedTo.has(draft.trackId)) {
      summary.moved += 1;
    } else {
      summary.unplaced += 1;
    }
    summary.verdicts.push({
      artist: draft.track.artist,
      title: draft.track.title,
      recordingMbid: draft.track.recordingMbid,
      from: draft.playlist.name,
      to,
      action: verdict.action,
      reason: verdict.reason,
      confidence: verdict.confidence,
      fit: verdict.fit,
      cached: verdict.cached,
    });
  }
  // Tracks in no playlist now are free for the playlists built after.
  const placed = new Set(playlists.flatMap((playlist) => playlist.trackIds));
  for (const { trackId, track } of drafts) {
    if (!placed.has(trackId)) {
      picker.used.delete(trackId);
      picker.usedKeys.delete(`track:${track.matchKey}`);
      picker.tracks.delete(trackId);
    }
  }
  return summary;
}

/** What one playlist's fills share: artist counts, and which candidates a fill may take. */
interface FillGate {
  /** Artist counts across the fills of one playlist. */
  perArtist?: Map<string, number>;
  /** False passes a candidate over without resolving it (another era's, a full era's). */
  admit?: (candidate: Candidate) => boolean;
  /** Hears each candidate picked. */
  picked?: (candidate: Candidate) => void;
}

/**
 * Resolves candidates in order until `limit` tracks are collected, keeping at most
 * `maxPerArtist` per artist. Candidates skipped for artist diversity, or not admitted by the
 * gate, are not resolved.
 */
async function fill(
  picker: Picker,
  candidates: Candidate[],
  limit: number,
  maxPerArtist: number,
  input: BuildInput,
  wantBucket?: string,
  gate: FillGate = {},
): Promise<Track[]> {
  const perArtist = gate.perArtist ?? new Map<string, number>();
  const picked: Track[] = [];
  const passOver = (candidate: Candidate, reason: string) => {
    const key = `${provenanceOf(candidate.source)}: ${reason}`;
    input.passedOver?.set(key, (input.passedOver.get(key) ?? 0) + 1);
  };
  for (const candidate of candidates) {
    if (picked.length >= limit) {
      break;
    }
    if (gate.admit && !gate.admit(candidate)) {
      continue;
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
    picker.candidates.set(track.id, candidate);
    perArtist.set(artist, (perArtist.get(artist) ?? 0) + 1);
    gate.picked?.(candidate);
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
    candidates: new Map(),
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
  /** The fixed playlists built this run, which keep every track (see `ensureCountChanges`). */
  const fixedIds = new Set<string>();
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
  // that no `genre` entry covers, previous weeks' genres first so pinned rows survive.
  const covered = new Set(
    options.genrePlaylists.flatMap((spec) => (spec.kind === 'genre' ? spec.genres : [])),
  );
  /** The buckets of the genre playlists built, in order. */
  const chosen: string[] = [];
  /** The genre playlists built this run, for the review. */
  const drafted: Drafted[] = [];
  /** What each seeded playlist considered, for its shortfall. */
  const seenBy = new Map<string, Candidate[]>();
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
        // A list filled from earlier in the year says so.
        const earlier = tracks.some((track) => picker.candidates.get(track.id)?.earlierRelease);
        playlists.push({
          id: spec.id,
          name: spec.name,
          comment: earlier
            ? `30 second previews: new releases of the last ${spec.days} days from artists you listen to, then releases from earlier this year you have not heard`
            : `30 second previews: new releases of the last ${spec.days} days from artists you listen to`,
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
    if (spec.kind === 'fixed') {
      // Taken whole, even a track an earlier playlist holds; later playlists do not repeat it.
      const tracks = (await input.fixed?.(spec)) ?? [];
      for (const track of tracks) {
        picker.used.add(track.id);
        picker.usedKeys.add(`track:${track.matchKey}`);
        picker.tracks.set(track.id, track);
      }
      if (tracks.length > 0) {
        playlists.push({
          id: spec.id,
          name: spec.name,
          comment: '30 second previews: a fixed list of songs you do not own',
          trackIds: tracks.map((track) => track.id),
        });
        rebuilt.add(spec.id);
        fixedIds.add(spec.id);
      }
      continue;
    }
    if (spec.kind === 'genre') {
      const playlist = await makeGenrePlaylist(spec, picker, input, seenBy);
      if (playlist) {
        playlists.push(playlist);
        drafted.push({ playlist, spec });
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
      if (covered.has(bucket) || chosen.includes(bucket)) {
        continue;
      }
      const entry: GenreEntry = {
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
      };
      const playlist = await makeGenrePlaylist(entry, picker, input);
      if (playlist) {
        playlists.push(playlist);
        drafted.push({ playlist, spec: entry });
        rebuilt.add(playlist.id);
        chosen.push(bucket);
        made += 1;
      }
    }
  }

  // The review settles the genre playlists before the playlists after them take their pick.
  const review = input.review ? await applyReview(drafted, playlists, picker, input) : null;
  const eraShort: BuildResult['eraShort'] = {};
  for (const { playlist, spec } of drafted) {
    const short = (spec.eras ?? []).flatMap((era) => {
      const places = eraPlaces(era, spec.size).target;
      const got = playlist.trackIds.filter((id) => {
        const candidate = picker.candidates.get(id);
        const track = picker.tracks.get(id);
        return inEra(candidate ? yearOf(candidate, input, track) : (track?.year ?? null), era);
      }).length;
      return got < places ? [{ era: eraLabel(era), places, got }] : [];
    });
    if (short.length > 0 && playlist.trackIds.length > 0) {
      eraShort[playlist.name] = short;
    }
  }
  const seededShort: BuildResult['seededShort'] = {};
  for (const spec of options.genrePlaylists) {
    if (spec.kind !== 'genre' || !spec.seeded || !seenBy.has(spec.id)) {
      continue;
    }
    const playlist = playlists.find((entry) => entry.id === spec.id);
    const ids = playlist?.trackIds ?? [];
    if (ids.length >= spec.size) {
      continue;
    }
    const cap = styleCapOf(spec, spec.size);
    const areaOfCandidate = (candidate: Candidate) =>
      styleArea(bucketFor(candidate, input), yearOf(candidate, input));
    const inList = new Map<string, number>();
    for (const id of ids) {
      const candidate = picker.candidates.get(id);
      const area = candidate
        ? areaOfCandidate(candidate)
        : styleArea(picker.tracks.get(id)?.bucket ?? null, picker.tracks.get(id)?.year ?? null);
      inList.set(area, (inList.get(area) ?? 0) + 1);
    }
    const full = [...inList].filter(([, n]) => n >= cap).map(([area]) => area);
    const artists = new Set(ids.map((id) => artistOf(picker, id)));
    const held = new Set(
      (seenBy.get(spec.id) ?? [])
        .filter((candidate) => full.includes(areaOfCandidate(candidate)))
        .map((candidate) => candidateKey(candidate).split('|')[0] ?? '')
        .filter((artist) => !artists.has(artist)),
    );
    seededShort[spec.name] = { size: spec.size, got: ids.length, styleHeld: held.size, full };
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
    // A fixed list is the list as written: the count is never evened out with its tracks.
    (id) => rebuilt.has(id) && !fixedIds.has(id),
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
    review,
    eraShort,
    seededShort,
  };
}

/**
 * A seeded playlist's style areas, for its style cap: a song first released before 1970 is
 * in "50s and 60s" whatever its genre; after that Classic Rock and Rock are "classic rock",
 * Hard Rock and Metal "hard rock and metal", and any other genre is its own area.
 */
export function styleArea(bucket: string | null, year: number | null): string {
  if (year !== null && year < 1970) {
    return '50s and 60s';
  }
  return STYLE_AREAS[bucket ?? ''] ?? (bucket ?? 'other').toLowerCase();
}

const STYLE_AREAS: Record<string, string> = {
  'Classic Rock': 'classic rock',
  Rock: 'classic rock',
  'Hard Rock': 'hard rock and metal',
  Metal: 'hard rock and metal',
};

/** The most songs one style area may hold in `size` places: no cap but for a seeded playlist. */
function styleCapOf(spec: GenreEntry, size: number): number {
  const cap = spec.seeded?.styleCap;
  return cap === null || cap === undefined
    ? Number.MAX_SAFE_INTEGER
    : Math.max(1, Math.floor(cap * size));
}

function seededIdsOf(specs: GenrePlaylistSpec[]): Set<string> {
  return new Set(specs.flatMap((spec) => (spec.kind === 'genre' && spec.seeded ? [spec.id] : [])));
}

/** `items` in an order fixed by `seed`: the same seed, the same order. */
function shuffled<T>(items: T[], seed: string): T[] {
  let state = 0;
  for (const char of seed) {
    state = (Math.imul(state, 31) + char.charCodeAt(0)) | 0;
  }
  // mulberry32
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [out[index], out[other]] = [out[other] as T, out[index] as T];
  }
  return out;
}
