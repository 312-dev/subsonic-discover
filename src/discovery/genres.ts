/**
 * Genre playlists: which genres the user listens to, and extra candidates for a genre the
 * merged sources cannot fill on their own.
 *
 * The user's genres come from their all-time top artists: each artist's curated MusicBrainz
 * genres are folded into buckets and weighted by the artist's listen count.
 *
 * Extra candidates for a genre come from three ListenBrainz surfaces, most personal first:
 *  1. similar recordings: the user's own most played recordings in that genre seed the labs
 *     similarity model, which reaches past the famous tracks the user has heard;
 *  2. similar artists: the user's own top artists in that genre seed the labs model, and the
 *     similar artists' top tracks are kept when their tags (the artist's, for a store track)
 *     land in the same bucket;
 *  3. with SD_DEEZER_LANE on, the Deezer artist radio of the user's top artists in that genre
 *     and the top tracks of related artists new to the user, matched to MusicBrainz by ISRC
 *     for their tags and first-release years (deezer-genre.ts);
 *  4. LB Radio's tag endpoint (`/1/lb-radio/tags`), asked for the user's most common fine
 *     genres within the bucket, limited to the less popular 70 percent of recordings. This is
 *     the least personal, and for a genre the user has no listening in, the only one.
 */
import { logger } from '../log.ts';
import type {
  LbArtistStat,
  LbRecordingMetadata,
  LbRecordingStat,
} from '../sources/listenbrainz-types.ts';
import { candidateBucket, fromMetadata, type Candidate } from './candidates.ts';
import { bucketOf, hasExcludedGenre, primaryBucket, type Tag } from './genre.ts';
import { defaultVocabulary, type Vocabulary } from './vocabulary.ts';
import { deezerGenreLane } from './deezer-genre.ts';
import { artistVariants } from './normalize.ts';
import {
  confirmYears,
  hydrate,
  pickSimilarArtists,
  tracksForArtists,
  type GatherContext,
} from './sources.ts';

const log = logger('genres');

const GENRE_ARTIST_COUNT = 100;
const SEEDS_PER_GENRE = 5;
const EXPANSION_ARTISTS = 15;
const RADIO_TAGS_PER_GENRE = 3;
const RADIO_COUNT = 100;
/** The user's all-time top recordings read to seed each genre's similar-recordings lane. */
const SEED_RECORDING_COUNT = 300;

/** How a genre playlist is widened: seeds per personal lane, and whether tag radio may fill. */
export interface ExpandOptions {
  seeds?: number;
  tagRadio?: boolean;
}

export interface UserGenres {
  /** Buckets ranked by weighted listens, most listened first. */
  ranked: Array<{ bucket: string; weight: number }>;
  /** Per bucket: the user's top artists in it, most played first. */
  seeds: Map<string, Array<{ mbid: string; name: string }>>;
  /** Per bucket: the user's most common fine genres in it. */
  fineTags: Map<string, string[]>;
  /** Per bucket: the user's most played recordings in it, by MBID, most played first. */
  recordingSeeds?: Map<string, string[]>;
  /** The same recordings by artist, title and first-release year (null when unknown). */
  songSeeds?: Map<string, SongSeed[]>;
}

/** One of the user's most played songs. */
export interface SongSeed {
  artist: string;
  title: string;
  year: number | null;
}

/** The user's top recordings grouped by bucket as songs, most played first. */
export function songSeedsByGenre(
  stats: LbRecordingStat[],
  metadata: LbRecordingMetadata,
  vocabulary?: Vocabulary,
): Map<string, SongSeed[]> {
  const out = new Map<string, SongSeed[]>();
  for (const stat of [...stats].sort((a, b) => b.listen_count - a.listen_count)) {
    const candidate = stat.recording_mbid
      ? fromMetadata(stat.recording_mbid, metadata, 'seed')
      : null;
    const bucket = candidate ? candidateBucket(candidate, vocabulary) : null;
    if (candidate && bucket) {
      out.set(bucket, [
        ...(out.get(bucket) ?? []),
        {
          artist: candidate.artist,
          title: candidate.title,
          year: candidate.firstReleaseYear ?? candidate.year,
        },
      ]);
    }
  }
  return out;
}

/** The user's top recordings grouped by bucket, most played first. */
export function recordingSeedsByGenre(
  stats: LbRecordingStat[],
  metadata: LbRecordingMetadata,
  vocabulary?: Vocabulary,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const stat of [...stats].sort((a, b) => b.listen_count - a.listen_count)) {
    const mbid = stat.recording_mbid;
    const candidate = mbid ? fromMetadata(mbid, metadata, 'seed') : null;
    const bucket = candidate ? candidateBucket(candidate, vocabulary) : null;
    if (mbid && bucket) {
      out.set(bucket, [...(out.get(bucket) ?? []), mbid]);
    }
  }
  return out;
}

