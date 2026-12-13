/**
 * Gathers track candidates from every discovery source.
 *
 * A plain async port of the Discover page orchestration in the feishin-plus fork: the same
 * sources, seeds and ordering, run once per refresh instead of as UI queries. Each source
 * fails on its own; a ListenBrainz outage in one lane costs that lane, not the refresh.
 *
 * Lanes, in interleave order (least derivative of the user's own listening first):
 *   recommendations     collaborative-filtering picks, hydrated with metadata
 *   weekly-jams, weekly-exploration, daily-jams, top-missed (two years)
 *   similar-recordings  labs similarity, seeded from five spread top recordings
 *   top-recordings      the user's own month (mostly removed later as heard)
 *   peer:<n>            what each of eight similar listeners played this month
 *   fresh-releases      a track from each new release, through MusicBrainz track lists
 *   similar-artists     top tracks of artists similar to spread top artists
 *   deezer-radio        Deezer artist radio of recent top artists (SD_DEEZER_LANE)
 *   deezer-related      top tracks of Deezer-related artists new to the user (SD_DEEZER_LANE)
 *   library-corners     top tracks of artists similar to neglected library artists
 *   related-bands       top tracks of other bands the members of top artists play in
 */
import { HttpError } from '../http.ts';
import { logger } from '../log.ts';
import type { ListenBrainzClient } from '../sources/listenbrainz.ts';
import type {
  LbArtistStat,
  LbFreshRelease,
  LbPlaylistSummary,
  LbRecordingMetadata,
  LbSimilarArtist,
} from '../sources/listenbrainz-types.ts';
import type { MusicBrainzClient } from '../sources/musicbrainz.ts';
import type { LibraryIndex } from '../sources/library.ts';
import {
  bySeed,
  fromMetadata,
  fromPlaylistTrack,
  candidateYears,
  fromPopularRecording,
  fromRecordingStat,
  fromSimilarRecording,
  isMbid,
  mergeSources,
  rankSimilar,
  spread,
  type Candidate,
} from './candidates.ts';
import { deezerLanes, type DeezerLaneClient } from './deezer-lane.ts';
import { decideBucket, hasExcludedGenre } from './genre.ts';
import type { Vocabulary } from './vocabulary.ts';
import { artistVariants, normalizeName } from './normalize.ts';

const log = logger('sources');

/**
 * How deep the lanes reach. Each value is what one request returns, so a deeper lane costs
 * metadata lookups (75 recordings a request) and nothing per extra track otherwise.
 */
