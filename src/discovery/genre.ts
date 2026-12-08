/**
 * Genres: display casing, the children's-music exclusion, and the bucket vocabulary that
 * genre playlists are built from.
 *
 * MusicBrainz knows about two thousand genres ("uk garage", "new orleans r&b"). A playlist per
 * fine genre would be too thin to fill, so each tag is folded into one of a short list of
 * buckets ("Electronic", "Hip Hop") by the rules in `BUCKET_RULES`.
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

/**
 * Fine genre to bucket, first matching rule wins.
 *
 * Ordered from specific to broad: "pop punk" must land in Punk before the Pop rule sees it,
 * and "indie rock" in Indie before Rock does. The patterns are tested against the lower-case
 * MusicBrainz genre or Apple genre name.
 */
const BUCKET_RULES: Array<[bucket: string, pattern: RegExp]> = [
  ['Metal', /metal|grindcore|djent|deathcore|sludge/],
  ['Punk', /punk|hardcore|\bemo\b|screamo|\boi\b/],
  ['Hip Hop', /hip[ -]?hop|\brap\b|\btrap\b|\bdrill\b|grime|boom bap/],
  [
    'Electronic',
    /electro|techno|house|trance|edm|dubstep|drum and bass|jungle|idm|synth|ambient|downtempo|breakbeat|uk garage|2-step|chillwave|dance|club|bass music|vaporwave|trip hop/,
  ],
  ['R&B and Soul', /r&b|soul|funk|motown|new jack swing|quiet storm|disco/],
  ['Jazz', /jazz|bebop|swing|big band|bossa nova/],
  ['Blues', /blues/],
  ['Country', /country|bluegrass|honky tonk|americana/],
  ['Folk', /folk|singer.?songwriter|acoustic/],
  [
    'Classical',
    /classical|baroque|romantic era|opera|orchestral|chamber music|symphon|choral|minimalism|contemporary classical/,
  ],
  ['Reggae', /reggae|dancehall|rocksteady|\bska\b|\bdub\b/],
  [
    'Latin',
    /latin|reggaeton|salsa|cumbia|bachata|merengue|tango|bolero|samba|mpb|sertanejo|corrido|regional mexican|banda/,
  ],
  ['Soundtrack', /soundtrack|score|video game music|musical|show tunes/],
  ['Indie', /indie|shoegaze|dream pop|lo-fi|bedroom pop|jangle|twee|post-punk revival/],
  ['Rock', /rock|grunge|britpop|psychedelic|garage|alternative|new wave|post-punk|krautrock|prog/],
  ['Pop', /pop|schlager|easy listening|adult contemporary/],
  ['World', /afrobeat|afro|highlife|k-pop|j-pop|world|celtic|flamenco|fado|qawwali|bhangra/],
];

/** The bucket a fine genre belongs to, or null when no rule claims it. */
export function bucketOf(genre: string | null | undefined): string | null {
  if (!genre) {
    return null;
  }
  const lowered = genre.toLowerCase();
  for (const [bucket, pattern] of BUCKET_RULES) {
    if (pattern.test(lowered)) {
      return bucket;
    }
  }
  return null;
}

/** All bucket names, for validating an explicit genre list. */
export const BUCKETS: readonly string[] = BUCKET_RULES.map(([bucket]) => bucket);

/** Finds the bucket a user-written genre name refers to, case-insensitively. */
export function findBucket(name: string): string | null {
  const lowered = name.trim().toLowerCase();
  return BUCKETS.find((bucket) => bucket.toLowerCase() === lowered) ?? bucketOf(lowered);
}

/** How much a tag at each scope counts towards a record's bucket. */
const SCOPE_WEIGHT = { recording: 3, release_group: 2, artist: 1 } as const;

/**
 * Weighted bucket votes for a record, from its curated genre tags.
 *
 * Recording tags weigh most because they describe the song itself; artist tags weigh least
 * because a long career covers several genres.
 */
export function bucketVotes(tags: TagScopes | undefined): Map<string, number> {
  const votes = new Map<string, number>();
  if (!tags) {
    return votes;
  }
  for (const scope of ['recording', 'release_group', 'artist'] as const) {
    for (const tag of tags[scope] ?? []) {
      if (!tag.genre_mbid) {
        continue;
      }
      const bucket = bucketOf(tag.tag);
      if (bucket) {
        votes.set(bucket, (votes.get(bucket) ?? 0) + SCOPE_WEIGHT[scope] * Math.max(1, tag.count));
      }
    }
  }
  return votes;
}

/** The winning bucket for a record, or null when it carries no bucketable genre. */
export function primaryBucket(
  tags: TagScopes | undefined,
  fallbackGenre?: string | null,
): string | null {
  let best: string | null = null;
  let bestScore = 0;
  for (const [bucket, score] of bucketVotes(tags)) {
    if (score > bestScore) {
      best = bucket;
      bestScore = score;
    }
  }
  return best ?? bucketOf(fallbackGenre);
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
