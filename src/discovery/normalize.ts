/**
 * String matching between what ListenBrainz, Apple and a music server call the same record.
 *
 * These rules decide whether a suggestion is hidden as already owned or already heard, and
 * whether two suggestions are the same song, so they live apart from any I/O and are tested
 * on their own.
 */

/**
 * Where a credit stops naming the primary artist and starts naming collaborators.
 *
 * ListenBrainz spells the word out where a tag usually abbreviates it, so "Santana featuring
 * Rob Thomas" has to reduce to "Santana". Each separator is space-delimited so it cannot fire
 * inside a name: an unanchored "x" or "vs" would split "Malcolm X".
 */
export const CREDIT_SEPARATOR =
  /,|\s&\s|\s\/\s|\sfeaturing\s|\sfeat\.?\s|\sft\.?\s|\swith\s|\svs\.?\s/i;

/**
 * Lower case, no punctuation, no bracketed suffixes, no leading "the".
 *
 * "Self Esteem (2008 Remaster)" matches "Self Esteem", and "Offspring" matches "The
 * Offspring". Accented letters are folded to their base letter first, so "Beyoncé" and
 * "Beyonce" agree. Total over null and undefined: an unnameable record matches nothing.
 */
export function normalizeName(value: string | null | undefined): string {
  if (!value) {
    return '';
  }
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^the\s+/, '');
}

/**
 * The forms an artist credit might be stored under: the full credit and its lead artist.
 *
 * Splitting is one level deep on purpose; matching on any contributor would let a
 * compilation hide an unrelated track.
 */
export function artistVariants(artistName: string | null | undefined): string[] {
  if (!artistName) {
    return [];
  }
  const full = normalizeName(artistName);
  const lead = normalizeName(artistName.split(CREDIT_SEPARATOR)[0] ?? '');
  const variants = lead && lead !== full ? [full, lead] : [full];
  return variants.filter(Boolean);
}

/**
 * A song title without the suffixes stores add to one recording.
 *
 * "Song - Remastered 2011", "Song - Single Version" and "Song (Radio Edit)" all describe the
 * same performance for discovery purposes.
 */
export function normalizeTitle(value: string | null | undefined): string {
  if (!value) {
    return '';
  }
  const withoutDashSuffix = value.replace(
    /\s+-\s+.*\b(remaster(ed)?|version|edit|mono|stereo|single|mix|bonus|deluxe|edition)\b.*$/i,
    '',
  );
  return normalizeName(withoutDashSuffix);
}

/** The dedupe key for a track: normalized lead artist and title. */
export function matchKey(
  artist: string | null | undefined,
  title: string | null | undefined,
): string {
  const variants = artistVariants(artist);
  const lead = variants[variants.length - 1] ?? '';
  return `${lead}|${normalizeTitle(title)}`;
}

/** Every `artist|title` key a credit could be recorded under, for set lookups. */
export function trackKeys(
  artist: string | null | undefined,
  title: string | null | undefined,
): string[] {
  const normalizedTitle = normalizeTitle(title);
  if (!normalizedTitle) {
    return [];
  }
  return artistVariants(artist).map((variant) => `${variant}|${normalizedTitle}`);
}