export interface LaneDepth {
  /** Collaborative-filtering recommendations (ListenBrainz returns at most 1,000). */
  recommendations: number;
  /** Similar users whose month's top recordings are a lane each (ListenBrainz lists 25). */
  peers: number;
  /** Top recordings per similar user. */
  peerTracks: number;
  /** Recordings that seed the similar-recordings lane. */
  similaritySeeds: number;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/**
 * Lane depths for `slots` playlist places (Discover Weekly and the genre playlists). Most
 * candidates are dropped as already heard (about 70 percent of the pool for a listener with a
 * long history), so the pool is sized at several times the slots: recommendations 5 per slot,
 * a similar user per 10 slots taking a track per 2 slots, a similarity seed per 30. Each stays
 * between the depth used before (200, 8, 50, 5) and what the endpoint returns. Settings
 * override any value.
 */
export function laneDepth(slots: number, overrides: Partial<LaneDepth> = {}): LaneDepth {
  return {
    recommendations: overrides.recommendations ?? clamp(slots * 5, 200, 1000),
    peers: overrides.peers ?? clamp(Math.ceil(slots / 10), 8, 25),
    peerTracks: overrides.peerTracks ?? clamp(Math.ceil(slots / 2), 50, 200),
    similaritySeeds: overrides.similaritySeeds ?? clamp(Math.ceil(slots / 30), 5, 10),
  };
}
const MISSED_YEARS = 2;
const TOP_ARTIST_COUNT = 40;
const ARTIST_MBID_LOOKUP_COUNT = 1000;
const FRESH_RELEASE_COUNT = 10;
/** Artists expanded into tracks per artist lane, and tracks taken per artist. */
const ARTISTS_PER_LANE = 12;
const TRACKS_PER_ARTIST = 3;

export interface GatherContext {
  lb: ListenBrainzClient;
  /** The genre definitions; the shipped ones when not given. */
  vocabulary?: Vocabulary;
  /** How deep the lanes reach; when not given, the shallowest (`laneDepth(0)`). */
  depth?: LaneDepth;
  /**
   * First-release years of recordings, by MBID (null when not known), for `confirmYears`;
   * a refresh answers from its cache and MusicBrainz.
   */
  firstReleaseYears?: (mbids: string[]) => Promise<Map<string, number | null>>;
  /**
   * Whether a candidate's place hangs on its year beyond its genre: its genre has a playlist
   * with `years` or `eras`. Such a candidate without a first-release year is asked about too.
   */
  yearMatters?: (candidate: Candidate) => boolean;
  mb: MusicBrainzClient;
  user: string;
  library: LibraryIndex | null;
  warnings: string[];
  /**
   * An artist's best-known tracks from the preview store, used when ListenBrainz's popularity
   * endpoint is unavailable. The tracks it returns are already resolved and cached.
   */
  storeTopTracks?: (artist: string, limit: number, source: string) => Promise<Candidate[]>;
  /** Set once the popularity endpoint has refused an anonymous request; it is not asked again. */
  popularityRefused?: boolean;
  /**
   * The Deezer lanes' client, seeds (the user's most played artists lately, by normalized
   * name) and every artist name with a recent listen; absent when SD_DEEZER_LANE is off.
   */
  deezerLane?: { client: DeezerLaneClient; seeds: string[]; counted: Set<string> };
}

export interface Gathered {
  /** Every lane after hydration and the children's-music exclusion, merged round-robin. */
  merged: Candidate[];
  lanes: Record<string, number>;
  /** The user's Weekly Exploration, for the optional pass-through playlist. */
  exploration: Candidate[];
  /** All-time top artists, used to rank the user's genres. */
  topArtistsAllTime: LbArtistStat[];
  /** Artist name to MBID from the user's statistics, first (most played) wins. */
  artistMbidByName: Map<string, string>;
  /** The user's all-time artist statistics (up to 1,000), most played first. */
  artistStats: LbArtistStat[];
}

async function safe<T>(
  ctx: GatherContext,
  name: string,
  work: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const message = `${name} failed: ${(error as Error).message}`;
    ctx.warnings.push(message);
    log.warn(`${name} failed; continuing without it`, { error });
    return fallback;
  }
}

/** ListenBrainz returns generated playlists newest first, so the first match is the latest. */
function findLatest(playlists: LbPlaylistSummary[], prefix: string): string | null {
  const entry = playlists.find((summary) => summary.playlist.title.startsWith(prefix));
  return entry?.playlist.identifier.split('/').pop() ?? null;
}

/**
 * Released records newest first, then upcoming ones soonest first. `release_date` is a
 * scheduled date and can be in the future.
 */
export function sortByReleaseDate(
  releases: LbFreshRelease[],
  today = new Date().toISOString().slice(0, 10),
): LbFreshRelease[] {
  const out: LbFreshRelease[] = [];
  const upcoming: LbFreshRelease[] = [];
  for (const release of releases) {
    (release.release_date > today ? upcoming : out).push(release);
  }
  out.sort((a, b) => b.release_date.localeCompare(a.release_date));
  upcoming.sort((a, b) => a.release_date.localeCompare(b.release_date));
  return [...out, ...upcoming];
}

function ownsArtist(library: LibraryIndex | null, name: string): boolean {
  return library ? artistVariants(name).some((variant) => library.artistNames.has(variant)) : false;
}

/**
 * Artists from a batched similarity answer, ranked per seed and interleaved, without the
 * seeds themselves and without artists the user already owns.
 */
export function pickSimilarArtists(
  entries: LbSimilarArtist[],
  seeds: string[],
  library: LibraryIndex | null,
  limit: number,
): LbSimilarArtist[] {
  const lanes = bySeed(
    entries.filter((entry) => !seeds.includes(entry.artist_mbid)),
    seeds,
  ).map((group) => rankSimilar(group, (entry) => entry.artist_mbid));
  const picked: LbSimilarArtist[] = [];
  const seen = new Set<string>();
  const longest = Math.max(0, ...lanes.map((lane) => lane.length));
  for (let index = 0; index < longest && picked.length < limit; index += 1) {
    for (const lane of lanes) {
      const entry = lane[index];
      if (!entry || seen.has(entry.artist_mbid) || ownsArtist(library, entry.name)) {
        continue;
      }
      seen.add(entry.artist_mbid);
      picked.push(entry);
      if (picked.length >= limit) {
        break;
      }
    }
  }
  return picked;
}

