/**
 * Genres: display casing, the children's-music exclusion, and the bucket vocabulary that
 * genre playlists are built from.
 *
 * MusicBrainz knows about two thousand genres ("uk garage", "new orleans r&b"). A playlist per
 * fine genre would be too thin to fill, so each tag is folded into one of a short list of
 * buckets ("Electronic", "Hip Hop") by the rules in `BUCKET_RULES`. A record goes to the
 * bucket of its strongest curated tag, weighted by scope (`bucketVotes`). Rock is split into
 * Hard Rock, Classic Rock and the remaining Rock; the bare tag "rock" sides with whichever of
 * the two specific ones a record leans to. "pop rock" counts for Pop, but a record from 1989
 * or earlier that Pop would win goes to Classic Rock when it also carries a Classic Rock tag
 * ("soft rock", "yacht rock"). Apple's broad genre names ("Alternative", "Pop", "Rock") decide
 * a bucket only for records with no curated genre at all.
 */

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

interface BucketRule {
  bucket: string;
  /** Tested against the lower-case MusicBrainz genre or Apple genre name. */
  pattern: RegExp;
  /** A broader bucket this one splits off from (Hard Rock and Classic Rock from Rock). */
  parent?: string;
  /**
   * A tag too broad to choose among the children of this parent ("rock"). It
   * votes for the leading child when the record has a vote for any child of the parent, and
   * for `bucket` otherwise. Nearly every rock record carries "rock", so it must not outvote
   * "hard rock" or "soft rock" on its own.
   */
  sidesWith?: string;
  /**
   * An era the bucket claims from another: a record that `from` would win, released in
   * `until` or earlier, goes to this bucket when it has any vote for it. Records from the
   * 1970s and 1980s tagged "soft rock" or "yacht rock" carry "pop" as their strongest tag.
   */
  takesOver?: { from: string; until: number };
}

/**
 * Fine genre to bucket, first matching rule wins.
 *
 * Ordered from specific to broad: "nu metal" must land in Hard Rock before the Metal rule sees
 * it, "blues rock" in Classic Rock before Blues, "pop punk" in Punk before Pop, and
 * "indie rock" in Indie before Rock. "pop soul" belongs to Pop, so the R&B rule skips it.
 */
const BUCKET_RULES: BucketRule[] = [
  { bucket: 'Rock', pattern: /^rock$/, sidesWith: 'Rock' },
  // "pop rock" is pop first; an older record tagged "soft rock" too is claimed by Classic Rock.
  { bucket: 'Pop', pattern: /^pop rock$/ },
  {
    bucket: 'Hard Rock',
    parent: 'Rock',
    pattern: /^(hard rock|post-grunge|grunge|alternative metal|nu metal|stoner rock)$/,
  },
  {
    bucket: 'Classic Rock',
    parent: 'Rock',
    takesOver: { from: 'Pop', until: 1989 },
    pattern:
      /^(classic rock|soft rock|yacht rock|glam rock|arena rock|aor|rock and roll|rock & roll|blues rock|blues-rock|southern rock|heartland rock|progressive rock|prog-rock\/art rock|art rock|symphonic rock|psychedelic rock|roots rock)$/,
  },
  { bucket: 'Metal', pattern: /metal|grindcore|djent|deathcore|sludge/ },
  { bucket: 'Punk', pattern: /punk|hardcore|\bemo\b|screamo|\boi\b/ },
  { bucket: 'Hip Hop', pattern: /hip[ -]?hop|\brap\b|\btrap\b|\bdrill\b|grime|boom bap/ },
  {
    bucket: 'Electronic',
    pattern:
      /electro|techno|house|trance|edm|dubstep|drum and bass|jungle|idm|synth|ambient|downtempo|breakbeat|uk garage|2-step|chillwave|dance|club|bass music|vaporwave|trip hop/,
  },
  {
    bucket: 'R&B and Soul',
    pattern: /r&b|(?<!pop )soul|funk|motown|new jack swing|quiet storm|disco/,
  },
  { bucket: 'Jazz', pattern: /jazz|bebop|swing|big band|bossa nova/ },
  { bucket: 'Blues', pattern: /blues/ },
  { bucket: 'Country', pattern: /country|bluegrass|honky tonk|americana/ },
  { bucket: 'Folk', pattern: /folk|singer.?songwriter|acoustic/ },
  {
    bucket: 'Classical',
    pattern:
      /classical|baroque|romantic era|opera|orchestral|chamber music|symphon|choral|minimalism|contemporary classical/,
  },
  { bucket: 'Reggae', pattern: /reggae|dancehall|rocksteady|\bska\b|\bdub\b/ },
  {
    bucket: 'Latin',
    pattern:
      /latin|reggaeton|salsa|cumbia|bachata|merengue|tango|bolero|samba|mpb|sertanejo|corrido|regional mexican|banda/,
  },
  { bucket: 'Soundtrack', pattern: /soundtrack|score|video game music|musical|show tunes/ },
  {
    bucket: 'Indie',
    pattern: /indie|shoegaze|dream pop|lo-fi|bedroom pop|jangle|twee|post-punk revival/,
  },
  {
    bucket: 'Rock',
    pattern: /rock|britpop|psychedelic|garage|alternative|new wave|post-punk|krautrock|prog/,
  },
  { bucket: 'Pop', pattern: /pop|schlager|easy listening|adult contemporary/ },
  {
    bucket: 'World',
    pattern: /afrobeat|afro|highlife|k-pop|j-pop|world|celtic|flamenco|fado|qawwali|bhangra/,
  },
];

