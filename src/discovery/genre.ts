/**
 * Genres: display casing, the children's-music and holiday exclusions, and the scoring that
 * puts a record in one genre bucket.
 *
 * MusicBrainz knows about two thousand genres ("uk garage", "new orleans r&b"). A playlist per
 * fine genre would be too thin to fill, so each tag is folded into one of a short list of
 * buckets ("Electronic", "Hip Hop"). The buckets are data: the ordered genre definitions of a
 * `Vocabulary` (src/discovery/vocabulary.ts), shipped in `genres/default.json` and extended in
 * the config file. A record goes to the bucket of its strongest curated tag, weighted by scope
 * (`bucketVotes`); a parent's bare name ("rock") sides with the child a record leans to, and a
 * definition's `claims` can take an era from another ("soft rock" before 1990 from Pop).
 * Apple's broad genre names ("Alternative", "Pop", "Rock") decide a bucket only for records
 * with no curated genre at all.
 */

import { defaultVocabulary, type GenreClaim, type Vocabulary } from './vocabulary.ts';

/** A tag as ListenBrainz reports it. Only entries with `genre_mbid` are curated genres. */
export interface Tag {
  tag: string;
  count: number;
  genre_mbid?: string | null;
}

export interface TagScopes {
  artist?: Tag[];
  recording?: Tag[];
  release_group?: Tag[];
}

const TOKEN_FORMS: Record<string, string> = {
  aor: 'AOR',
  edm: 'EDM',
  idm: 'IDM',
  ebm: 'EBM',
  'j-pop': 'J-pop',
  'k-pop': 'K-pop',
  'c-pop': 'C-pop',
  'lo-fi': 'Lo-fi',
  'hi-nrg': 'Hi-NRG',
  mpb: 'MPB',
  'r&b': 'R&B',
  uk: 'UK',
  us: 'US',
};

const MINOR_WORDS = new Set([
  'a',
  'and',
  'de',
  'del',
  'do',
  'e',
  'el',
  'in',
  'la',
  'n',
  'of',
  'the',
  'y',
]);

/** MusicBrainz genre names are stored lower case; this title-cases them for display. */
export function genreLabel(genre: string): string {
  return genre
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((token, index) => {
      const form = TOKEN_FORMS[token];
      if (form) {
        return form;
      }
      if (index > 0 && MINOR_WORDS.has(token)) {
        return token;
      }
      return token.charAt(0).toUpperCase() + token.slice(1);
    })
    .join(' ');
}

/**
 * Records that are never a recommendation, whoever played them.
 *
 * A category exclusion, not a taste one: a peer's month of plays can contain their child's,
 * and a nursery rhyme is not a signal about anyone's taste. Only curated genres count, never
 * free-text tags.
 */
const EXCLUDED_GENRES = new Set([
  "children's music",
  "children's song",
  'nursery rhyme',
  'lullaby',
]);

/** Apple's genre names for the same category, applied after a preview resolves. */
const EXCLUDED_APPLE_GENRES = new Set(["children's music", 'kids & family']);