export async function userGenres(
  ctx: GatherContext,
  topArtists: LbArtistStat[],
): Promise<UserGenres> {
  const artists = topArtists.filter((artist) => artist.artist_mbid).slice(0, GENRE_ARTIST_COUNT);
  let extra: LbArtistStat[] = [];
  if (artists.length < GENRE_ARTIST_COUNT) {
    try {
      extra = (await ctx.lb.topArtists(ctx.user, 'all_time', GENRE_ARTIST_COUNT)).filter(
        (artist) => artist.artist_mbid,
      );
    } catch (error) {
      log.warn('top artists for genres failed', { error });
    }
  }
  const pool = new Map<string, LbArtistStat>();
  for (const artist of [...artists, ...extra]) {
    pool.set(artist.artist_mbid as string, artist);
  }
  const metadata = await ctx.lb.artistMetadata([...pool.keys()]);
  const weights = new Map<string, number>();
  const seeds = new Map<string, Array<{ mbid: string; name: string }>>();
  const fine = new Map<string, Map<string, number>>();
  for (const entry of metadata) {
    const stat = pool.get(entry.artist_mbid);
    if (!stat) {
      continue;
    }
    const tags: Tag[] = (entry.tag?.artist ?? []).filter((tag) => tag.genre_mbid);
    const bucket = primaryBucket({ artist: tags }, null, null, ctx.vocabulary);
    if (!bucket) {
      continue;
    }
    weights.set(bucket, (weights.get(bucket) ?? 0) + stat.listen_count);
    seeds.set(bucket, [
      ...(seeds.get(bucket) ?? []),
      { mbid: entry.artist_mbid, name: stat.artist_name },
    ]);
    const counts = fine.get(bucket) ?? new Map<string, number>();
    for (const tag of tags) {
      if (bucketOf(tag.tag, ctx.vocabulary) === bucket) {
        counts.set(tag.tag, (counts.get(tag.tag) ?? 0) + stat.listen_count);
      }
    }
    fine.set(bucket, counts);
  }
  for (const list of seeds.values()) {
    list.sort(
      (a, b) => (pool.get(b.mbid)?.listen_count ?? 0) - (pool.get(a.mbid)?.listen_count ?? 0),
    );
  }
  const ranked = [...weights.entries()]
    .map(([bucket, weight]) => ({ bucket, weight }))
    .sort((a, b) => b.weight - a.weight);
  const fineTags = new Map(
    [...fine.entries()].map(([bucket, counts]) => [
      bucket,
      [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => tag),
    ]),
  );
  log.info('user genres', {
    ranked: ranked
      .slice(0, 8)
      .map((entry) => entry.bucket)
      .join(', '),
  });
  let recordingSeeds = new Map<string, string[]>();
  let songSeeds = new Map<string, SongSeed[]>();
  try {
    const stats = await ctx.lb.topRecordings(ctx.user, 'all_time', SEED_RECORDING_COUNT);
    const mbids = stats.map((stat) => stat.recording_mbid).filter((mbid): mbid is string => !!mbid);
    const metadata = await ctx.lb.recordingMetadata(mbids);
    recordingSeeds = recordingSeedsByGenre(stats, metadata, ctx.vocabulary);
    songSeeds = songSeedsByGenre(stats, metadata, ctx.vocabulary);
  } catch (error) {
    log.warn('top recordings for genre seeds failed', { error });
  }
  return { ranked, seeds, fineTags, recordingSeeds, songSeeds };
}

