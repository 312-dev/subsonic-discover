/**
 * The replenisher: keeps the candidate bank (store.ts) stocked for every genre playlist and
 * era, apart from the playlist build. It runs by hand (`node dist/cli.js replenish`), each
 * day at SD_BANK_HOUR, and at the start of a refresh when a bucket is under its target
 * (SD_BANK_BEFORE_REFRESH). It never runs beside a refresh: both take the refresh lock.
 *
 * A bucket is a genre playlist's era (or the whole playlist when it has no eras). Its stock is
 * the distinct artists among banked candidates in the playlist's genres and the era's years
 * that are unheard, not blocked, not offered before and not flagged, and whose preview was not
 * found missing; its target is `DEPTH_TARGET` (3) artists per place. The "rest" bucket (the
 * places no era owns) counts the years `restYears` leaves it (build.ts) and its lanes aim
 * there; with no years left its target is 0 and it is not worked. The library is not read
 * here, so an owned candidate counts until the next refresh removes it.
 *
 * The run goes in rounds: each round gives every bucket under its target one lane step, the
 * emptiest against its target first, so one bucket cannot spend the budget while others wait,
 * and a bucket at its target draws no more steps. It ends when every bucket meets its target,
 * the request budget (SD_BANK_BUDGET, counted over Deezer, MusicBrainz, ListenBrainz, iTunes
 * and Last.fm) is spent, or no lane has anything left for the buckets still short. The budget is
 * checked between lane steps and between preview lookups, so a run can pass it by the
 * requests of one step. A lane step banks whatever fits any playlist, so a step for one bucket
 * can fill others; a lane whose last `STALL_STEPS` steps for a bucket banked songs and none of
 * them for that bucket is set aside for it until the next run, and the bucket tries its next
 * lane. Lanes, in the order a bucket tries them:
 *
 *   lastfm         with SD_LASTFM_API_KEY: Last.fm's similar tracks of the listener's top
 *                  songs in the bucket's genres (and years, for an era), then the top tracks
 *                  of artists similar to their top artists there, then of the top artists of
 *                  the genres' tags. Artists they know (SD_LASTFM_SKIP_KNOWN) and songs over
 *                  SD_LASTFM_MAX_PLAYCOUNT plays are left out before anything is looked up;
 *                  each song left is found on Deezer by one search, whose answer carries the
 *                  ISRC. It runs first: it reaches past the listener's artists to
 *                  lesser-known ones.
 *   era-playlists  Deezer playlists titled for a decade and the genre ("70s hard rock"),
 *                  read for each decade the era covers: the lane that aims at an era.
 *   one-step-out   artists Deezer relates to the artists Deezer relates to the bucket's
 *                  artists (banked ones first, else the listener's top artists in the genre),
 *                  least-followed first: past the genre's leaders to lesser-known acts.
 *   genre-radio    the Deezer genre lane (deezer-genre.ts): radio of the listener's top
 *                  artists in the genre and their related artists new to them.
 *   ai-propose     with SD_AI_PROPOSE on, artists Claude proposes for the bucket
 *                  (ai-propose.ts), each checked as the others are.
 *
 * Every track a lane finds goes through `enrichDeezerTracks`: an ISRC matched to a
 * MusicBrainz recording of the same artist gives its identity, first-release year and genre
 * tags, so the genre rules can place it; a track that cannot be matched is never banked.
 * Without Last.fm the tags come from ListenBrainz's recording metadata; with it they come
 * from the recording's own MusicBrainz tags (in the same search) and the artist's Last.fm
 * tags (remembered for `LANE_DAYS` days), and ListenBrainz is not asked. Tracks that cannot
 * add stock (a version, a song already banked, heard, blocked or offered) are dropped before
 * any lookup. A recording MusicBrainz files a reissue under carries the reissue's year, so a
 * new song a genre playlist could take is then dated by its first release across the artist's
 * recordings of it (first-release.ts, one search a song, remembered for
 * `ARTIST_RECORDINGS_DAYS` days); songs banked before that dating, and those whose lookup
 * failed, are caught up at the start of a run, `REDATE_PER_RUN` at most. A candidate in the genres of any genre playlist is
 * banked (aimed at the bucket that asked), then its preview is looked up once, while a bucket
 * it lands in is under its target; past that it is banked without one. With SD_AI_REVIEW on, banked candidates without
 * a fit for the playlist their genre resolves to are scored in one review request
 * (ai-review.ts), so the build can pick by fit with no request of its own; with
 * SD_AI_ENERGY_ORDER on, their energy is rated too.
 *
 * A seeded playlist (`seeded` in the config, such as Roots) is stocked apart: its buckets
 * count only candidates aimed at it, and the other playlists' buckets do not count those, so
 * neither steers the other. Its buckets are worked only by lanes that start from its seeds
 * (`seeded.artists`, and with `seeded.library` the library artists in its genres the last
 * refresh found whose careers pass the rule below), one seed a step: `lastfm` (top tracks of
 * the seed's Last.fm similar artists, the listener's known artists not skipped),
 * `one-step-out` from the seed, `genre-radio` (the seed's Deezer radio) and `deep-cuts` (the
 * seed's own songs past its `DEEP_CUT_RANK` most played on Deezer, the only way a seed's songs
 * are banked). Nothing is read from the listener's taste. An artist whose career started after
 * `seeded.startedBy` is not banked for it, nor used as a library seed (career.ts: Deezer's
 * earliest album, confirmed by MusicBrainz; only the named `seeded.artists` are exempt).
 *
 * Resumable: a lane step that ran is remembered in `mb_cache` for `LANE_DAYS` days and not
 * repeated, and what it found is banked as it goes, so a run cut short continues where it
 * stopped.
 */
import Anthropic from '@anthropic-ai/sdk';

import { AiEnergy } from '../ai-energy.ts';
import { AiReviewer, type ReviewClient } from '../ai-review.ts';
import { proposeArtists } from '../ai-propose.ts';
import type { Config } from '../config.ts';
import { releaseLock, tryLock, type Db } from '../db.ts';
import {
  bucketStock,
  eraLabel,
  inEra,
  restYears,
  type BucketStock,
  type Era,
  type GenrePlaylistSpec,
  type ReviewDraft,
  type YearRange,
} from '../discovery/build.ts';
import {
  candidateBucket,
  candidateKey,
  candidateYears,
  type Candidate,
} from '../discovery/candidates.ts';
import { deezerGenreLane, enrichDeezerTracks } from '../discovery/deezer-genre.ts';
import { readCache, writeCache } from '../discovery/earlier-releases.ts';
import { datedByArtist, plainTitle } from '../discovery/first-release.ts';
import { hasExcludedGenre } from '../discovery/genre.ts';
import { userGenres, type UserGenres } from '../discovery/genres.ts';
import { matchKey, normalizeName, normalizeTitle } from '../discovery/normalize.ts';
import type { GatherContext } from '../discovery/sources.ts';
import { logger } from '../log.ts';
import type { DeezerArtist, DeezerTrack } from '../preview/deezer.ts';
import { versionWords } from '../preview/match.ts';
import {
  blockedKeys,
  heldLock,
  knownArtists,
  listenerPlaylists,
  lockHolderDead,
  lockOwner,
  offeredKeys,
  processIdentity,
  RefreshBusyError,
  renewLock,
  tasteProfile,
  type Services,
} from '../refresh.ts';
import type { LastfmClient, LastfmTag, LastfmTrack } from '../sources/lastfm.ts';
import { countedArtistNames, isHeard, loadHeard, seededSongKeys } from '../sources/listen-index.ts';
import type { MbArtistRecording, MbIsrcRecording } from '../sources/musicbrainz.ts';
import {
  clearOldExclusions,
  firstReleaseYear,
  musicBrainzStart,
  recordCareerExcluded,
} from './career.ts';
import {
  bankAdd,
  bankEntries,
  bankSetFirstRelease,
  bankSetPreview,
  type BankEntry,
} from './store.ts';

