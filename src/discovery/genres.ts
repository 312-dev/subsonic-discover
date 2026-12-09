/**
 * Genre playlists: which genres the user listens to, and extra candidates for a genre the
 * merged sources cannot fill on their own.
 *
 * The user's genres come from their all-time top artists: each artist's curated MusicBrainz
 * genres are folded into buckets and weighted by the artist's listen count.
 *
 * Extra candidates for a genre come from two real ListenBrainz surfaces:
 *  1. similar-artist expansion: the user's own top artists in that genre seed the labs
 *     similarity model, and the top recordings of the similar artists are kept when their
 *     tags land in the same bucket;
 *  2. LB Radio's tag endpoint (`/1/lb-radio/tags`), asked for the user's most common fine
 *     genres within the bucket, limited to the less popular 70 percent of recordings.
 */
import { logger } from '../log.ts';
import type { LbArtistStat } from '../sources/listenbrainz-types.ts';
import { candidateBucket, fromMetadata, type Candidate } from './candidates.ts';
import { bucketOf, hasExcludedGenre, primaryBucket, type Tag } from './genre.ts';
import { defaultVocabulary } from './vocabulary.ts';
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

export interface UserGenres {
  /** Buckets ranked by weighted listens, most listened first. */
  ranked: Array<{ bucket: string; weight: number }>;
  /** Per bucket: the user's top artists in it, most played first. */
  seeds: Map<string, Array<{ mbid: string; name: string }>>;
  /** Per bucket: the user's most common fine genres in it. */
  fineTags: Map<string, string[]>;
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
  return { ranked, seeds, fineTags };
}

/** Candidates for one bucket beyond what the merged sources hold. */
export async function expandGenre(
  ctx: GatherContext,
  genres: UserGenres,
  bucket: string,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const seeds = (genres.seeds.get(bucket) ?? []).slice(0, SEEDS_PER_GENRE);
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
      const inBucket = tracks.filter(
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
  // Without the user's own tags for the bucket, its definition's first plain tag is asked for.
  const definition = (ctx.vocabulary ?? defaultVocabulary()).byName(bucket);
  const plain = definition?.tags.find((tag) => !tag.startsWith('/'));
  const tags = (genres.fineTags.get(bucket) ?? [plain ?? bucket.toLowerCase()]).slice(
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