/** Candidates for one bucket beyond what the merged sources hold. */
export async function expandGenre(
  ctx: GatherContext,
  genres: UserGenres,
  bucket: string,
  options: ExpandOptions = {},
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const seedCount = options.seeds ?? SEEDS_PER_GENRE;
  const recordingSeeds = (genres.recordingSeeds?.get(bucket) ?? []).slice(0, seedCount);
  if (recordingSeeds.length > 0) {
    try {
      const similar = await ctx.lb.similarRecordings(recordingSeeds);
      const mbids = [...new Set(similar.map((entry) => entry.recording_mbid))].filter(
        (mbid) => !recordingSeeds.includes(mbid),
      );
      const metadata = mbids.length > 0 ? await ctx.lb.recordingMetadata(mbids) : {};
      const found = mbids
        .map((mbid) => fromMetadata(mbid, metadata, `genre-recordings:${bucket}`))
        .filter((candidate): candidate is Candidate => candidate !== null)
        .filter((candidate) => !hasExcludedGenre(candidate.tags));
      await confirmYears(ctx, found);
      const inBucket = found.filter(
        (candidate) => candidateBucket(candidate, ctx.vocabulary) === bucket,
      );
      out.push(...inBucket);
      log.info('genre recordings', {
        bucket,
        seeds: recordingSeeds.length,
        tracks: found.length,
        inBucket: inBucket.length,
      });
    } catch (error) {
      log.warn('similar-recording expansion failed', { bucket, error });
    }
  }
  const seeds = (genres.seeds.get(bucket) ?? []).slice(0, seedCount);
  if (seeds.length === 0) {
    log.info('genre artists', { bucket, seeds: 0 });
  }
  if (seeds.length > 0) {
    try {
      const seedMbids = seeds.map((seed) => seed.mbid);
      const similar = pickSimilarArtists(
        await ctx.lb.similarArtists(seedMbids),
        seedMbids,
        ctx.library,
        EXPANSION_ARTISTS,
      );
      const tracks = await tracksForArtists(
        ctx,
        similar.map((artist) => ({ mbid: artist.artist_mbid, name: artist.name })),
        `genre-artists:${bucket}`,
      );
      // Store tracks carry only the store's genre until the artist's tags are added.
      const tagged = await hydrate(ctx, tracks);
      const inBucket = tagged.filter(
        (candidate) => candidateBucket(candidate, ctx.vocabulary) === bucket,
      );
      out.push(...inBucket);
      log.info('genre artists', {
        bucket,
        seeds: seeds.length,
        similarArtists: similar.length,
        tracks: tracks.length,
        inBucket: inBucket.length,
      });
    } catch (error) {
      log.warn('similar-artist expansion failed', { bucket, error });
    }
  }
  const deezerLane = ctx.deezerLane;
  if (deezerLane && seeds.length > 0) {
    try {
      const known = (name: string) =>
        artistVariants(name).some(
          (variant) => deezerLane.counted.has(variant) || ctx.library?.artistNames.has(variant),
        );
      const found = (
        await deezerGenreLane({
          deezer: deezerLane.client,
          recordingsByIsrc: (isrcs) => ctx.mb.recordingsByIsrc(isrcs),
          recordingMetadata: (mbids) => ctx.lb.recordingMetadata(mbids),
          seeds: seeds.map((seed) => seed.name),
          isKnown: known,
          source: `genre-deezer:${bucket}`,
        })
      ).filter((candidate) => !hasExcludedGenre(candidate.tags));
      await confirmYears(ctx, found);
      const inBucket = found.filter(
        (candidate) => candidateBucket(candidate, ctx.vocabulary) === bucket,
      );
      out.push(...inBucket);
      log.info('genre deezer', { bucket, tracks: found.length, inBucket: inBucket.length });
    } catch (error) {
      log.warn('Deezer genre expansion failed', { bucket, error });
    }
  }
  // Without the user's own tags for the bucket, its definition's first plain tag is asked for.
  const definition = (ctx.vocabulary ?? defaultVocabulary()).byName(bucket);
  const plain = definition?.tags.find((tag) => !tag.startsWith('/'));
  const tags =
    options.tagRadio === false
      ? []
      : (genres.fineTags.get(bucket) ?? [plain ?? bucket.toLowerCase()]).slice(
          0,
          RADIO_TAGS_PER_GENRE,
        );
  for (const tag of tags) {
    try {
      const radio = await ctx.lb.tagRadio(tag, RADIO_COUNT);
      const mbids = radio.map((entry) => entry.recording_mbid);
      const metadata = await ctx.lb.recordingMetadata(mbids);
      const found = mbids
        .map((mbid) => fromMetadata(mbid, metadata, `genre-radio:${bucket}`))
        .filter((candidate): candidate is Candidate => candidate !== null)
        .filter((candidate) => !hasExcludedGenre(candidate.tags));
      // A genre that hangs on a year is decided with the year the song first came out.
      await confirmYears(ctx, found);
      const inBucket = found.filter(
        (candidate) => candidateBucket(candidate, ctx.vocabulary) === bucket,
      );
      out.push(...inBucket);
      log.info('genre tag radio', { bucket, tag, tracks: found.length, inBucket: inBucket.length });
    } catch (error) {
      log.warn('tag radio failed', { bucket, tag, error });
    }
  }
  const hydrated = await hydrate(
    ctx,
    out.filter((candidate) => candidate.urlRels.length === 0),
  );
  const byKey = new Map(hydrated.map((candidate) => [candidate.recordingMbid, candidate]));
  const result = out.map((candidate) => byKey.get(candidate.recordingMbid) ?? candidate);
  log.info('genre expanded', { bucket, candidates: result.length });
  return result;
}