const log = logger('bank');

/** Days a lane step is not repeated. */
export const LANE_DAYS = 28;
/** Deezer playlists read per query, and the fewest tracks one must hold. */
const PLAYLISTS_PER_QUERY = 2;
const MIN_PLAYLIST_TRACKS = 25;
/** One-step-out: seeds per step, first-step artists followed, second-step artists taken. */
const STEP_SEEDS = 4;
const FIRST_STEP = 4;
const SECOND_STEP = 8;
const TRACKS_PER_ARTIST = 3;
/**
 * Banked candidates dated per run by their song's first release (first-release.ts), at most:
 * each costs about one MusicBrainz request, so a bank banked before the dating is caught up
 * over several runs.
 */
const REDATE_PER_RUN = 200;
/** Days an artist's recordings of a title are reused before MusicBrainz is asked again. */
const ARTIST_RECORDINGS_DAYS = 90;
/** A year before any recording, to ask which genre a candidate would take at its earliest. */
const EARLIEST_YEAR = 1900;
/** Banked candidates scored per run at most. */
const SCORE_BATCH = 300;
/** The refresh lock (refresh.ts): a replenish never runs beside a refresh. */
const LOCK = 'refresh';
const LOCK_TTL_MS = 2 * 60 * 1000;

/** Lane steps in a row that add nothing to the bucket before that lane is set aside for it. */
export const STALL_STEPS = 3;

type GenreSpec = Extract<GenrePlaylistSpec, { kind: 'genre' }>;
export type Lane =
  'lastfm' | 'era-playlists' | 'one-step-out' | 'genre-radio' | 'ai-propose' | 'deep-cuts';
const LANES: Lane[] = ['lastfm', 'era-playlists', 'one-step-out', 'genre-radio', 'ai-propose'];
/** A seeded playlist's lanes: only those that start from its seeds. */
const SEEDED_LANES: Lane[] = ['lastfm', 'one-step-out', 'genre-radio', 'deep-cuts'];

/** The lanes a bucket tries, in order: `lastfm` only with a Last.fm key. */
function lanesFor(services: Services, spec: GenreSpec): Lane[] {
  const lanes = spec.seeded ? SEEDED_LANES : LANES;
  return services.lastfm ? lanes : lanes.filter((lane) => lane !== 'lastfm');
}

/** A seed's songs a seeded playlist may take: past this many of its most played on Deezer. */
const DEEP_CUT_RANK = 10;
/** How far down a seed's most played the deep cuts are read. */
const DEEP_CUT_DEPTH = 50;
/** Library seeds of a seeded playlist (see refresh.ts), the artists with most songs first. */
export const LIBRARY_SEEDS = 20;

/** A library seed as the refresh leaves it: the earliest year among its songs there. */
export interface LibrarySeed {
  name: string;
  earliestYear: number | null;
}

/** Last.fm lane: song seeds, artist seeds and tags per bucket, and what each step reads. */
const LASTFM_SONG_SEEDS = 25;
const LASTFM_ARTIST_SEEDS = 15;
const LASTFM_TAGS = 6;
const LASTFM_TAG_PAGES = 3;
const LASTFM_SIMILAR_TRACKS = 50;
const LASTFM_SIMILAR_ARTISTS = 30;
/** Artists followed from one similar-artists or tag answer, and top tracks read for each. */
const LASTFM_ARTISTS_FOLLOWED = 8;
const LASTFM_TOP_TRACKS = 4;
/** Songs one step looks up on Deezer at most, and per artist. */
const LASTFM_STEP_SONGS = 40;
const LASTFM_PER_ARTIST = 2;

const SERVICES = ['deezer', 'musicbrainz', 'listenbrainz', 'itunes', 'lastfm'] as const;
export type Service = (typeof SERVICES)[number];

/** One lane's totals over a run. */
export interface LaneStats {
  steps: number;
  tracks: number;
  banked: number;
  /** Outside requests, all services together, and per service. */
  requests: number;
  byService: Record<Service, number>;
  ms: number;
}

/** One step kind's counts in `ReplenishStats.lastfmFunnel`. */
export interface LastfmFunnel {
  steps: number;
  returned: number;
  known: number;
  popular: number;
  have: number;
  limit: number;
  notOnDeezer: number;
  noRecording: number;
  outside: number;
  forBucket: number;
  otherBucket: number;
}

function emptyFunnel(): LastfmFunnel {
  return {
    steps: 0,
    returned: 0,
    known: 0,
    popular: 0,
    have: 0,
    limit: 0,
    notOnDeezer: 0,
    noRecording: 0,
    outside: 0,
    forBucket: 0,
    otherBucket: 0,
  };
}

function emptyLaneStats(): LaneStats {
  return {
    steps: 0,
    tracks: 0,
    banked: 0,
    requests: 0,
    byService: { deezer: 0, musicbrainz: 0, listenbrainz: 0, itunes: 0, lastfm: 0 },
    ms: 0,
  };
}

/** One bucket's stock, for status and the cycle stats. */
export interface BankBucket extends BucketStock {
  playlist: string;
  playlistId: string;
}

export interface ReplenishStats {
  startedAt: number;
  durationMs: number;
  budget: number;
  requests: Record<Service, number>;
  /** Why it stopped: every bucket at target, the budget spent, or the lanes spent. */
  stoppedBy: 'targets met' | 'budget' | 'lanes spent';
  buckets: Array<{ playlist: string; era: string; target: number; before: number; after: number }>;
  /** Per lane: steps run, tracks found, candidates banked, outside requests and time. */
  lanes: Record<string, LaneStats>;
  previews: { found: number; missed: number };
  /**
   * Wall time spent waiting on MusicBrainz (ISRC searches, its 1.1 s spacing and retries
   * included), on ListenBrainz (the listener's genres and recording metadata, bot-check waits
   * included) and on preview lookups, in milliseconds: their share of `durationMs`.
   */
  waitMs: { musicbrainz: number; listenbrainz: number; previews: number };
  /**
   * The Last.fm lane's funnel, by step kind (`track`, `artist`, `tag`): songs Last.fm returned,
   * and where they stopped: an artist they know, over SD_LASTFM_MAX_PLAYCOUNT, already banked,
   * heard, blocked, offered or a version (`have`), over the per-artist or per-step limit, not
   * found on Deezer, no MusicBrainz recording of that artist, outside every playlist's genres
   * and years; and of those banked, how many landed in the bucket that asked and how many in
   * another.
   */
  lastfmFunnel?: Record<string, LastfmFunnel>;
  /**
   * Songs dated by their first release across the artist's recordings (first-release.ts):
   * new finds and banked songs caught up, and how many of them moved to an earlier year (or
   * gained one, having none).
   */
  firstRelease: { dated: number; moved: number };
  /** Requests per Deezer endpoint and per Last.fm method over the run. */
  calls: { deezer: Record<string, number>; lastfm: Record<string, number> };
  scored: number;
  /** The AI proposer: artists proposed, and those that a lane could verify and bank. */
  proposed?: { artists: number; verified: number };
}

export interface ReplenishDeps {
  db: Db;
  config: Config;
  services: Services;
  reviewClient?: ReviewClient;
}

function genreSpecs(config: Config): GenreSpec[] {
  return config.genrePlaylists.filter((spec): spec is GenreSpec => spec.kind === 'genre');
}

/**
 * Whether a banked candidate aimed at `aim` counts for `spec`: a seeded playlist counts only
 * those aimed at it, and no other playlist counts those aimed at a seeded one, so neither
 * steers the other.
 */
function countsFor(spec: GenreSpec, aim: string | null, config: Config): boolean {
  if (spec.seeded) {
    return aim === spec.id;
  }
  return !genreSpecs(config).some((other) => other.seeded && other.id === aim);
}

/** The year the genre rules and eras use for a candidate: the first release, else the earliest seen. */
function yearOf(candidate: Candidate): number | null {
  const years = candidateYears(candidate);
  return years.confirmed ?? years.bound;
}