function ruleFor(genre: string | null | undefined): BucketRule | null {
  if (!genre) {
    return null;
  }
  const lowered = genre.toLowerCase();
  return BUCKET_RULES.find((rule) => rule.pattern.test(lowered)) ?? null;
}

/** The bucket a fine genre belongs to, or null when no rule claims it. */
export function bucketOf(genre: string | null | undefined): string | null {
  return ruleFor(genre)?.bucket ?? null;
}

/** All bucket names, for validating an explicit genre list. */
export const BUCKETS: readonly string[] = [...new Set(BUCKET_RULES.map((rule) => rule.bucket))];

/** Finds the bucket a user-written genre name refers to, case-insensitively. */
export function findBucket(name: string): string | null {
  const lowered = name.trim().toLowerCase();
  return BUCKETS.find((bucket) => bucket.toLowerCase() === lowered) ?? bucketOf(lowered);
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
 * song itself; artist tags weigh least because a long career covers several genres. Broad
 * tags ("rock") are handed to the leading child (see `BucketRule.sidesWith`).
 */
export function bucketVotes(tags: TagScopes | undefined): Map<string, BucketVote> {
  const votes = new Map<string, BucketVote>();
  /** Votes of broad tags, by the rule that holds them, until the children are known. */
  const broad = new Map<BucketRule, BucketVote>();
  for (const scope of ['recording', 'release_group', 'artist'] as const) {
    const strongest = new Map<string, number>();
    const strongestBroad = new Map<BucketRule, number>();
    for (const tag of tags?.[scope] ?? []) {
      const rule = tag.genre_mbid ? ruleFor(tag.tag) : null;
      if (!rule) {
        continue;
      }
      const points = SCOPE_WEIGHT[scope] * Math.max(1, tag.count);
      if (rule.sidesWith) {
        strongestBroad.set(rule, Math.max(strongestBroad.get(rule) ?? 0, points));
        const current = broad.get(rule) ?? { score: 0, sum: 0 };
        broad.set(rule, { score: current.score, sum: current.sum + points });
      } else {
        strongest.set(rule.bucket, Math.max(strongest.get(rule.bucket) ?? 0, points));
        addVote(votes, rule.bucket, { score: 0, sum: points });
      }
    }
    for (const [bucket, points] of strongest) {
      addVote(votes, bucket, { score: points, sum: 0 });
    }
    for (const [rule, points] of strongestBroad) {
      const current = broad.get(rule) ?? { score: 0, sum: 0 };
      broad.set(rule, { score: current.score + points, sum: current.sum });
    }
  }
  for (const [rule, vote] of broad) {
    const children = [...votes].filter(
      ([bucket]) =>
        BUCKET_RULES.find((child) => child.bucket === bucket)?.parent === rule.sidesWith,
    );
    addVote(votes, leading(children)?.[0] ?? rule.bucket, vote);
  }
  return votes;
}

/** True when any tag is a curated genre, bucketed or not. */
function hasCuratedGenre(tags: TagScopes | undefined): boolean {
  return ['recording', 'release_group', 'artist'].some((scope) =>
    (tags?.[scope as keyof TagScopes] ?? []).some((tag) => tag.genre_mbid),
  );
}

/**
 * The winning bucket for a record, or null when it carries no bucketable genre. `year` lets a
 * bucket claim an era (`BucketRule.takesOver`). The store genre decides only without curated
 * tags, and Apple's catch-all names only when the record has no curated genre at all.
 */
export function primaryBucket(
  tags: TagScopes | undefined,
  fallbackGenre?: string | null,
  year?: number | null,
): string | null {
  const votes = bucketVotes(tags);
  const best = leading(votes);
  if (best) {
    const claim = BUCKET_RULES.find(
      (rule) =>
        rule.takesOver?.from === best[0] &&
        year != null &&
        year <= rule.takesOver.until &&
        votes.has(rule.bucket),
    );
    return claim?.bucket ?? best[0];
  }
  if (
    fallbackGenre &&
    CATCH_ALL_APPLE_GENRES.has(fallbackGenre.trim().toLowerCase()) &&
    hasCuratedGenre(tags)
  ) {
    return null;
  }
  return bucketOf(fallbackGenre);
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