/**
 * Top tracks for each artist, interleaved so one artist's catalogue does not lead the lane.
 *
 * ListenBrainz's popularity endpoint is asked first. It answers anonymous requests only for
 * artists it has cached and otherwise wants a user token (HTTP 401, "bad actors and AI
 * scrapers"), so without `SD_LISTENBRAINZ_TOKEN` most artists fall back to the preview store's
 * own ranking: one iTunes search per artist, which also resolves the previews.
 */
export async function tracksForArtists(
  ctx: GatherContext,
  artists: Array<{ mbid: string; name: string }>,
  source: string,
  perArtist = TRACKS_PER_ARTIST,
): Promise<Candidate[]> {
  const lists: Candidate[][] = [];
  for (const artist of artists) {
    let own: Candidate[] = [];
    if (!ctx.popularityRefused) {
      try {
        const recordings = await ctx.lb.topRecordingsForArtist(artist.mbid);
        // Only the artist's own recordings: the endpoint includes features on other people's songs.
        own = recordings
          .filter((recording) => recording.artist_mbids?.includes(artist.mbid) ?? true)
          .slice(0, perArtist)
          .map((recording) => fromPopularRecording(recording, source));
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          ctx.popularityRefused = true;
          log.info(
            'ListenBrainz popularity needs a token; using the preview store for artist top tracks',
          );
        } else {
          log.warn('artist top tracks failed', { artist: artist.name, error });
        }
      }
    }
    if (own.length === 0 && ctx.storeTopTracks) {
      try {
        own = await ctx.storeTopTracks(artist.name, perArtist, source);
      } catch (error) {
        log.warn('store top tracks failed', { artist: artist.name, error });
      }
    }
    lists.push(own.map((candidate) => ({ ...candidate, artistMbid: artist.mbid })));
  }
  return mergeSources(lists);
}

/**
 * Adds url_rels, ISRCs, tags, album, year, first-release year and length to every candidate
 * that has a recording MBID.
 * A candidate with no recording metadata but a known artist (a store track found through the
 * artist) gets the artist's curated tags, so its genre does not rest on the store's catch-all.
 */
export async function hydrate(ctx: GatherContext, candidates: Candidate[]): Promise<Candidate[]> {
  const wanted = [
    ...new Set(candidates.map((candidate) => candidate.recordingMbid).filter(isMbid)),
  ];
  const metadata: LbRecordingMetadata =
    wanted.length > 0 ? await ctx.lb.recordingMetadata(wanted) : {};
  const artistsWanted = [
    ...new Set(
      candidates
        .filter((candidate) => !(candidate.recordingMbid && metadata[candidate.recordingMbid]))
        .map((candidate) => candidate.artistMbid)
        .filter(isMbid),
    ),
  ];
  const artistTags = new Map(
    (artistsWanted.length > 0 ? await ctx.lb.artistMetadata(artistsWanted) : []).map(
      (entry) => [entry.artist_mbid, entry.tag?.artist ?? []] as const,
    ),
  );
  return candidates.map((candidate) => {
    const entry = candidate.recordingMbid ? metadata[candidate.recordingMbid] : undefined;
    if (!entry) {
      const tags = candidate.artistMbid ? artistTags.get(candidate.artistMbid) : undefined;
      return tags && tags.length > 0
        ? { ...candidate, tags: mergeTags(candidate.tags, { artist: tags }) }
        : candidate;
    }
    const full = fromMetadata(candidate.recordingMbid as string, metadata, candidate.source);
    return {
      ...candidate,
      album: candidate.album ?? full?.album ?? null,
      isrcs: full?.isrcs ?? candidate.isrcs,
      urlRels: full?.urlRels ?? candidate.urlRels,
      tags: mergeTags(candidate.tags, entry.tag),
      year: candidate.year ?? full?.year ?? null,
      firstReleaseYear: candidate.firstReleaseYear ?? full?.firstReleaseYear ?? null,
      lengthMs: candidate.lengthMs ?? full?.lengthMs ?? null,
    };
  });
}