function inYears(year: number | null, years: GenreSpec['years']): boolean {
  return !years || inEra(year, { from: years.from, to: years.to });
}

/** The buckets (`playlistId|era`) a candidate aimed at `aim` counts in, as `bankStock` sorts it. */
function bucketKeysOf(candidate: Candidate, config: Config, aim: string | null): string[] {
  const bucket = candidateBucket(candidate, config.vocabulary);
  const year = yearOf(candidate);
  return genreSpecs(config)
    .filter(
      (spec) =>
        countsFor(spec, aim, config) &&
        bucket !== null &&
        spec.genres.includes(bucket) &&
        inYears(year, spec.years),
    )
    .map((spec) => {
      const era = (spec.eras ?? []).find((entry) => inEra(year, entry));
      return `${spec.id}|${era ? eraLabel(era) : spec.eras?.length ? 'rest' : 'all'}`;
    });
}

/**
 * The bank's stock per bucket, from local data only: banked candidates in each genre
 * playlist's genres and years, unheard, not blocked, not offered before, not flagged and not
 * missing a preview.
 */
export function bankStock(db: Db, config: Config, entries = bankEntries(db)): BankBucket[] {
  const heard = loadHeard(db);
  const blocked = blockedKeys(db);
  const offered = offeredKeys(db, config.offerWindowDays, Date.now());
  const usable = entries.filter((entry) => usableEntry(entry, config, heard, blocked, offered));
  return genreSpecs(config).flatMap((spec) => {
    const members = usable
      .filter((entry) => countsFor(spec, entry.aim, config))
      .map((entry) => entry.candidate)
      .filter(
        (candidate) =>
          spec.genres.includes(candidateBucket(candidate, config.vocabulary) ?? '') &&
          inYears(yearOf(candidate), spec.years),
      );
    return bucketStock(
      spec,
      members,
      yearOf,
      restYears(spec, config.genrePlaylists, config.vocabulary),
    ).map((row) => ({
      ...row,
      playlist: spec.name,
      playlistId: spec.id,
    }));
  });
}

function usableEntry(
  entry: BankEntry,
  config: Config,
  heard: Set<string>,
  blocked: Set<string>,
  offered: Set<string>,
): boolean {
  return (
    entry.preview !== 'miss' &&
    !entry.flags.short &&
    !entry.flags.version &&
    !(config.excludeHoliday && entry.flags.holiday) &&
    !blocked.has(entry.key) &&
    !offered.has(entry.key) &&
    !isHeard(heard, entry.candidate)
  );
}

/** "70s", "2010s": the decades a year range covers, between 1950 and this year. */
export function decades(from: number | null, to: number | null, now = new Date()): string[] {
  const first = Math.max(1950, Math.floor((from ?? 1950) / 10) * 10);
  const last = Math.min(now.getUTCFullYear(), to ?? now.getUTCFullYear());
  const out: string[] = [];
  for (let decade = first; decade <= last; decade += 10) {
    out.push(decade < 2000 ? `${String(decade).slice(2)}s` : `${decade}s`);
  }
  return out;
}

/** The genre as a playlist search would name it: "R&B and Soul" is "r&b soul". */
function genreWords(genre: string): string {
  return genre.toLowerCase().replace(/\s+and\s+/g, ' ');
}

/** A bucket the run works on: the playlist and its era (null: the whole playlist). */
interface Bucket {
  spec: GenreSpec;
  era: Era | null;
  label: string;
  /** The years the bucket's stock counts: the era's, the rest's (`restYears`), or the playlist's. */
  ranges: YearRange[];
}

function inRanges(year: number | null, ranges: YearRange[]): boolean {
  return ranges.some((range) => inEra(year, range));
}

