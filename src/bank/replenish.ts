/**
 * The replenisher: keeps the candidate bank (store.ts) stocked for every genre playlist and
 * era, apart from the playlist build. It runs by hand (`node dist/cli.js replenish`), each
 * day at SD_BANK_HOUR, and at the start of a refresh when a bucket is under its target
 * (SD_BANK_BEFORE_REFRESH). It never runs beside a refresh: both take the refresh lock.
 *
 * A bucket is a genre playlist's era (or the whole playlist when it has no eras). Its stock is
 * the distinct artists among banked candidates in the playlist's genres and the era's years
 * that are unheard, not blocked, not offered before and not flagged, and whose preview was not
 * found missing; its target is `DEPTH_TARGET` (3) artists per place. The library is not read
 * here, so an owned candidate counts until the next refresh removes it.
 *
 * The run goes in rounds: each round gives every bucket under its target one lane step, the
 * emptiest against its target first, so one bucket cannot spend the budget while others wait,
 * and a bucket at its target draws no more steps. It ends when every bucket meets its target,
 * the request budget (SD_BANK_BUDGET, counted over Deezer, MusicBrainz, ListenBrainz and
 * iTunes) is spent, or no lane has anything left for the buckets still short. The budget is
 * checked between lane steps and between preview lookups, so a run can pass it by the
 * requests of one step. A lane step banks whatever fits any playlist, so a step for one bucket
 * can fill others; a lane whose last `STALL_STEPS` steps for a bucket banked songs and none of
 * them for that bucket is set aside for it until the next run, and the bucket tries its next
 * lane. Lanes, in the order a bucket tries them:
 *
 *   era-playlists  Deezer playlists titled for a decade and the genre ("70s hard rock"),
 *                  read for each decade the era covers: the lane that aims at an era.
 *   one-step-out   artists Deezer relates to the artists Deezer relates to the bucket's
 *                  artists (banked ones first, else the listener's top artists in the genre),
 *                  least-followed first: past the genre's leaders to lesser-known acts.
 *   genre-radio    the Deezer genre lane (deezer-genre.ts): radio of the listener's top
 *                  artists in the genre and their related artists new to him.
 *   ai-propose     with SD_AI_PROPOSE on, artists Claude proposes for the bucket
 *                  (ai-propose.ts), each checked as the others are.
 *
 * Every track a lane finds goes through `enrichDeezerTracks`: an ISRC matched to a
 * MusicBrainz recording of the same artist gives its genre tags and first-release year, so
 * the genre rules can place it; a track that cannot be matched is never banked. Tracks that
 * cannot add stock (a version, a known artist, a song already banked, heard, blocked or
 * offered) are dropped before any lookup. A candidate in the genres of any genre playlist is
 * banked (aimed at the bucket that asked), then its preview is looked up once, while a bucket
 * it lands in is under its target; past that it is banked without one. With SD_AI_REVIEW on, banked candidates without a fit for the
 * playlist their genre resolves to are scored in one review request (ai-review.ts), so the
 * build can pick by fit with no request of its own; with SD_AI_ENERGY_ORDER on, their energy
 * is rated too.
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
  type BucketStock,
  type Era,
  type GenrePlaylistSpec,
  type ReviewDraft,
} from '../discovery/build.ts';
import {
  candidateBucket,
  candidateKey,
  candidateYears,
  type Candidate,
} from '../discovery/candidates.ts';
import { deezerGenreLane, enrichDeezerTracks } from '../discovery/deezer-genre.ts';
import { readCache, writeCache } from '../discovery/earlier-releases.ts';
import { hasExcludedGenre } from '../discovery/genre.ts';
import { userGenres, type UserGenres } from '../discovery/genres.ts';
import { matchKey, normalizeName } from '../discovery/normalize.ts';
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
import { countedArtistNames, isHeard, loadHeard } from '../sources/listen-index.ts';
import { bankAdd, bankEntries, bankSetPreview, type BankEntry } from './store.ts';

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
/** Banked candidates scored per run at most. */
const SCORE_BATCH = 300;
/** The refresh lock (refresh.ts): a replenish never runs beside a refresh. */
const LOCK = 'refresh';
const LOCK_TTL_MS = 2 * 60 * 1000;

/** Lane steps in a row that add nothing to the bucket before that lane is set aside for it. */
export const STALL_STEPS = 3;

