/**
 * Deciding whether a store's search hit is the song that was asked for.
 *
 * Text search returns covers, karaoke versions and live cuts alongside the original, and a
 * wrong preview is worse than none: the user hears a tribute act and stars it. A hit must
 * match the artist, closely match the title, and not be an obviously different version.
 */
import { artistVariants, normalizeName, normalizeTitle } from '../discovery/normalize.ts';

export interface StoreHit {
  artist: string;
  title: string;
  album: string;
  /** The store's release date (ISO), when it gives one; read only by `pickOriginal`. */
  released?: string | null;
}

export interface Wanted {
  artist: string;
  title: string;
  album?: string | null;
  /** The hit must carry the words of the title's version ("extended mix"), see `versionWords`. */
  exactVersion?: boolean;
}

function words(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * The words naming a title's version: those in brackets and after a " - ", leaving out a
 * featured-artist credit. "Dogs (early version rough mix)" gives early, version, rough, mix;
 * "Song (feat. X)" gives none.
 */
export function versionWords(title: string): string[] {
  const parts = [...title.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map(
    (match) => match[1] ?? match[2] ?? '',
  );
  const dash = /\s-\s(.+)$/.exec(title.replace(/\(([^)]*)\)|\[([^\]]*)\]/g, ''));
  if (dash?.[1]) {
    parts.push(dash[1]);
  }
  return [
    ...new Set(
      parts.filter((part) => !/^\s*(feat\.?|ft\.?|featuring|with)\b/i.test(part)).flatMap(words),
    ),
  ];
}

/** Words that mark a different version, when the requested title does not contain them. */
const VERSION_MARKERS: Array<[name: string, pattern: RegExp]> = [
  ['karaoke', /karaoke/i],
  ['tribute', /tribute/i],
  ['made famous', /made famous|as made popular|originally (performed|by)|in the style of/i],
  ['cover', /\bcover(ed)? (version|by)\b/i],
  ['lullaby', /lullab(y|ies)|rockabye|music box/i],
  ['8-bit', /\b8[- ]bit\b|chiptune version/i],
  ['instrumental', /\binstrumental\b/i],
  ['remix', /\bremix\b|\bre-?mixed\b/i],
  ['acoustic', /\(acoustic|acoustic version|- acoustic\b/i],
  ['demo', /\(demo\b|- demo\b|demo version/i],
  ['sped up', /sped up|slowed|nightcore/i],
  // An artist's later remake of its own hit, sold beside the original under the same name.
  ['re-recorded', /\bre-?record(ed|ing)?\b|\bnew recording\b/i],
];

/** Live recordings, recognised by how stores label them rather than any use of the word. */
const LIVE_MARKER =
  /\(live\b|\[live\b|- live\b|\blive (at|from|in|on|session|version)\b|\bunplugged\b/i;

/** Why a hit is the wrong version, or null when it is acceptable. */
export function versionMismatch(hit: StoreHit, wanted: Wanted): string | null {
  const wantedText = `${wanted.artist} ${wanted.title} ${wanted.album ?? ''}`;
  const hitText = `${hit.artist} ${hit.title} ${hit.album}`;
  for (const [name, pattern] of VERSION_MARKERS) {
    if (pattern.test(hitText) && !pattern.test(wantedText)) {
      return name;
    }
  }
  const wantedLive = LIVE_MARKER.test(`${wanted.title} ${wanted.album ?? ''}`);
  if (!wantedLive && (LIVE_MARKER.test(hit.title) || LIVE_MARKER.test(hit.album))) {
    return 'live';
  }
  return null;
}

/** True when any credit form of the hit's artist matches any form of the wanted artist. */
export function artistMatches(hitArtist: string, wantedArtist: string): boolean {
  const hit = artistVariants(hitArtist);
  const wanted = artistVariants(wantedArtist);
  if (hit.length === 0 || wanted.length === 0) {
    return false;
  }
  return hit.some((h) => wanted.includes(h));
}

function tokens(value: string): Set<string> {
  return new Set(value.split(' ').filter(Boolean));
}

/**
 * Titles match when they normalize to the same string, when one is the other plus a short
 * tail (a store adding "Pt. 1"), or when their words overlap by at least 80 percent.
 */
export function titleMatches(hitTitle: string, wantedTitle: string): boolean {
  const hit = normalizeTitle(hitTitle);
  const wanted = normalizeTitle(wantedTitle);
  if (!hit || !wanted) {
    return false;
  }
  if (hit === wanted) {
    return true;
  }
  if (normalizeName(hitTitle) === normalizeName(wantedTitle)) {
    return true;
  }
  const a = tokens(hit);
  const b = tokens(wanted);
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) {
      shared += 1;
    }
  }
  return shared / Math.max(a.size, b.size) >= 0.8;
}

/** The hits that are the song asked for: its artist, a close title, no other version. */
function acceptableHits<T extends StoreHit>(hits: T[], wanted: Wanted): T[] {
  const version = wanted.exactVersion ? versionWords(wanted.title) : [];
  return hits.filter((hit) => {
    const hitWords = new Set(words(hit.title));
    return (
      artistMatches(hit.artist, wanted.artist) &&
      titleMatches(hit.title, wanted.title) &&
      versionMismatch(hit, wanted) === null &&
      version.every((word) => hitWords.has(word))
    );
  });
}

/**
 * The acceptable hit the store dates earliest, the store's order between equal dates; a hit
 * with no date comes last. An artist's later remake is often sold under the same title with
 * no marker in its name (a 1989 film soundtrack's "Great Balls of Fire"), and the store dates
 * it by that release, while compilations of the original keep the original's date.
 */
export function pickOriginal<T extends StoreHit>(hits: T[], wanted: Wanted): T | null {
  const acceptable = acceptableHits(hits, wanted);
  const dated = (hit: T) => hit.released?.slice(0, 10) || '9999';
  return (
    acceptable.reduce<T | null>(
      (best, hit) => (best === null || dated(hit) < dated(best) ? hit : best),
      null,
    ) ?? null
  );
}

/** The first acceptable hit, preferring an identical title, then one equal after suffixes are dropped. */
export function pickHit<T extends StoreHit>(hits: T[], wanted: Wanted): T | null {
  const acceptable = acceptableHits(hits, wanted);
  const exact = normalizeName(wanted.title);
  const wantedTitle = normalizeTitle(wanted.title);
  return (
    acceptable.find((hit) => normalizeName(hit.title) === exact) ??
    acceptable.find((hit) => normalizeTitle(hit.title) === wantedTitle) ??
    acceptable[0] ??
    null
  );
}