/** Replenishes the bank. The caller holds the refresh lock (see `runReplenish`). */
export async function replenish(
  deps: ReplenishDeps,
  options: { budget: number; signal?: AbortSignal; now?: () => number },
): Promise<ReplenishStats> {
  const { db, config, services } = deps;
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const counters = (): Record<Service, number> => ({
    deezer: services.deezer.requestCount,
    musicbrainz: services.mb.requestCount,
    listenbrainz: services.lb.requestCount,
    itunes: services.itunes.requestCount,
    lastfm: services.lastfm?.requestCount ?? 0,
  });
  const start = counters();
  const used = () => {
    const current = counters();
    return SERVICES.reduce((sum, service) => sum + current[service] - start[service], 0);
  };
  const specs = genreSpecs(config);
  const stats: ReplenishStats = {
    startedAt,
    durationMs: 0,
    budget: options.budget,
    requests: { deezer: 0, musicbrainz: 0, listenbrainz: 0, itunes: 0, lastfm: 0 },
    stoppedBy: 'targets met',
    buckets: [],
    lanes: {},
    previews: { found: 0, missed: 0 },
    waitMs: { musicbrainz: 0, listenbrainz: 0, previews: 0 },
    calls: { deezer: {}, lastfm: {} },
    scored: 0,
    firstRelease: { dated: 0, moved: 0 },
  };
  // Exclusions recorded under the Deezer-only rule are judged again (career.ts).
  clearOldExclusions(db);
  const before = bankStock(db, config);
  const heard = loadHeard(db);
  const isKnown = knownArtists(heard, countedArtistNames(db), null, seededSongKeys(db));
  const ctx: GatherContext = {
    lb: services.lb,
    mb: services.mb,
    user: config.listenbrainzUser ?? '',
    library: null,
    warnings: [],
    vocabulary: config.vocabulary,
  };
  /** Runs `task`, adding its wall time to `stats.waitMs[what]`. */
  const timed = async <T>(what: keyof ReplenishStats['waitMs'], task: () => Promise<T>) => {
    const t0 = now();
    try {
      return await task();
    } finally {
      stats.waitMs[what] += now() - t0;
    }
  };
  const callsAtStart = {
    deezer: { ...(services.deezer.requestsByCall ?? {}) },
    lastfm: { ...(services.lastfm?.requestsByCall ?? {}) },
  };
  let genres: UserGenres | null = null;
  const seedsOf = async (genre: string): Promise<string[]> => {
    if (!genres && config.listenbrainzUser) {
      try {
        const user = config.listenbrainzUser;
        genres = await timed('listenbrainz', async () =>
          userGenres(ctx, await services.lb.topArtists(user, 'all_time', 40)),
        );
      } catch (error) {
        log.warn("the listener's genres could not be read; lanes go without their seeds", {
          error,
        });
        genres = { ranked: [], seeds: new Map(), fineTags: new Map() };
      }
    }
    return (genres?.seeds.get(genre) ?? []).map((seed) => seed.name);
  };
  /** The listener's genres, read once a run (see `seedsOf`). */
  const listenerGenres = async (genre: string): Promise<UserGenres | null> => {
    await seedsOf(genre);
    return genres;
  };
  /**
   * Whether a track Deezer listed is worth a lookup: not a song already banked, heard, blocked
   * or offered before, and not a version ("Live", "Remastered") the playlists leave out.
   * Judged on Deezer's artist and title, so a rejected track costs no request.
   */
  const worthNow = (): ((track: DeezerTrack) => boolean) => {
    const banked = new Set(bankEntries(db).map((entry) => entry.key));
    const blocked = blockedKeys(db);
    const offered = offeredKeys(db, config.offerWindowDays, now());
    return (track) => {
      const artist = track.artist?.name ?? '';
      const key = matchKey(artist, track.title);
      return (
        versionWords(track.title).length === 0 &&
        !banked.has(key) &&
        !blocked.has(key) &&
        !offered.has(key) &&
        !isHeard(heard, { artist, title: track.title })
      );
    };
  };
  /** An artist's Last.fm tags, remembered for `LANE_DAYS` days. */
  const artistTags = async (name: string): Promise<LastfmTag[]> => {
    const key = `lastfm-artist-tags:${normalizeName(name)}`;
    const cached = readCache<LastfmTag[]>(db, key, LANE_DAYS, now());
    if (cached) {
      return cached;
    }
    try {
      const tags = (await services.lastfm?.artistTopTags(name)) ?? [];
      writeCache(db, key, tags, now());
      return tags;
    } catch (error) {
      log.warn('Last.fm artist tags failed', { artist: name, error });
      return [];
    }
  };
  /**
   * The MusicBrainz ISRC search, its answers kept for the run: the dating of what a step found
   * (`dateFirstReleases`) needs the same recordings the step's enrichment just matched.
   */
  const isrcSeen = new Map<string, MbIsrcRecording[]>();
  const recordingsByIsrc = async (isrcs: string[]) => {
    const missing = [...new Set(isrcs.filter((isrc) => !isrcSeen.has(isrc)))];
    if (missing.length > 0) {
      const found = await timed('musicbrainz', () => services.mb.recordingsByIsrc(missing));
      // An ISRC whose search failed is not kept, so a later step asks again.
      for (const [isrc, recordings] of found) {
        isrcSeen.set(isrc, recordings);
      }
    }
    return new Map(
      isrcs.flatMap((isrc) => {
        const recordings = isrcSeen.get(isrc);
        return recordings ? [[isrc, recordings] as const] : [];
      }),
    );
  };
  /** An artist's recordings of a title, remembered for `ARTIST_RECORDINGS_DAYS` days. */
  const artistRecordings = async (artist: string, title: string) => {
    const key = `artist-recordings:${artist}|${normalizeTitle(title)}`;
    const cached = readCache<MbArtistRecording[]>(db, key, ARTIST_RECORDINGS_DAYS, now());
    if (cached) {
      return cached;
    }
    try {
      const found = await timed('musicbrainz', () => services.mb.artistRecordings(artist, title));
      writeCache(db, key, found, now());
      return found;
    } catch (error) {
      log.warn("an artist's recordings of a song could not be read", { artist, title, error });
      throw error;
    }
  };
  /**
   * Dates candidates by their song's first release, not the reissue a recording may stand
   * for (first-release.ts), and remembers each one settled. One whose lookup failed is not
   * remembered, so the catch-up at the start of a later run asks again. Returns those whose
   * year moved.
   */
  const dateFirstReleases = async (candidates: Candidate[]): Promise<Candidate[]> => {
    const { moved, settled } = await datedByArtist(candidates, {
      recordingsByIsrc,
      artistRecordings: (artist, title) => artistRecordings(artist, plainTitle(title)),
    });
    for (const candidate of settled) {
      writeCache(db, `first-release-dated:${candidateKey(candidate)}`, true, now());
    }
    stats.firstRelease.dated += settled.length;
    stats.firstRelease.moved += moved.length;
    return moved;
  };
  /**
   * The enrichment for a lane step, its checks read as the bank stands now. With Last.fm,
   * genre tags come from the MusicBrainz ISRC search and Last.fm artist tags, and ListenBrainz
   * is not asked (deezer-genre.ts).
   */
  const enrichNow = () => ({
    deezer: services.deezer,
    recordingsByIsrc,
    recordingMetadata: (mbids: string[]) =>
      timed('listenbrainz', () => services.lb.recordingMetadata(mbids)),
    worth: worthNow(),
    ...(services.lastfm ? { artistTags } : {}),
  });
  const done = (key: string) =>
    readCache<boolean>(db, `bank-lane:${key}`, LANE_DAYS, now()) === true;
  const mark = (key: string) => writeCache(db, `bank-lane:${key}`, true, now());

  /** Banks what a lane found: candidates in some genre playlist's genres and years. */
  const intake = async (found: Candidate[], lane: Lane, aim: string): Promise<number> => {
    const bucketKeys = (candidate: Candidate) => bucketKeysOf(candidate, config, aim);
    // What a seeded playlist's lanes find counts only for it, and theirs only for the rest.
    const aimed = specs.filter((spec) => countsFor(spec, aim, config));
    const blocked = blockedKeys(db);
    const offered = offeredKeys(db, config.offerWindowDays, now());
    const known = new Set(bankEntries(db).map((entry) => entry.key));
    // A new song a genre playlist could take, at its year or an earlier one, is dated by its
    // first release before its genre and years are judged: both can hang on the year.
    await dateFirstReleases(
      found.filter((candidate) => {
        const key = candidateKey(candidate);
        return (
          !known.has(key) &&
          !blocked.has(key) &&
          !offered.has(key) &&
          !hasExcludedGenre(candidate.tags) &&
          !isHeard(heard, candidate) &&
          [candidate, { ...candidate, year: EARLIEST_YEAR, firstReleaseYear: EARLIEST_YEAR }].some(
            (dated) => {
              const bucket = candidateBucket(dated, config.vocabulary);
              return bucket !== null && aimed.some((spec) => spec.genres.includes(bucket));
            },
          )
        );
      }),
    );
    const fit = found.filter((candidate) => {
      if (hasExcludedGenre(candidate.tags) || isHeard(heard, candidate)) {
        return false;
      }
      const key = candidateKey(candidate);
      if (blocked.has(key) || offered.has(key)) {
        return false;
      }
      const bucket = candidateBucket(candidate, config.vocabulary);
      return aimed.some(
        (spec) =>
          bucket !== null && spec.genres.includes(bucket) && inYears(yearOf(candidate), spec.years),
      );
    });
    // A preview is looked up only while a bucket the song lands in is under its target (its
    // room is read before this intake is banked); the rest are banked without one, and a build
    // that takes one looks it up then.
    const room = new Map(
      bankStock(db, config).map((row) => [
        `${row.playlistId}|${row.era}`,
        row.target - row.artists,
      ]),
    );
    const added = bankAdd(db, fit, `bank-${lane}`, aim, now());
    const fresh = fit.filter(
      (candidate) =>
        !known.has(candidateKey(candidate)) &&
        bucketKeys(candidate).some((key) => (room.get(key) ?? 0) > 0),
    );
    // Apple links (from MusicBrainz) are looked up in batches, one store call for many.
    await timed('previews', () => services.resolver.prefetch(fresh));
    for (const candidate of fresh) {
      if (used() >= options.budget) {
        break;
      }
      const keys = bucketKeys(candidate);
      if (!keys.some((key) => (room.get(key) ?? 0) > 0)) {
        continue;
      }
      const track = await timed('previews', () => services.resolver.resolve(candidate));
      bankSetPreview(db, candidateKey(candidate), track !== null, now());
      stats.previews[track ? 'found' : 'missed'] += 1;
      if (track) {
        for (const key of keys) {
          room.set(key, (room.get(key) ?? 0) - 1);
        }
      }
    }
    return added;
  };

  /** One step of a lane for a bucket: true when it ran (found something or not). */
  const step = async (bucket: Bucket, lane: Lane): Promise<boolean> => {
    if (bucket.spec.seeded) {
      return seededStep(bucket.spec, lane);
    }
    const { spec, era, ranges } = bucket;
    const genre = spec.genres[0] as string;
    let tracks: DeezerTrack[] = [];
    let ran = false;
    let stepKey = '';
    if (lane === 'lastfm') {
      if (!services.lastfm) {
        return false;
      }
      for (const item of await lastfmPlan(bucket)) {
        if (done(item.key)) {
          continue;
        }
        let found: LastfmTrack[] = [];
        try {
          found = await item.run();
        } catch (error) {
          log.warn('Last.fm lane step failed', { step: item.key, error });
        }
        mark(item.key);
        const funnel = ((stats.lastfmFunnel ??= {})[item.key.split(':')[1] as string] ??=
          emptyFunnel());
        funnel.steps += 1;
        funnel.returned += found.length;
        const picked = pickLastfm(found, funnel);
        const listed = await onDeezer(picked);
        funnel.notOnDeezer += picked.length - listed.length;
        const candidates = await enrichDeezerTracks(listed, enrichNow(), 'bank-lastfm');
        funnel.noRecording += listed.length - candidates.length;
        const aimed = `${spec.id}|${bucket.label}`;
        for (const candidate of candidates) {
          const keys = bucketKeysOf(candidate, config, spec.id);
          if (keys.length === 0) {
            funnel.outside += 1;
          } else if (keys.includes(aimed)) {
            funnel.forBucket += 1;
          } else {
            funnel.otherBucket += 1;
          }
        }
        await intake(candidates, lane, spec.id);
        return true;
      }
      return false;
    }
    if (lane === 'era-playlists') {
      const covered = [...new Set(ranges.flatMap((range) => decades(range.from, range.to)))];
      for (const decade of covered) {
        stepKey = `era-playlists:${decade} ${genreWords(genre)}`;
        if (done(stepKey)) {
          continue;
        }
        const lists = (await services.deezer.searchPlaylists(`${decade} ${genreWords(genre)}`))
          .filter((list) => list.nb_tracks >= MIN_PLAYLIST_TRACKS)
          .slice(0, PLAYLISTS_PER_QUERY);
        for (const list of lists) {
          tracks.push(...(await services.deezer.playlistTracks(list.id)));
        }
        ran = true;
        break;
      }
    } else if (lane === 'one-step-out') {
      const banked = bankEntries(db)
        .filter(
          (entry) =>
            entry.aim === spec.id ||
            spec.genres.includes(candidateBucket(entry.candidate, config.vocabulary) ?? ''),
        )
        .filter((entry) => bucket.label === 'all' || inRanges(yearOf(entry.candidate), ranges))
        .reverse()
        .map((entry) => entry.candidate.artist);
      const seeds = [...new Set([...banked, ...(await seedsOf(genre))])];
      for (const seed of seeds) {
        stepKey = `one-step-out:${normalizeName(seed)}`;
        if (done(stepKey)) {
          continue;
        }
        tracks = await oneStepOut(seed, isKnown);
        ran = true;
        break;
      }
    } else if (lane === 'genre-radio') {
      stepKey = `genre-radio:${genre}`;
      if (!done(stepKey)) {
        const found = await deezerGenreLane({
          ...enrichNow(),
          deezer: services.deezer,
          seeds: (await seedsOf(genre)).slice(0, STEP_SEEDS),
          isKnown,
          source: `bank-genre-radio`,
        });
        mark(stepKey);
        return Boolean(await intake(found, lane, spec.id)) || true;
      }
    } else if (lane === 'ai-propose') {
      if (!config.aiPropose.enabled) {
        return false;
      }
      stepKey = `ai-propose:${spec.id}:${bucket.label}`;
      if (done(stepKey)) {
        return false;
      }
      const names = await proposeArtists(
        db,
        deps.reviewClient ?? new Anthropic(),
        {
          model: config.aiReview.model,
          webSearch: config.aiReview.webSearch && config.aiReview.maxSearches > 0,
          maxSearches: config.aiReview.maxSearches,
          effort: config.aiReview.effort,
          count: config.aiPropose.artists,
        },
        {
          playlist: spec.name,
          genres: spec.genres,
          era: era
            ? eraLabel(era)
            : bucket.label === 'rest'
              ? ranges.map((range) => eraLabel(range)).join(', ')
              : null,
          brief: spec.brief ?? null,
          taste: tasteProfile(db, [], []),
          exclude: [...new Set(bankEntries(db).map((entry) => entry.candidate.artist))].slice(
            0,
            200,
          ),
        },
      );
      mark(stepKey);
      const verified = new Set<string>();
      for (const name of names) {
        const artist = (await services.deezer.searchArtist(name)).find(
          (entry) => normalizeName(entry.name) === normalizeName(name),
        );
        if (!artist || isKnown(artist.name)) {
          continue;
        }
        const top = await services.deezer.artistTop(artist.id, TRACKS_PER_ARTIST);
        const found = await enrichDeezerTracks(top, enrichNow(), 'bank-ai-propose');
        if ((await intake(found, lane, spec.id)) > 0) {
          verified.add(artist.name);
        }
      }
      stats.proposed = {
        artists: (stats.proposed?.artists ?? 0) + names.length,
        verified: (stats.proposed?.verified ?? 0) + verified.size,
      };
      log.info('AI proposals checked', {
        bucket: `${spec.name} ${bucket.label}`,
        proposed: names.length,
        verified: verified.size,
      });
      return true;
    }
    if (!ran) {
      return false;
    }
    mark(stepKey);
    const found = await enrichDeezerTracks(dedupe(tracks), enrichNow(), `bank-${lane}`);
    await intake(found, lane, spec.id);
    return true;
  };

  /**
   * The Last.fm lane's steps for a bucket, in order, each remembered once it ran: similar
   * tracks of the listener's top songs in the bucket's genres (in its years, for an era),
   * then the top tracks of artists similar to their top artists in those genres, then of the
   * top artists of the genres' tags (their most common fine genres there, then the genre
   * definition's plain tags), a page at a time.
   */
  const lastfmPlan = async (
    bucket: Bucket,
  ): Promise<Array<{ key: string; run: () => Promise<LastfmTrack[]> }>> => {
    const lastfm = services.lastfm as LastfmClient;
    const { spec } = bucket;
    const listener = await listenerGenres(spec.genres[0] as string);
    const aimed = bucket.label !== 'all';
    const songs = spec.genres
      .flatMap((genre) => listener?.songSeeds?.get(genre) ?? [])
      .filter((song) => !aimed || inRanges(song.year, bucket.ranges))
      .slice(0, LASTFM_SONG_SEEDS);
    const artists = spec.genres
      .flatMap((genre) => listener?.seeds.get(genre) ?? [])
      .map((seed) => seed.name)
      .slice(0, LASTFM_ARTIST_SEEDS);
    const tags = [
      ...new Set(
        spec.genres.flatMap((genre) => [
          ...(listener?.fineTags.get(genre) ?? []),
          ...(config.vocabulary.byName(genre)?.tags ?? []).filter((tag) => !tag.startsWith('/')),
        ]),
      ),
    ].slice(0, LASTFM_TAGS);
    return [
      ...songs.map((song) => ({
        key: `lastfm:track:${matchKey(song.artist, song.title)}`,
        run: () => lastfm.similarTracks(song.artist, song.title, LASTFM_SIMILAR_TRACKS),
      })),
      ...artists.map((name) => ({
        key: `lastfm:artist:${normalizeName(name)}`,
        run: async () =>
          topTracksOf(
            (await lastfm.similarArtists(name, LASTFM_SIMILAR_ARTISTS)).map((entry) => entry.name),
          ),
      })),
      ...tags.flatMap((tag) =>
        Array.from({ length: LASTFM_TAG_PAGES }, (_, index) => ({
          key: `lastfm:tag:${tag}:${index + 1}`,
          run: async () =>
            topTracksOf((await lastfm.tagTopArtists(tag, index + 1)).map((entry) => entry.name)),
        })),
      ),
    ];
  };

  /** Whether the Last.fm lane keeps an artist: not one they know (SD_LASTFM_SKIP_KNOWN). */
  const lastfmArtistOk = (name: string) => !config.lastfm.skipKnown || !isKnown(name);

  /** The top tracks of the first artists in `names` the lane keeps and the bank lacks. */
  const topTracksOf = async (
    names: string[],
    keep: (name: string) => boolean = lastfmArtistOk,
  ): Promise<LastfmTrack[]> => {
    const banked = new Set(bankEntries(db).map((entry) => normalizeName(entry.candidate.artist)));
    const follow = names
      .filter((name) => keep(name) && !banked.has(normalizeName(name)))
      .slice(0, LASTFM_ARTISTS_FOLLOWED);
    const out: LastfmTrack[] = [];
    for (const name of follow) {
      out.push(
        ...(await (services.lastfm as LastfmClient).artistTopTracks(name, LASTFM_TOP_TRACKS)),
      );
    }
    return out;
  };

  /**
   * The Last.fm songs worth looking up: by an artist the lane keeps, not over
   * SD_LASTFM_MAX_PLAYCOUNT plays, not a version, not already banked, heard, blocked or
   * offered; at most `LASTFM_PER_ARTIST` per artist and `LASTFM_STEP_SONGS` in all.
   */
  const pickLastfm = (
    tracks: LastfmTrack[],
    funnel: LastfmFunnel,
    keep: (name: string) => boolean = lastfmArtistOk,
  ): LastfmTrack[] => {
    const worth = worthNow();
    const max = config.lastfm.maxPlaycount;
    const perArtist = new Map<string, number>();
    const seen = new Set<string>();
    const out: LastfmTrack[] = [];
    for (const track of tracks) {
      const key = matchKey(track.artist, track.name);
      const artist = normalizeName(track.artist);
      if (!keep(track.artist)) {
        funnel.known += 1;
      } else if (max > 0 && (track.playcount ?? 0) > max) {
        funnel.popular += 1;
      } else if (
        seen.has(key) ||
        !worth({ id: 0, title: track.name, artist: { id: 0, name: track.artist } })
      ) {
        funnel.have += 1;
      } else if (
        (perArtist.get(artist) ?? 0) >= LASTFM_PER_ARTIST ||
        out.length >= LASTFM_STEP_SONGS
      ) {
        funnel.limit += 1;
      } else {
        seen.add(key);
        perArtist.set(artist, (perArtist.get(artist) ?? 0) + 1);
        out.push(track);
      }
    }
    return out;
  };

  /** Each song's Deezer track (one search; the result carries the ISRC), when Deezer has it. */
  const onDeezer = async (tracks: LastfmTrack[]): Promise<DeezerTrack[]> => {
    const lead = (name: string) => matchKey(name, '').split('|')[0] ?? '';
    const out: DeezerTrack[] = [];
    for (const track of tracks) {
      const hit = (await services.deezer.search(track.artist, track.name)).find(
        (entry) => lead(entry.artist?.name ?? '') === lead(track.artist),
      );
      if (hit) {
        out.push(hit);
      }
    }
    return out;
  };

  const oneStepOut = async (
    seed: string,
    known: (name: string) => boolean,
  ): Promise<DeezerTrack[]> => {
    const artist = (await services.deezer.searchArtist(seed)).find(
      (entry) => normalizeName(entry.name) === normalizeName(seed),
    );
    if (!artist) {
      return [];
    }
    const first = (await services.deezer.relatedArtists(artist.id)).slice(0, FIRST_STEP);
    const skip = new Set([artist.id, ...first.map((entry) => entry.id)]);
    const second = new Map<number, DeezerArtist>();
    for (const near of first) {
      for (const far of await services.deezer.relatedArtists(near.id)) {
        if (!skip.has(far.id) && !known(far.name)) {
          second.set(far.id, far);
        }
      }
    }
    // An artist already banked adds nothing to the stock's artist count: no top tracks for it.
    const bankedArtists = new Set(
      bankEntries(db).map((entry) => normalizeName(entry.candidate.artist)),
    );
    const lesser = [...second.values()]
      .filter((far) => !bankedArtists.has(normalizeName(far.name)))
      .sort((a, b) => (a.nb_fan ?? 0) - (b.nb_fan ?? 0))
      .slice(0, SECOND_STEP);
    const out: DeezerTrack[] = [];
    for (const far of lesser) {
      out.push(...(await services.deezer.artistTop(far.id, TRACKS_PER_ARTIST)));
    }
    return out;
  };

  /**
   * A seeded playlist's seeds: its `seeded.artists`, then, with `seeded.library`, the library
   * artists in its genres the last refresh found (see refresh.ts) whose career passes the
   * rule (`seeded.startedBy`): settled by a library song from that year or before, else by
   * `startedTooLate` (Deezer, confirmed by MusicBrainz). Worked out once a run.
   */
  const seedLists = new Map<string, Promise<string[]>>();
  const seedsFor = (spec: GenreSpec): Promise<string[]> => {
    const known = seedLists.get(spec.id);
    if (known) {
      return known;
    }
    const list = (async () => {
      const named = spec.seeded?.artists ?? [];
      const library = spec.seeded?.library
        ? (readCache<LibrarySeed[]>(db, `seeded-library:${spec.id}`, Infinity, now()) ?? [])
        : [];
      const startedBy = spec.seeded?.startedBy ?? null;
      const kept: string[] = [];
      for (const seed of library) {
        if (startedBy === null || (seed.earliestYear !== null && seed.earliestYear <= startedBy)) {
          kept.push(seed.name);
          continue;
        }
        if (
          await startedTooLate(spec, startedBy, { name: seed.name, mbid: null }, 'library seed')
        ) {
          continue;
        }
        kept.push(seed.name);
      }
      return [...new Set([...named, ...kept])];
    })();
    seedLists.set(spec.id, list);
    return list;
  };

  /**
   * An artist's first release by name (career.ts), the Deezer artist found by exact name; null
   * when Deezer has no such artist, no dated album, or cannot be read. The answer by name is
   * kept for good, so the artist search is not repeated either.
   */
  const artistFirstRelease = async (name: string, artistId?: number): Promise<number | null> => {
    const key = `deezer-first-release-by-name:${normalizeName(name)}`;
    const cached = readCache<number | null>(db, key, Infinity, now());
    if (cached !== undefined) {
      return cached;
    }
    try {
      const id =
        artistId ??
        (await services.deezer.searchArtist(name)).find(
          (entry) => normalizeName(entry.name) === normalizeName(name),
        )?.id;
      const year = id === undefined ? null : await firstReleaseYear(db, services.deezer, id, now());
      writeCache(db, key, year, now());
      return year;
    } catch (error) {
      log.warn("an artist's first release could not be read; the artist is kept", {
        artist: name,
        error,
      });
      return null;
    }
  };

  /**
   * One step of a seeded playlist's lane, for one seed at a time; nothing is read from the
   * listener's taste, and the artists they know are not skipped. A seed's own songs come only
   * from `deep-cuts`: past its `DEEP_CUT_RANK` most played on Deezer.
   *
   *   lastfm        the top tracks of artists Last.fm finds similar to the seed, songs over
   *                 SD_LASTFM_MAX_PLAYCOUNT left out
   *   one-step-out  as for any playlist, from the seed
   *   genre-radio   the seed's Deezer radio
   *   deep-cuts     the seed's own songs past its most played
   */
  const seededStep = async (spec: GenreSpec, lane: Lane): Promise<boolean> => {
    const seeds = await seedsFor(spec);
    const seedNames = new Set(seeds.map(normalizeName));
    const isSeed = (name: string) => seedNames.has(normalizeName(name));
    const named = new Set((spec.seeded?.artists ?? []).map(normalizeName));
    const isNamedSeed = (name: string) => named.has(normalizeName(name));
    for (const seed of seeds) {
      const stepKey = `seeded:${spec.id}:${lane}:${normalizeName(seed)}`;
      if (done(stepKey)) {
        continue;
      }
      let tracks: DeezerTrack[] = [];
      if (lane === 'lastfm') {
        if (!services.lastfm) {
          return false;
        }
        const lastfm = services.lastfm;
        let found: LastfmTrack[] = [];
        try {
          const similar = await lastfm.similarArtists(seed, LASTFM_SIMILAR_ARTISTS);
          found = await topTracksOf(
            similar.map((entry) => entry.name),
            (name) => !isSeed(name),
          );
        } catch (error) {
          log.warn('Last.fm lane step failed', { step: stepKey, error });
        }
        const funnel = ((stats.lastfmFunnel ??= {}).seeded ??= emptyFunnel());
        funnel.steps += 1;
        funnel.returned += found.length;
        const picked = pickLastfm(found, funnel, (name) => !isSeed(name));
        tracks = await onDeezer(picked);
        funnel.notOnDeezer += picked.length - tracks.length;
      } else if (lane === 'one-step-out') {
        tracks = await oneStepOut(seed, isSeed);
      } else {
        const artist = (await services.deezer.searchArtist(seed)).find(
          (entry) => normalizeName(entry.name) === normalizeName(seed),
        );
        if (artist && lane === 'genre-radio') {
          tracks = await services.deezer.artistRadio(artist.id);
        } else if (artist && lane === 'deep-cuts') {
          const worth = worthNow();
          tracks = (await services.deezer.artistTop(artist.id, DEEP_CUT_DEPTH))
            .slice(DEEP_CUT_RANK)
            .filter((track) => normalizeName(track.artist?.name ?? '') === normalizeName(seed))
            .filter(worth)
            .slice(0, TRACKS_PER_ARTIST);
        }
      }
      mark(stepKey);
      if (lane !== 'deep-cuts') {
        tracks = tracks.filter((track) => !isSeed(track.artist?.name ?? ''));
      }
      const found = await enrichDeezerTracks(dedupe(tracks), enrichNow(), `bank-${lane}`);
      await intake(await careerRule(spec, found, tracks, isNamedSeed), lane, spec.id);
      return true;
    }
    return false;
  };

  /**
   * Whether the career rule leaves an artist out (career.ts): Deezer's earliest album is after
   * `startedBy`, and MusicBrainz confirms the start is after it too. When MusicBrainz cannot
   * place the artist (no match, namesakes, no dates) or cannot be read, the artist is kept; a
   * failed read is not remembered, so a later run asks again. Logs every artist left out, and
   * every one MusicBrainz kept against Deezer's year.
   */
  const startedTooLate = async (
    spec: GenreSpec,
    startedBy: number,
    artist: { name: string; mbid: string | null },
    what: 'artist' | 'library seed',
    deezerId?: number,
  ): Promise<boolean> => {
    const deezer = await artistFirstRelease(artist.name, deezerId);
    if (deezer === null || deezer <= startedBy) {
      return false;
    }
    let musicbrainz: number | null;
    try {
      musicbrainz = await timed('musicbrainz', () =>
        musicBrainzStart(db, services.mb, artist, now()),
      );
    } catch (error) {
      log.warn("MusicBrainz could not confirm an artist's start; the artist is kept", {
        artist: artist.name,
        error,
      });
      return false;
    }
    if (musicbrainz === null || musicbrainz <= startedBy) {
      log.info('career rule: MusicBrainz dates the artist earlier than Deezer; kept', {
        playlist: spec.name,
        artist: artist.name,
        deezer,
        musicbrainz: musicbrainz ?? 'unknown',
        startedBy,
      });
      return false;
    }
    log.info(
      what === 'artist'
        ? 'career rule: artist left out of a seeded playlist'
        : 'career rule: library artist not used as a seed',
      { playlist: spec.name, artist: artist.name, deezer, musicbrainz, startedBy },
    );
    recordCareerExcluded(db, spec.id, artist.name, { deezer, musicbrainz }, now());
    return true;
  };

  /**
   * The MusicBrainz artist of a lane's songs by one artist: from the recording each was
   * matched to by its ISRC, when that recording credits a single artist; null otherwise.
   */
  const artistMbidOf = (candidates: Candidate[]): string | null => {
    for (const candidate of candidates) {
      for (const isrc of candidate.isrcs) {
        const recording = isrcSeen
          .get(isrc)
          ?.find((entry) => entry.mbid === candidate.recordingMbid);
        if (recording?.artistMbids?.length === 1) {
          return recording.artistMbids[0] as string;
        }
      }
    }
    return null;
  };

  /**
   * Leaves out the artists whose career started after the seeded playlist's
   * `seeded.startedBy`, the named seeds (`seeded.artists`) exempt. An artist with a song found
   * from that year or before needs no lookup; the rest go to `startedTooLate`.
   */
  const careerRule = async (
    spec: GenreSpec,
    found: Candidate[],
    tracks: DeezerTrack[],
    exempt: (name: string) => boolean,
  ): Promise<Candidate[]> => {
    const startedBy = spec.seeded?.startedBy ?? null;
    if (startedBy === null) {
      return found;
    }
    const byArtist = new Map<string, Candidate[]>();
    for (const candidate of found) {
      const key = normalizeName(candidate.artist);
      byArtist.set(key, [...(byArtist.get(key) ?? []), candidate]);
    }
    const ids = new Map(
      tracks.flatMap((track) =>
        track.artist ? [[normalizeName(track.artist.name), track.artist.id] as const] : [],
      ),
    );
    const out: Candidate[] = [];
    for (const [key, candidates] of byArtist) {
      const name = (candidates[0] as Candidate).artist;
      const early = candidates.some((candidate) => {
        const year = yearOf(candidate);
        return year !== null && year <= startedBy;
      });
      if (exempt(name) || early) {
        out.push(...candidates);
        continue;
      }
      const artist = { name, mbid: artistMbidOf(candidates) };
      if (await startedTooLate(spec, startedBy, artist, 'artist', ids.get(key))) {
        continue;
      }
      out.push(...candidates);
    }
    return out;
  };

  // Rounds: each round gives every bucket under target one lane step, the emptiest against
  // its target first, so no bucket can spend the whole budget while others wait. A lane whose
  // last `STALL_STEPS` steps for a bucket each banked songs and none of them raised that
  // bucket's stock (they all landed in other buckets) is set aside for it until the next run,
  // and the bucket moves on to its next lane. A step that found nothing does not count: the
  // lane's next step (another decade, another seed) may still find something.
  const setAside = new Map<string, Set<Lane>>();
  const stalls = new Map<string, number>();
  const keyOf = (row: Pick<BankBucket, 'playlistId' | 'era'>) => `${row.playlistId}|${row.era}`;
  const stockOf = (key: string) =>
    bankStock(db, config).find((row) => keyOf(row) === key)?.artists ?? 0;

  // Banked songs not yet dated by their first release (banked before the dating, by a run
  // that stopped first, or whose lookup failed), up to `REDATE_PER_RUN`, those with a
  // preview first.
  const undated = bankEntries(db)
    .filter(
      (entry) =>
        readCache<boolean>(db, `first-release-dated:${entry.key}`, Infinity, now()) !== true,
    )
    .sort((a, b) => Number(b.preview === 'ok') - Number(a.preview === 'ok'))
    .slice(0, REDATE_PER_RUN);
  for (let index = 0; index < undated.length && used() < options.budget; index += 40) {
    options.signal?.throwIfAborted();
    const batch = undated.slice(index, index + 40);
    const candidates = batch.map((entry) => ({ ...entry.candidate }));
    const moved = new Set(await dateFirstReleases(candidates));
    batch.forEach((entry, position) => {
      const candidate = candidates[position] as Candidate;
      if (moved.has(candidate)) {
        bankSetFirstRelease(db, entry.key, candidate.firstReleaseYear as number, candidate.year);
      }
    });
  }

  rounds: for (;;) {
    const round = bankStock(db, config)
      .filter(
        (row) =>
          row.target > 0 &&
          row.artists < row.target &&
          (setAside.get(keyOf(row))?.size ?? 0) <
            lanesFor(services, specs.find((spec) => spec.id === row.playlistId) as GenreSpec)
              .length,
      )
      .sort((a, b) => a.artists / a.target - b.artists / b.target);
    if (round.length === 0) {
      stats.stoppedBy = bankStock(db, config).some((row) => row.artists < row.target)
        ? 'lanes spent'
        : 'targets met';
      break;
    }
    for (const next of round) {
      options.signal?.throwIfAborted();
      if (used() >= options.budget) {
        stats.stoppedBy = 'budget';
        break rounds;
      }
      const key = keyOf(next);
      const stockBefore = stockOf(key);
      if (stockBefore >= next.target) {
        continue;
      }
      const spec = specs.find((entry) => entry.id === next.playlistId) as GenreSpec;
      const era = (spec.eras ?? []).find((entry) => eraLabel(entry) === next.era) ?? null;
      const ranges = era
        ? [era]
        : next.era === 'rest'
          ? restYears(spec, config.genrePlaylists, config.vocabulary)
          : [spec.years ?? { from: null, to: null }];
      const bucket: Bucket = { spec, era, label: next.era, ranges };
      const aside = setAside.get(key) ?? new Set<Lane>();
      setAside.set(key, aside);
      for (const lane of lanesFor(services, spec)) {
        if (aside.has(lane)) {
          continue;
        }
        const t0 = now();
        const r0 = counters();
        const sizeBefore = bankEntries(db).length;
        const tracksBefore = stats.previews.found + stats.previews.missed;
        if (!(await step(bucket, lane))) {
          aside.add(lane);
          continue;
        }
        const entry = (stats.lanes[lane] ??= emptyLaneStats());
        const banked = bankEntries(db).length - sizeBefore;
        entry.steps += 1;
        entry.banked += banked;
        entry.tracks += stats.previews.found + stats.previews.missed - tracksBefore;
        const r1 = counters();
        for (const service of SERVICES) {
          entry.byService[service] += r1[service] - r0[service];
          entry.requests += r1[service] - r0[service];
        }
        entry.ms += now() - t0;
        const stall = `${key}|${lane}`;
        if (stockOf(key) > stockBefore) {
          stalls.delete(stall);
        } else if (banked > 0) {
          const count = (stalls.get(stall) ?? 0) + 1;
          stalls.set(stall, count);
          if (count >= STALL_STEPS) {
            aside.add(lane);
            log.info('lane set aside for a bucket: steps added nothing to it', {
              bucket: `${spec.name} ${next.era}`,
              lane,
              steps: count,
            });
          }
        }
        break;
      }
    }
  }

  // Scores and energies for what is banked and not yet scored.
  if (config.aiReview.enabled) {
    stats.scored = await scoreBank(deps);
  }
  const after = bankStock(db, config);
  stats.buckets = after.map((row) => ({
    playlist: row.playlist,
    era: row.era,
    target: row.target,
    before:
      before.find((entry) => entry.playlistId === row.playlistId && entry.era === row.era)
        ?.artists ?? 0,
    after: row.artists,
  }));
  const current = counters();
  for (const service of SERVICES) {
    stats.requests[service] = current[service] - start[service];
  }
  stats.durationMs = now() - startedAt;
  stats.calls = {
    deezer: since(services.deezer.requestsByCall ?? {}, callsAtStart.deezer),
    lastfm: since(services.lastfm?.requestsByCall ?? {}, callsAtStart.lastfm),
  };
  log.info('replenished', {
    stoppedBy: stats.stoppedBy,
    seconds: Math.round(stats.durationMs / 1000),
    requests: used(),
    musicbrainzSeconds: Math.round(stats.waitMs.musicbrainz / 1000),
    listenbrainzSeconds: Math.round(stats.waitMs.listenbrainz / 1000),
    previewSeconds: Math.round(stats.waitMs.previews / 1000),
    previews: `${stats.previews.found} found, ${stats.previews.missed} missed`,
    firstReleases: `${stats.firstRelease.dated} dated, ${stats.firstRelease.moved} earlier`,
    scored: stats.scored,
  });
  for (const [lane, entry] of Object.entries(stats.lanes)) {
    log.info('bank lane', {
      lane,
      steps: entry.steps,
      banked: entry.banked,
      requests: entry.requests,
      perBanked: entry.banked > 0 ? Math.round((entry.requests / entry.banked) * 10) / 10 : null,
      seconds: Math.round(entry.ms / 1000),
      ...entry.byService,
    });
  }
  for (const row of stats.buckets) {
    log.info('bank bucket', {
      playlist: row.playlist,
      era: row.era,
      artists: `${row.before} -> ${row.after} of ${row.target}`,
    });
  }
  return stats;
}