export function hasExcludedGenre(tags: TagScopes | undefined): boolean {
  if (!tags) {
    return false;
  }
  for (const scope of [tags.artist, tags.recording, tags.release_group]) {
    for (const tag of scope ?? []) {
      if (tag.genre_mbid && EXCLUDED_GENRES.has(String(tag.tag).toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

/** MusicBrainz genres that mark a seasonal holiday recording. */
const HOLIDAY_TAGS = new Set(['christmas music', 'christmas', 'holiday', 'holiday music']);

/** Whether a MusicBrainz genre name is a Christmas or holiday genre. */
export function isHolidayGenre(name: string): boolean {
  return HOLIDAY_TAGS.has(name.toLowerCase());
}

/**
 * True when a recording or its release group carries a Christmas or holiday genre. Artist
 * tags are not used: an artist with one Christmas album is not a holiday artist.
 */
export function hasHolidayTag(tags: TagScopes | undefined): boolean {
  for (const scope of [tags?.recording, tags?.release_group]) {
    for (const tag of scope ?? []) {
      if (tag.genre_mbid && HOLIDAY_TAGS.has(String(tag.tag).toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

/** Apple files seasonal music as "Holiday", "Christmas" or "Christmas: <style>". */
export function isHolidayAppleGenre(genre: string | null | undefined): boolean {
  return Boolean(genre && /^(christmas|holiday)\b/i.test(genre.trim()));
}

export function isExcludedAppleGenre(genre: string | null | undefined): boolean {
  return Boolean(genre && EXCLUDED_APPLE_GENRES.has(genre.toLowerCase()));
}

/** The bucket a fine genre belongs to, or null when no definition takes it. */
export function bucketOf(
  genre: string | null | undefined,
  vocabulary: Vocabulary = defaultVocabulary(),
): string | null {
  return vocabulary.definitionFor(genre)?.name ?? null;
}

/** The shipped bucket names, in precedence order. */
export const BUCKETS: readonly string[] = defaultVocabulary().names;

/** Finds the bucket a user-written genre name refers to, case-insensitively. */
export function findBucket(
  name: string,
  vocabulary: Vocabulary = defaultVocabulary(),
): string | null {
  return vocabulary.byName(name)?.name ?? bucketOf(name.trim().toLowerCase(), vocabulary);
}

/**
 * Apple's broadest genre names. Apple files a folk singer under "Alternative" and a soul
 * singer under "Pop", so these decide a bucket only when the record has no curated genre.
 */
const CATCH_ALL_APPLE_GENRES = new Set(['alternative', 'pop', 'rock']);

/** How much a tag at each scope counts towards a record's bucket. */
const SCOPE_WEIGHT = { recording: 3, release_group: 2, artist: 1 } as const;

/** A bucket's vote: `score` decides, `sum` breaks ties. */
export interface BucketVote {
  score: number;
  sum: number;
}

function addVote(votes: Map<string, BucketVote>, bucket: string, vote: BucketVote): void {
  const current = votes.get(bucket) ?? { score: 0, sum: 0 };
  votes.set(bucket, { score: current.score + vote.score, sum: current.sum + vote.sum });
}

function leading(votes: Iterable<[string, BucketVote]>): [string, BucketVote] | null {
  let best: [string, BucketVote] | null = null;
  for (const entry of votes) {
    const [, vote] = entry;
    if (
      !best ||
      vote.score > best[1].score ||
      (vote.score === best[1].score && vote.sum > best[1].sum)
    ) {
      best = entry;
    }
  }
  return best;
}

/**
 * Weighted bucket votes for a record, from its curated genre tags.
 *
 * In each scope a bucket counts its strongest tag only, so a bucket with many synonyms
 * ("funk", "soul", "new jack swing") does not outvote a record's top tag ("pop"). The sum of
 * all its tags is kept to break ties. Recording tags weigh most because they describe the
 * song itself; artist tags weigh least because a long career covers several genres. A
 * parent's bare name ("rock") votes for the leading child (see `GenreDefinition.parent`);
 * with `bareNames` false those tags are left out, which leaves each bucket's own vote.
 */
export function bucketVotes(
  tags: TagScopes | undefined,
  vocabulary: Vocabulary = defaultVocabulary(),
  bareNames = true,
): Map<string, BucketVote> {
  const votes = new Map<string, BucketVote>();
  /** Votes of parents' bare names, held until the children's votes are known. */
  const broad = new Map<string, BucketVote>();
  for (const scope of ['recording', 'release_group', 'artist'] as const) {
    const strongest = new Map<string, number>();
    const strongestBroad = new Map<string, number>();
    for (const tag of tags?.[scope] ?? []) {
      const definition = tag.genre_mbid ? vocabulary.definitionFor(tag.tag) : null;
      if (!definition) {
        continue;
      }
      const points = SCOPE_WEIGHT[scope] * Math.max(1, tag.count);
      const isBroad = definition.broadTag === tag.tag.trim().toLowerCase();
      if (isBroad && !bareNames) {
        continue;
      }
      const target = isBroad ? strongestBroad : strongest;
      target.set(definition.name, Math.max(target.get(definition.name) ?? 0, points));
      addVote(isBroad ? broad : votes, definition.name, { score: 0, sum: points });
    }
    for (const [bucket, points] of strongest) {
      addVote(votes, bucket, { score: points, sum: 0 });
    }
    for (const [bucket, points] of strongestBroad) {
      addVote(broad, bucket, { score: points, sum: 0 });
    }
  }
  for (const [parent, vote] of broad) {
    const children = [...votes].filter(
      ([bucket]) => vocabulary.byName(bucket)?.parent?.toLowerCase() === parent.toLowerCase(),
    );
    addVote(votes, leading(children)?.[0] ?? parent, vote);
  }
  return votes;
}

/**
 * The tag that gives a bucket its vote on a record: the curated tag of that bucket (or the
 * parent's bare name, which sides with it) with the most points, or null.
 */
export function strongestTagIn(
  tags: TagScopes | undefined,
  bucket: string,
  vocabulary: Vocabulary = defaultVocabulary(),
): string | null {
  let best: { tag: string; points: number } | null = null;
  for (const scope of ['recording', 'release_group', 'artist'] as const) {
    for (const tag of tags?.[scope] ?? []) {
      const definition = tag.genre_mbid ? vocabulary.definitionFor(tag.tag) : null;
      const sides =
        definition?.broadTag === tag.tag.trim().toLowerCase() &&
        vocabulary.byName(bucket)?.parent?.toLowerCase() === definition.name.toLowerCase();
      if (!definition || (definition.name !== bucket && !sides)) {
        continue;
      }
      const points = SCOPE_WEIGHT[scope] * Math.max(1, tag.count);
      if (!best || points > best.points) {
        best = { tag: tag.tag.trim().toLowerCase(), points };
      }
    }
  }
  return best?.tag ?? null;
}

/** True when any tag is a curated genre, bucketed or not. */
function hasCuratedGenre(tags: TagScopes | undefined): boolean {
  return ['recording', 'release_group', 'artist'].some((scope) =>
    (tags?.[scope as keyof TagScopes] ?? []).some((tag) => tag.genre_mbid),
  );
}

/**
 * What is known of a record's year. `confirmed` is its first release (MusicBrainz or
 * ListenBrainz report one). `bound` is the earliest year seen anywhere (a release, the store);
 * a reissue can only be later than the original, so the true year is no later than it.
 * `source` says where the year used came from, for `classify`.
 */
export interface YearEvidence {
  confirmed: number | null;
  bound: number | null;
  source: string;
}

/** Why a record lands where it does: every bucket's vote, the leader, and any claim. */
export interface BucketDecision {
  bucket: string | null;
  votes: Map<string, BucketVote>;
  leader: string | null;
  /** The definition that claimed the record from the leader, when one did. */
  claimedBy: string | null;
  /** True when the store genre decided, for lack of curated tags. */
  fromStoreGenre: boolean;
  /**
   * True when a claim could act on the record but its year is not known well enough (no
   * year, or only one that may be a reissue's); the claim is then not applied.
   */
  yearUncertain: boolean;
  /** The definitions whose claims were left unapplied for want of a year. */
  uncertainClaims: string[];
  /**
   * The definitions whose `whenTagged` claims were not applied because their own vote is
   * under `minShare` of the leader's, with the numbers for `classify`.
   */
  shortClaims: string[];
  shortShares: Array<{ claimer: string; own: number; leader: number; minShare: number }>;
}

function evidence(year: YearEvidence | number | null | undefined): YearEvidence {
  if (typeof year === 'number') {
    return { confirmed: year, bound: year, source: 'given' };
  }
  return year ?? { confirmed: null, bound: null, source: 'unknown' };
}

/**
 * Whether a year condition holds: true, false, or null when the evidence cannot tell. A bound
 * below `yearBefore` settles it (the song is no later than that); anything else about
 * `yearBefore` or `yearFrom` needs the confirmed first-release year.
 */
function yearHolds(claim: GenreClaim, year: YearEvidence): boolean | null {
  const checks: Array<boolean | null> = [];
  if (claim.yearBefore !== undefined) {
    checks.push(
      year.confirmed !== null
        ? year.confirmed < claim.yearBefore
        : year.bound !== null && year.bound < claim.yearBefore
          ? true
          : null,
    );
  }
  if (claim.yearFrom !== undefined) {
    checks.push(
      year.confirmed !== null
        ? year.confirmed >= claim.yearFrom
        : year.bound !== null && year.bound < claim.yearFrom
          ? false
          : null,
    );
  }
  if (checks.includes(false)) {
    return false;
  }
  return checks.includes(null) ? null : true;
}

/**
 * The winning bucket for a record and how it was reached. `year` lets a definition claim an
 * era (`GenreDefinition.claims`); a plain number counts as a confirmed year. The store genre
 * decides only without curated tags, and Apple's catch-all names only when the record has no
 * curated genre at all.
 */
export function decideBucket(
  tags: TagScopes | undefined,
  fallbackGenre?: string | null,
  year?: YearEvidence | number | null,
  vocabulary: Vocabulary = defaultVocabulary(),
): BucketDecision {
  const votes = bucketVotes(tags, vocabulary);
  const best = leading(votes);
  const known = evidence(year);
  if (best) {
    let claimedBy: string | null = null;
    const uncertainClaims: string[] = [];
    const shortShares: BucketDecision['shortShares'] = [];
    let own: Map<string, BucketVote> | null = null;
    for (const definition of vocabulary.definitions) {
      for (const claim of definition.claims ?? []) {
        if (
          claim.from.toLowerCase() !== best[0].toLowerCase() ||
          (claim.whenTagged === 'self' && !votes.has(definition.name))
        ) {
          continue;
        }
        if (claim.whenTagged === 'self') {
          own ??= bucketVotes(tags, vocabulary, false);
          const ownScore = own.get(definition.name)?.score ?? 0;
          const minShare = claim.minShare ?? 0;
          if (ownScore === 0 || ownScore < minShare * best[1].score) {
            shortShares.push({
              claimer: definition.name,
              own: ownScore,
              leader: best[1].score,
              minShare,
            });
            continue;
          }
        }
        const holds = yearHolds(claim, known);
        if (holds === null) {
          uncertainClaims.push(definition.name);
        } else if (holds && claimedBy === null) {
          claimedBy = definition.name;
        }
      }
    }
    return {
      bucket: claimedBy ?? best[0],
      votes,
      leader: best[0],
      claimedBy,
      fromStoreGenre: false,
      yearUncertain: claimedBy === null && uncertainClaims.length > 0,
      uncertainClaims: claimedBy === null ? uncertainClaims : [],
      shortClaims: claimedBy === null ? shortShares.map((short) => short.claimer) : [],
      shortShares: claimedBy === null ? shortShares : [],
    };
  }
  const catchAll =
    fallbackGenre &&
    CATCH_ALL_APPLE_GENRES.has(fallbackGenre.trim().toLowerCase()) &&
    hasCuratedGenre(tags);
  return {
    bucket: catchAll ? null : bucketOf(fallbackGenre, vocabulary),
    votes,
    leader: null,
    claimedBy: null,
    fromStoreGenre: !catchAll && Boolean(fallbackGenre),
    yearUncertain: false,
    uncertainClaims: [],
    shortClaims: [],
    shortShares: [],
  };
}

/** The winning bucket for a record, or null when it carries no bucketable genre. */
export function primaryBucket(
  tags: TagScopes | undefined,
  fallbackGenre?: string | null,
  year?: YearEvidence | number | null,
  vocabulary: Vocabulary = defaultVocabulary(),
): string | null {
  return decideBucket(tags, fallbackGenre, year, vocabulary).bucket;
}

/** The most-counted curated genre, title-cased, for a song's `genre` field. */
export function topGenre(tags: TagScopes | undefined): string | null {
  for (const scope of ['recording', 'release_group', 'artist'] as const) {
    const best = (tags?.[scope] ?? [])
      .filter((tag) => tag.genre_mbid && !EXCLUDED_GENRES.has(tag.tag.toLowerCase()))
      .sort((a, b) => b.count - a.count)[0];
    if (best) {
      return genreLabel(best.tag);
    }
  }
  return null;
}