function mergeTags(a: Candidate['tags'], b: Candidate['tags']): Candidate['tags'] {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return {
    artist: [...(a.artist ?? []), ...(b.artist ?? [])],
    recording: [...(a.recording ?? []), ...(b.recording ?? [])],
    release_group: [...(a.release_group ?? []), ...(b.release_group ?? [])],
  };
}

export async function gatherCandidates(ctx: GatherContext): Promise<Gathered> {
  const { lb, user } = ctx;
  const depth = ctx.depth ?? laneDepth(0);
  log.info('gathering candidates', { user });

  const [
    createdFor,
    topArtists,
    topArtistsAllTime,
    topRecordings,
    recommendations,
    freshReleases,
    similarUsers,
    artistStats,
  ] = await Promise.all([
    safe(ctx, 'created-for playlists', () => lb.playlistsCreatedFor(user), []),
    safe(ctx, 'top artists (month)', () => lb.topArtists(user, 'month', 20), []),
    safe(
      ctx,
      'top artists (all time)',
      () => lb.topArtists(user, 'all_time', TOP_ARTIST_COUNT),
      [],
    ),
    safe(ctx, 'top recordings', () => lb.topRecordings(user, 'month', 20), []),
    safe(ctx, 'recommendations', () => lb.recommendations(user, depth.recommendations), []),
    safe(ctx, 'fresh releases', () => lb.freshReleases(user), []),
    safe(ctx, 'similar users', () => lb.similarUsers(user), []),
    safe(
      ctx,
      'artist statistics',
      () => lb.topArtists(user, 'all_time', ARTIST_MBID_LOOKUP_COUNT),
      [],
    ),
  ]);

  // Reversed so the first (most played) entry wins when two artists normalize alike.
  const artistMbidByName = new Map(
    [...artistStats]
      .filter((artist) => artist.artist_mbid)
      .map(
        (artist) =>
          [normalizeName(artist.artist_name), artist.artist_mbid as string] as [string, string],
      )
      .reverse(),
  );

  // Generated playlists.
  const playlistLane = async (prefix: string, source: string, mbid: string | null) =>
    mbid
      ? (await safe(ctx, prefix, () => lb.playlist(mbid), []))
          .map((track) => fromPlaylistTrack(track, source))
          .filter((item): item is Candidate => item !== null)
      : [];
  const missedMbids = createdFor
    .filter((entry) => entry.playlist.title.startsWith('Top Missed Recordings'))
    .slice(0, MISSED_YEARS)
    .map((entry) => entry.playlist.identifier.split('/').pop() ?? null);
  const jams = await playlistLane(
    'Weekly Jams',
    'weekly-jams',
    findLatest(createdFor, 'Weekly Jams'),
  );
  const exploration = await playlistLane(
    'Weekly Exploration',
    'weekly-exploration',
    findLatest(createdFor, 'Weekly Exploration'),
  );
  const daily = await playlistLane(
    'Daily Jams',
    'daily-jams',
    findLatest(createdFor, 'Daily Jams'),
  );
  const missed: Candidate[][] = [];
  for (const mbid of missedMbids) {
    missed.push(await playlistLane('Top Missed Recordings', 'top-missed', mbid));
  }

  // Collaborative filtering: bare MBIDs, given names by the metadata call in `hydrate`.
  const recommendationMbids = recommendations.map((entry) => entry.recording_mbid);
  const recommendationMetadata = await safe(
    ctx,
    'recommendation metadata',
    () => lb.recordingMetadata(recommendationMbids),
    {},
  );
  const recommended = recommendationMbids
    .map((mbid) => fromMetadata(mbid, recommendationMetadata, 'recommendations'))
    .filter((item): item is Candidate => item !== null);

  // Similar recordings, seeded from five spread top recordings.
  const recordingSeeds = spread(
    topRecordings.map((recording) => recording.recording_mbid).filter(isMbid),
    depth.similaritySeeds,
  );
  const similarRecordings = rankSimilar(
    (await safe(ctx, 'similar recordings', () => lb.similarRecordings(recordingSeeds), [])).filter(
      (entry) => !recordingSeeds.includes(entry.recording_mbid),
    ),
    (entry) => entry.recording_mbid,
  ).map((entry) => fromSimilarRecording(entry, 'similar-recordings'));

  // Similar listeners: one lane per peer so the interleave alternates between them. Tracks
  // ListenBrainz could not map are dropped, because the children's-music check needs an MBID.
  const peers = similarUsers.slice(0, depth.peers);
  const peerLanes: Candidate[][] = [];
  for (const [index, peer] of peers.entries()) {
    const stats = await safe(
      ctx,
      `peer ${index + 1}`,
      () => lb.topRecordings(peer.user_name, 'month', depth.peerTracks),
      [],
    );
    peerLanes.push(
      stats
        .filter((stat) => isMbid(stat.recording_mbid))
        .map((stat) => fromRecordingStat(stat, `peer-${index + 1}`)),
    );
  }

  // Fresh releases, as tracks: the title track when there is one, else the first track.
  const freshLane: Candidate[] = [];
  const released = sortByReleaseDate(freshReleases).filter(
    (release) =>
      release.release_date <= new Date().toISOString().slice(0, 10) &&
      !ownsArtist(ctx.library, release.artist_credit_name),
  );
  for (const release of released.slice(0, FRESH_RELEASE_COUNT)) {
    const tracks = await safe(
      ctx,
      `fresh release ${release.release_name}`,
      () => ctx.mb.releaseTracks(release.release_mbid),
      [],
    );
    const titleTrack =
      tracks.find((track) => normalizeName(track.title) === normalizeName(release.release_name)) ??
      tracks[0];
    if (titleTrack) {
      freshLane.push({
        artist: release.artist_credit_name,
        title: titleTrack.title,
        album: release.release_name,
        recordingMbid: titleTrack.recordingMbid,
        isrcs: [],
        urlRels: [],
        year: Number(release.release_date.slice(0, 4)) || null,
        source: 'fresh-releases',
      });
    }
  }

  // Similar artists, seeded from both the month and the whole history.
  const month = spread(
    topArtists.filter((artist) => artist.artist_mbid),
    Math.ceil(depth.similaritySeeds / 2),
  );
  const monthMbids = new Set(month.map((artist) => artist.artist_mbid));
  const allTime = spread(
    topArtistsAllTime.filter((artist) => artist.artist_mbid && !monthMbids.has(artist.artist_mbid)),
    depth.similaritySeeds - month.length,
  );
  const artistSeeds = [...month, ...allTime].map((artist) => artist.artist_mbid as string);
  const similarArtists = pickSimilarArtists(
    await safe(ctx, 'similar artists', () => lb.similarArtists(artistSeeds), []),
    artistSeeds,
    ctx.library,
    ARTISTS_PER_LANE,
  );
  const similarArtistLane = await tracksForArtists(
    ctx,
    similarArtists.map((artist) => ({ mbid: artist.artist_mbid, name: artist.name })),
    'similar-artists',
  );

  // Deezer: radio of the user's recent artists, and related artists new to them.
  const deezerLane = ctx.deezerLane;
  const deezer = deezerLane
    ? await safe(
        ctx,
        'Deezer lanes',
        () =>
          deezerLanes({
            deezer: deezerLane.client,
            seeds: deezerLane.seeds,
            isKnown: (name) =>
              ownsArtist(ctx.library, name) ||
              artistVariants(name).some(
                (variant) => deezerLane.counted.has(variant) || artistMbidByName.has(variant),
              ),
            artistMbid: (name) => artistMbidByName.get(normalizeName(name)) ?? null,
          }),
        { radio: [], related: [], seeds: [] },
      )
    : null;

  // Neglected corners of the library: one seed per genre, ids looked up in the user's stats.
  const cornerSeeds: string[] = [];
  const cornerGenres = new Set<string>();
  for (const artist of ctx.library?.neglectedArtists ?? []) {
    const mbid = artistMbidByName.get(normalizeName(artist.name));
    if (!mbid) {
      continue;
    }
    const genre = artist.genre ?? mbid;
    if (cornerGenres.has(genre)) {
      continue;
    }
    cornerGenres.add(genre);
    cornerSeeds.push(mbid);
    if (cornerSeeds.length >= depth.similaritySeeds) {
      break;
    }
  }
  const cornerArtists = pickSimilarArtists(
    cornerSeeds.length > 0
      ? await safe(ctx, 'library corners', () => lb.similarArtists(cornerSeeds), [])
      : [],
    cornerSeeds,
    ctx.library,
    ARTISTS_PER_LANE,
  );
  const cornerLane = await tracksForArtists(
    ctx,
    cornerArtists.map((artist) => ({ mbid: artist.artist_mbid, name: artist.name })),
    'library-corners',
  );

  // Related bands through shared members (MusicBrainz, one request per second).
  const relatedSeeds = spread(
    topArtistsAllTime.filter((artist) => artist.artist_mbid),
    depth.similaritySeeds,
  ).map((artist) => ({ mbid: artist.artist_mbid as string, name: artist.artist_name }));
  const relatedBands = (
    await safe(ctx, 'related bands', () => ctx.mb.relatedBands(relatedSeeds), [])
  )
    .filter((band) => !ownsArtist(ctx.library, band.name))
    .slice(0, ARTISTS_PER_LANE);
  const relatedLane = await tracksForArtists(ctx, relatedBands, 'related-bands', 2);

  const lanes: Array<[string, Candidate[]]> = [
    ['recommendations', recommended],
    ['weekly-jams', jams],
    ['weekly-exploration', exploration],
    ['daily-jams', daily],
    ...missed.map((lane, index): [string, Candidate[]] => [`top-missed-${index + 1}`, lane]),
    ['similar-recordings', similarRecordings],
    ['top-recordings', topRecordings.map((stat) => fromRecordingStat(stat, 'top-recordings'))],
    ...peerLanes.map((lane, index): [string, Candidate[]] => [`peer-${index + 1}`, lane]),
    ['fresh-releases', freshLane],
    ['similar-artists', similarArtistLane],
    ...(deezer
      ? ([
          ['deezer-radio', deezer.radio],
          ['deezer-related', deezer.related],
        ] as Array<[string, Candidate[]]>)
      : []),
    ['library-corners', cornerLane],
    ['related-bands', relatedLane],
  ];

  // One metadata pass over every lane: url_rels for exact previews, ISRCs for ownership,
  // tags for genres and the children's-music exclusion.
  const all = lanes.flatMap(([, lane]) => lane);
  const hydrated = await safe(ctx, 'metadata', () => hydrate(ctx, all), all);
  let cursor = 0;
  const hydratedLanes = lanes.map(([name, lane]): [string, Candidate[]] => {
    const slice = hydrated.slice(cursor, cursor + lane.length);
    cursor += lane.length;
    return [name, slice.filter((candidate) => !hasExcludedGenre(candidate.tags))];
  });
  const counts: Record<string, number> = {};
  for (const [name, lane] of hydratedLanes) {
    counts[name] = lane.length;
  }
  const merged = mergeSources(hydratedLanes.map(([, lane]) => lane));
  const explorationLane = hydratedLanes.find(([name]) => name === 'weekly-exploration')?.[1] ?? [];
  log.info('candidates gathered', { merged: merged.length, ...counts });
  return {
    merged,
    lanes: counts,
    exploration: explorationLane,
    topArtistsAllTime,
    artistMbidByName,
    artistStats,
  };
}