/** Counts in `now` less those in `then`, leaving out zeros. */
function since(now: Record<string, number>, then: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(now)
      .map(([key, value]) => [key, value - (then[key] ?? 0)] as const)
      .filter(([, value]) => value > 0),
  );
}

function dedupe(tracks: DeezerTrack[]): DeezerTrack[] {
  return [...new Map(tracks.map((track) => [track.id, track])).values()];
}

/**
 * Scores banked candidates that have no verdict for the playlist their genre resolves to under
 * the current rules: one review request (ai-review.ts) for at most `SCORE_BATCH`. A verdict
 * that names another genre is kept as a move, which the build honours the next time the
 * candidate is drafted. Returns how many were sent.
 */
async function scoreBank(deps: ReplenishDeps): Promise<number> {
  const { db, config, services } = deps;
  const client = deps.reviewClient ?? new Anthropic();
  const reviewer = new AiReviewer(
    db,
    client,
    { ...config.aiReview, webSearch: config.aiReview.webSearch && config.aiReview.maxSearches > 0 },
    config.vocabulary,
  );
  const playlists = listenerPlaylists(config, []);
  const hash = reviewer.rulesHashFor(playlists);
  const heard = loadHeard(db);
  const blocked = blockedKeys(db);
  const offered = offeredKeys(db, config.offerWindowDays, Date.now());
  const drafts: ReviewDraft[] = [];
  for (const entry of bankEntries(db)) {
    if (
      drafts.length >= SCORE_BATCH ||
      entry.preview !== 'ok' ||
      !usableEntry(entry, config, heard, blocked, offered)
    ) {
      continue;
    }
    const bucket = candidateBucket(entry.candidate, config.vocabulary);
    const spec = genreSpecs(config).find(
      (each) =>
        countsFor(each, entry.aim, config) && bucket !== null && each.genres.includes(bucket),
    );
    if (!spec || reviewer.cachedFit(entry.candidate, spec.id, hash) !== null) {
      continue;
    }
    const track = await services.resolver.resolve(entry.candidate);
    if (!track) {
      continue;
    }
    drafts.push({
      trackId: track.id,
      playlist: {
        id: spec.id,
        name: spec.name,
        genres: spec.genres,
        years: spec.years,
        ...(spec.eras ? { eras: spec.eras } : {}),
        ...(spec.brief ? { brief: spec.brief } : {}),
      },
      bucket: bucket as string,
      track: { ...track, bucket },
      candidate: entry.candidate,
      years: candidateYears(entry.candidate, [track.year]),
    });
  }
  if (drafts.length === 0) {
    return 0;
  }
  await reviewer.review(drafts, playlists);
  if (config.aiEnergyOrder) {
    await new AiEnergy(db, client, { model: config.aiReview.model }).energies(
      drafts.map((draft) => draft.track),
    );
  }
  log.info('bank scored', {
    sent: reviewer.stats.sent,
    received: reviewer.stats.received,
    problem: reviewer.stats.problem,
  });
  return reviewer.stats.sent;
}

/**
 * Replenishes under the refresh lock, for the command and the daily schedule. Throws
 * `RefreshBusyError` while a refresh (or another replenish) holds the lock.
 */
export async function runReplenish(
  deps: ReplenishDeps,
  budget = deps.config.bank.budget,
): Promise<ReplenishStats> {
  const owner = lockOwner(processIdentity());
  if (!tryLock(deps.db, LOCK, owner, LOCK_TTL_MS, lockHolderDead)) {
    throw new RefreshBusyError(
      'a refresh or replenish is running',
      heldLock(deps.db)?.expiresAt ?? Date.now(),
    );
  }
  const controller = new AbortController();
  const renew = setInterval(() => renewLock(deps.db, owner, controller), 30_000);
  renew.unref();
  try {
    return await replenish(deps, { budget, signal: controller.signal });
  } finally {
    clearInterval(renew);
    releaseLock(deps.db, LOCK, owner);
  }
}

/** Whether a bucket is under target, so a refresh replenishes first. */
export function bankShort(db: Db, config: Config): boolean {
  return bankStock(db, config).some((row) => row.target > 0 && row.artists < row.target);
}