type GenreSpec = Extract<GenrePlaylistSpec, { kind: 'genre' }>;
export type Lane = 'era-playlists' | 'one-step-out' | 'genre-radio' | 'ai-propose';
const LANES: Lane[] = ['era-playlists', 'one-step-out', 'genre-radio', 'ai-propose'];

/** The lanes a bucket tries, in order. */
function lanesFor(config: Config): Lane[] {
  void config;
  return LANES;
}

const SERVICES = ['deezer', 'musicbrainz', 'listenbrainz', 'itunes'] as const;
type Service = (typeof SERVICES)[number];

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

function emptyLaneStats(): LaneStats {
  return {
    steps: 0,
    tracks: 0,
    banked: 0,
    requests: 0,
    byService: { deezer: 0, musicbrainz: 0, listenbrainz: 0, itunes: 0 },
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
  requests: { deezer: number; musicbrainz: number; listenbrainz: number; itunes: number };
  /** Why it stopped: every bucket at target, the budget spent, or the lanes spent. */
  stoppedBy: 'targets met' | 'budget' | 'lanes spent';
  buckets: Array<{ playlist: string; era: string; target: number; before: number; after: number }>;
  /** Per lane: steps run, tracks found, candidates banked, outside requests and time. */
  lanes: Record<string, LaneStats>;
  previews: { found: number; missed: number };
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

/** The year the genre rules and eras use for a candidate: the first release, else the earliest seen. */
function yearOf(candidate: Candidate): number | null {
  const years = candidateYears(candidate);
  return years.confirmed ?? years.bound;
}

function inYears(year: number | null, years: GenreSpec['years']): boolean {
  return !years || inEra(year, { from: years.from, to: years.to });
}

/** The buckets (`playlistId|era`) a candidate counts in, as `bankStock` sorts it. */
function bucketKeysOf(candidate: Candidate, config: Config): string[] {
  const bucket = candidateBucket(candidate, config.vocabulary);
  const year = yearOf(candidate);
  return genreSpecs(config)
    .filter((spec) => bucket !== null && spec.genres.includes(bucket) && inYears(year, spec.years))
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
      .map((entry) => entry.candidate)
      .filter(
        (candidate) =>
          spec.genres.includes(candidateBucket(candidate, config.vocabulary) ?? '') &&
          inYears(yearOf(candidate), spec.years),
      );
    return bucketStock(spec, members, yearOf).map((row) => ({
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
}

/** Replenishes the bank. The caller holds the refresh lock (see `runReplenish`). */
export async function replenish(
  deps: ReplenishDeps,
  options: { budget: number; signal?: AbortSignal; now?: () => number },
): Promise<ReplenishStats> {
  const { db, config, services } = deps;
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const counters = () => ({
    deezer: services.deezer.requestCount,
    musicbrainz: services.mb.requestCount,
    listenbrainz: services.lb.requestCount,
    itunes: services.itunes.requestCount,
  });
  const start = counters();
  const used = () => {
    const current = counters();
    return (
      current.deezer -
      start.deezer +
      current.musicbrainz -
      start.musicbrainz +
      current.listenbrainz -
      start.listenbrainz +
      current.itunes -
      start.itunes
    );
  };
  const specs = genreSpecs(config);
  const stats: ReplenishStats = {
    startedAt,
    durationMs: 0,
    budget: options.budget,
    requests: { deezer: 0, musicbrainz: 0, listenbrainz: 0, itunes: 0 },
    stoppedBy: 'targets met',
    buckets: [],
    lanes: {},
    previews: { found: 0, missed: 0 },
    scored: 0,
  };
  const before = bankStock(db, config);
  const heard = loadHeard(db);
  const isKnown = knownArtists(heard, countedArtistNames(db), null);
  const ctx: GatherContext = {
    lb: services.lb,
    mb: services.mb,
    user: config.listenbrainzUser ?? '',
    library: null,
    warnings: [],
    vocabulary: config.vocabulary,
  };
  let genres: UserGenres | null = null;
  const seedsOf = async (genre: string): Promise<string[]> => {
    if (!genres && config.listenbrainzUser) {
      try {
        genres = await userGenres(
          ctx,
          await services.lb.topArtists(config.listenbrainzUser, 'all_time', 40),
        );
      } catch (error) {
        log.warn('the listener genres could not be read; lanes go without his seeds', { error });
        genres = { ranked: [], seeds: new Map(), fineTags: new Map() };
      }
    }
    return (genres?.seeds.get(genre) ?? []).map((seed) => seed.name);
  };
  /**
   * Whether a track Deezer listed is worth a lookup: not a song already banked, heard, blocked
   * or offered before, not a version ("Live", "Remastered") the playlists leave out, and not by
   * an artist the listener knows. Judged on Deezer's artist and title, so a rejected track
   * costs no request.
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
        !isKnown(artist) &&
        !banked.has(key) &&
        !blocked.has(key) &&
        !offered.has(key) &&
        !isHeard(heard, { artist, title: track.title })
      );
    };
  };
  /** The enrichment for a lane step, its checks read as the bank stands now. */
  const enrichNow = () => ({
    deezer: services.deezer,
    recordingsByIsrc: (isrcs: string[]) => services.mb.recordingsByIsrc(isrcs),
    recordingMetadata: (mbids: string[]) => services.lb.recordingMetadata(mbids),
    worth: worthNow(),
  });
  const done = (key: string) =>
    readCache<boolean>(db, `bank-lane:${key}`, LANE_DAYS, now()) === true;
  const mark = (key: string) => writeCache(db, `bank-lane:${key}`, true, now());

  const bucketKeys = (candidate: Candidate) => bucketKeysOf(candidate, config);
  /** Banks what a lane found: candidates in some genre playlist's genres and years. */
  const intake = async (found: Candidate[], lane: Lane, aim: string): Promise<number> => {
    const blocked = blockedKeys(db);
    const offered = offeredKeys(db, config.offerWindowDays, now());
    const fit = found.filter((candidate) => {
      if (hasExcludedGenre(candidate.tags) || isHeard(heard, candidate)) {
        return false;
      }
      const key = candidateKey(candidate);
      if (blocked.has(key) || offered.has(key)) {
        return false;
      }
      const bucket = candidateBucket(candidate, config.vocabulary);
      return specs.some(
        (spec) =>
          bucket !== null && spec.genres.includes(bucket) && inYears(yearOf(candidate), spec.years),
      );
    });
    const known = new Set(bankEntries(db).map((entry) => entry.key));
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
    await services.resolver.prefetch(fresh);
    for (const candidate of fresh) {
      if (used() >= options.budget) {
        break;
      }
      const keys = bucketKeys(candidate);
      if (!keys.some((key) => (room.get(key) ?? 0) > 0)) {
        continue;
      }
      const track = await services.resolver.resolve(candidate);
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
    const { spec, era } = bucket;
    const genre = spec.genres[0] as string;
    const from = era?.from ?? spec.years?.from ?? null;
    const to = era?.to ?? spec.years?.to ?? null;
    let tracks: DeezerTrack[] = [];
    let ran = false;
    let stepKey = '';
    if (lane === 'era-playlists') {
      for (const decade of decades(from, to)) {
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
        .filter((entry) => !era || inEra(yearOf(entry.candidate), era))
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
          era: era ? eraLabel(era) : null,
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
  const lanes = lanesFor(config);
  rounds: for (;;) {
    const round = bankStock(db, config)
      .filter(
        (row) =>
          row.target > 0 &&
          row.artists < row.target &&
          (setAside.get(keyOf(row))?.size ?? 0) < lanes.length,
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
      const bucket: Bucket = { spec, era, label: next.era };
      const aside = setAside.get(key) ?? new Set<Lane>();
      setAside.set(key, aside);
      for (const lane of lanes) {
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
  stats.requests = {
    deezer: current.deezer - start.deezer,
    musicbrainz: current.musicbrainz - start.musicbrainz,
    listenbrainz: current.listenbrainz - start.listenbrainz,
    itunes: current.itunes - start.itunes,
  };
  stats.durationMs = now() - startedAt;
  log.info('replenished', {
    stoppedBy: stats.stoppedBy,
    seconds: Math.round(stats.durationMs / 1000),
    requests: used(),
    previews: `${stats.previews.found} found, ${stats.previews.missed} missed`,
    scored: stats.scored,
  });
  for (const row of stats.buckets) {
    log.info('bank bucket', {
      playlist: row.playlist,
      era: row.era,
      artists: `${row.before} -> ${row.after} of ${row.target}`,
    });
  }
  return stats;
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
    const spec = genreSpecs(config).find((each) => bucket !== null && each.genres.includes(bucket));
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