/**
 * Establishes the first-release year of each candidate whose genre depends on it: one with a
 * claim that could act on it ("hard rock before 1990") and no year that settles the claim (no
 * year, or only one that may be a reissue's). A candidate for a playlist with `years` or
 * `eras` (`ctx.yearMatters`) and no first-release year is asked about too: a year seen on a
 * reissue or a compilation is later than the song's. Only those are asked about. A candidate
 * whose year stays unknown keeps its leading genre (the claim is not applied) and the
 * earliest year seen. Returns how many candidates were asked about.
 */
export async function confirmYears(ctx: GatherContext, candidates: Candidate[]): Promise<number> {
  const unsure = candidates.filter(
    (candidate) =>
      candidate.firstReleaseYear == null &&
      isMbid(candidate.recordingMbid) &&
      (decideBucket(candidate.tags, candidate.genre, candidateYears(candidate), ctx.vocabulary)
        .yearUncertain ||
        ctx.yearMatters?.(candidate) === true),
  );
  if (unsure.length === 0 || !ctx.firstReleaseYears) {
    return 0;
  }
  const years = await ctx.firstReleaseYears([
    ...new Set(unsure.map((candidate) => candidate.recordingMbid as string)),
  ]);
  for (const candidate of unsure) {
    const year = years.get(candidate.recordingMbid as string);
    if (typeof year === 'number') {
      candidate.firstReleaseYear = year;
    }
  }
  log.info('first-release years asked for', {
    candidates: unsure.length,
    found: unsure.filter((candidate) => candidate.firstReleaseYear != null).length,
  });
  return unsure.length;
}
