/**
 * Genre playlist definitions: the `playlists` key of the config file, and the older settings
 * (`SD_GENRE_MODE`, the `genres` list, `SD_GENRE_PLAYLISTS`) read as the same definitions.
 *
 * An entry is either one playlist of one or more genres:
 *
 *   { "genre": "Classic Rock" }
 *   { "name": "Chill", "genres": ["Folk", "Jazz"], "years": { "from": 1960, "to": 1989 },
 *     "size": 25, "minTracks": 10, "id": "pl-chill", "color": "#3B6E8F", "shared": true }
 *
 * or the user's top genres, each its own playlist: { "auto": "topGenres", "count": 4 }, or
 * new releases ({ "newReleases": {} }), or a fixed list of exact tracks:
 *
 *   { "name": "Fifties", "fixed": [{ "artist": "The Penguins", "title": "Earth Angel" }] }
 *
 * A genre entry may mix eras, by first-release year: "eras": [{ "from": 2020, "share": 0.75 },
 * { "to": 1999, "max": 0.1 }] (see `selectByEras` in build.ts), and describe the list for the
 * AI review: "brief": "bright, current, hooks first".
 *
 * Any entry may keep its built order when SD_AI_ENERGY_ORDER orders playlists by energy:
 * "energyOrder": false (for an "auto" entry, every playlist it makes).
 *
 * Any entry may reset on its own day: "refresh": { "day": "fri", "hour": 5 } ("hour" is
 * optional); without it the playlist follows SD_REFRESH_DAY and SD_REFRESH_HOUR.
 *
 * The name defaults to "Discover: <Genre>" for one genre, and the id to "pl-" and the name
 * in lower case with dashes, so "Discover: Hip Hop" is "pl-discover-hip-hop", the id clients
 * have pinned. Size and minimum default to SD_GENRE_PLAYLIST_SIZE and SD_GENRE_MIN_TRACKS.
 */
import {
  genrePlaylistId,
  genrePlaylistName,
  type Era,
  type FixedTrack,
  type GenrePlaylistSpec,
  type SeededSettings,
} from './build.ts';
import { findBucket } from './genre.ts';
import { matchKey } from './normalize.ts';
import { parseScheduleDay } from '../scheduler.ts';
import type { Vocabulary } from './vocabulary.ts';

/** A playlist definition problem; the message names the entry. */
export class PlaylistSpecError extends Error {
  override name = 'PlaylistSpecError';
}

/** Ids the server's own playlists use. */
const RESERVED_IDS = new Set(['pl-discover-weekly', 'pl-weekly-exploration', 'pl-earlier-picks']);

const KEYS = new Set([
  'name',
  'genre',
  'genres',
  'years',
  'size',
  'minTracks',
  'id',
  'color',
  'shared',
  'seeds',
  'tagRadio',
  'refresh',
  'energyOrder',
  'eras',
  'brief',
  'seeded',
]);

/** `"refresh": { "day": "fri", "hour": 5 }`, the hour optional; undefined when not given. */
function parseRefresh(
  value: unknown,
  label: string,
): { day: number | 'daily'; hour: number | null } | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new PlaylistSpecError(`${label}: "refresh" must be { "day": "fri", "hour": 5 }`);
  }
  for (const key of Object.keys(record)) {
    if (key !== 'day' && key !== 'hour') {
      throw new PlaylistSpecError(`${label}: "refresh.${key}" is not a setting`);
    }
  }
  const day = typeof record.day === 'string' ? parseScheduleDay(record.day) : null;
  if (day === null) {
    throw new PlaylistSpecError(`${label}: "refresh.day" must be a weekday (mon..sun) or "daily"`);
  }
  const hour = record.hour;
  if (
    hour !== undefined &&
    (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23)
  ) {
    throw new PlaylistSpecError(`${label}: "refresh.hour" must be a whole number from 0 to 23`);
  }
  return { day, hour: (hour as number | undefined) ?? null };
}

export interface PlaylistDefaults {
  size: number;
  minTracks: number;
}

/** "pl-" and the name in lower case, every run of other characters a dash. */
export function playlistIdFor(name: string): string {
  return `pl-${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;
}

function count(
  value: unknown,
  where: string,
  key: string,
  fallback: number,
  min: number,
  max = 500,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new PlaylistSpecError(`${where}: "${key}" must be a whole number from ${min} to ${max}`);
  }
  return value;
}

/** The most days of fresh releases ListenBrainz serves; a longer request is refused. */
const FRESH_RELEASE_DAYS = 90;

function year(value: unknown, where: string, key: string, prefix = 'years.'): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 3000) {
    throw new PlaylistSpecError(`${where}: "${prefix}${key}" must be a year`);
  }
  return value;
}

/** Reads the config file's `playlists` list. */
export function parsePlaylists(
  value: unknown,
  defaults: PlaylistDefaults,
  vocabulary: Vocabulary,
): GenrePlaylistSpec[] {
  if (!Array.isArray(value)) {
    throw new PlaylistSpecError('playlists must be a list');
  }
  const specs = value.map((entry, index) =>
    parseEntry(entry, `playlists[${index}]`, defaults, vocabulary),
  );
  const ids = new Set<string>();
  let autos = 0;
  let news = 0;
  for (const [index, spec] of specs.entries()) {
    if (spec.kind === 'newReleases' && ++news > 1) {
      throw new PlaylistSpecError(`playlists[${index}]: only one "newReleases" entry is allowed`);
    }
    if (spec.kind === 'auto') {
      autos += 1;
      if (autos > 1) {
        throw new PlaylistSpecError(`playlists[${index}]: only one "auto" entry is allowed`);
      }
      continue;
    }
    if (ids.has(spec.id) || RESERVED_IDS.has(spec.id)) {
      throw new PlaylistSpecError(`playlist "${spec.name}": the id "${spec.id}" is already used`);
    }
    ids.add(spec.id);
  }
  return specs;
}

function parseEntry(
  entry: unknown,
  where: string,
  defaults: PlaylistDefaults,
  vocabulary: Vocabulary,
): GenrePlaylistSpec {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new PlaylistSpecError(`${where} must be an object`);
  }
  const record = entry as Record<string, unknown>;
  if (record.newReleases !== undefined) {
    return parseNewReleases(record, where, defaults);
  }
  if (record.fixed !== undefined) {
    return parseFixed(record, where);
  }
  if (record.auto !== undefined) {
    if (record.auto !== 'topGenres') {
      throw new PlaylistSpecError(`${where}: "auto" must be "topGenres"`);
    }
    for (const key of Object.keys(record)) {
      if (!['auto', 'count', 'size', 'minTracks', 'refresh', 'energyOrder'].includes(key)) {
        throw new PlaylistSpecError(`${where}: "${key}" is not a setting of an "auto" entry`);
      }
    }
    return {
      kind: 'auto',
      count: count(record.count, where, 'count', 4, 1),
      size: count(record.size, where, 'size', defaults.size, 1),
      minTracks: count(record.minTracks, where, 'minTracks', defaults.minTracks, 0),
      ...withRefresh(parseRefresh(record.refresh, where)),
      ...withEnergyOrder(record.energyOrder, where),
    };
  }
  for (const key of Object.keys(record)) {
    if (!KEYS.has(key)) {
      throw new PlaylistSpecError(`${where}: "${key}" is not a playlist setting`);
    }
  }
  if ((record.genre === undefined) === (record.genres === undefined)) {
    throw new PlaylistSpecError(`${where}: give "genre" or "genres", one of the two`);
  }
  const named = record.genres ?? [record.genre];
  if (!Array.isArray(named) || named.length === 0 || named.some((g) => typeof g !== 'string')) {
    throw new PlaylistSpecError(`${where}: "genres" must be a list of genre names`);
  }
  const genres = (named as string[]).map((name) => {
    const definition = vocabulary.byName(name);
    if (!definition) {
      throw new PlaylistSpecError(`${where}: "${name}" is not a genre definition`);
    }
    return definition.name;
  });
  if (record.name !== undefined && (typeof record.name !== 'string' || !record.name.trim())) {
    throw new PlaylistSpecError(`${where}: "name" must be text`);
  }
  if (record.name === undefined && genres.length > 1) {
    throw new PlaylistSpecError(`${where}: a playlist of several genres needs a "name"`);
  }
  const name =
    (record.name as string | undefined)?.trim() ?? genrePlaylistName(genres[0] as string);
  const label = `playlist "${name}"`;
  let years: { from: number | null; to: number | null } | null = null;
  if (record.years !== undefined) {
    const range = record.years as Record<string, unknown> | null;
    if (!range || typeof range !== 'object' || Array.isArray(range)) {
      throw new PlaylistSpecError(`${label}: "years" must be { "from": year, "to": year }`);
    }
    years = { from: year(range.from, label, 'from'), to: year(range.to, label, 'to') };
    if (years.from === null && years.to === null) {
      throw new PlaylistSpecError(`${label}: "years" needs "from", "to" or both`);
    }
    if (years.from !== null && years.to !== null && years.from > years.to) {
      throw new PlaylistSpecError(`${label}: "years.from" is after "years.to"`);
    }
  }
  if (
    record.id !== undefined &&
    (typeof record.id !== 'string' || !/^pl-[a-z0-9-]+$/.test(record.id))
  ) {
    throw new PlaylistSpecError(`${label}: "id" must look like "pl-my-playlist"`);
  }
  if (
    record.color !== undefined &&
    (typeof record.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(record.color))
  ) {
    throw new PlaylistSpecError(`${label}: "color" must be #rrggbb`);
  }
  const eras = record.eras === undefined ? undefined : parseEras(record.eras, label, years);
  if (
    record.brief !== undefined &&
    (typeof record.brief !== 'string' || !record.brief.trim() || record.brief.length > 500)
  ) {
    throw new PlaylistSpecError(`${label}: "brief" must be text of at most 500 characters`);
  }
  for (const key of ['shared', 'tagRadio'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'boolean') {
      throw new PlaylistSpecError(`${label}: "${key}" must be true or false`);
    }
  }
  // A shared playlist may take songs other playlists hold; a seeded one offers only its own.
  if (record.seeded !== undefined && record.shared === true) {
    throw new PlaylistSpecError(`${label}: a "seeded" playlist cannot be "shared"`);
  }
  return {
    kind: 'genre',
    id: (record.id as string | undefined) ?? playlistIdFor(name),
    name,
    genres,
    years,
    size: count(record.size, label, 'size', defaults.size, 1),
    minTracks: count(record.minTracks, label, 'minTracks', defaults.minTracks, 0),
    shared: record.shared === true,
    color: (record.color as string | undefined) ?? null,
    seeds: count(record.seeds, label, 'seeds', 5, 0),
    tagRadio: record.tagRadio !== false,
    ...(eras ? { eras } : {}),
    ...(record.brief !== undefined ? { brief: (record.brief as string).trim() } : {}),
    ...(record.seeded !== undefined ? { seeded: parseSeeded(record.seeded, label) } : {}),
    ...withRefresh(parseRefresh(record.refresh, label)),
    ...withEnergyOrder(record.energyOrder, label),
  };
}

/**
 * `"seeded": { "artists": ["Elvis Presley", ...], "library": true, "startedBy": 2000,
 * "styleCap": 0.5 }`: see `SeededSettings`. Only `artists` is required.
 */
function parseSeeded(value: unknown, label: string): SeededSettings {
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new PlaylistSpecError(`${label}: "seeded" must be { "artists": [...] }`);
  }
  for (const key of Object.keys(record)) {
    if (!['artists', 'library', 'startedBy', 'styleCap'].includes(key)) {
      throw new PlaylistSpecError(`${label}: "seeded.${key}" is not a setting`);
    }
  }
  const artists = record.artists;
  if (
    !Array.isArray(artists) ||
    artists.length === 0 ||
    !artists.every((name) => typeof name === 'string' && name.trim())
  ) {
    throw new PlaylistSpecError(`${label}: "seeded.artists" must list artist names`);
  }
  if (record.library !== undefined && typeof record.library !== 'boolean') {
    throw new PlaylistSpecError(`${label}: "seeded.library" must be true or false`);
  }
  return {
    artists: (artists as string[]).map((name) => name.trim()),
    library: record.library === true,
    startedBy: year(record.startedBy, label, 'startedBy', 'seeded.'),
    styleCap: fraction(record.styleCap, `${label}: "seeded.styleCap"`),
  };
}

/** A fraction from 0 to 1, or null when not given. */
function fraction(value: unknown, where: string): number | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new PlaylistSpecError(`${where} must be a number from 0 to 1`);
  }
  return value;
}

/**
 * `"eras": [{ "from": 2020, "share": 0.75 }, { "to": 1999, "max": 0.1 }]`: year ranges (either
 * end open) that do not overlap and lie inside `years`, each with a `share` to fill first, a
 * `max` it may take, or both, as fractions of the size; the shares add up to 1 at most.
 */
function parseEras(
  value: unknown,
  label: string,
  years: { from: number | null; to: number | null } | null,
): Era[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PlaylistSpecError(`${label}: "eras" must be a list of { "from", "to", "share" }`);
  }
  const eras = value.map((entry, index): Era => {
    const where = `${label}: eras[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PlaylistSpecError(`${where} must be an object`);
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!['from', 'to', 'share', 'max'].includes(key)) {
        throw new PlaylistSpecError(`${where}: "${key}" is not an era setting`);
      }
    }
    const from = year(record.from, where, 'from', '');
    const to = year(record.to, where, 'to', '');
    if (from === null && to === null) {
      throw new PlaylistSpecError(`${where} needs "from", "to" or both`);
    }
    if (from !== null && to !== null && from > to) {
      throw new PlaylistSpecError(`${where} ends before it starts`);
    }
    const share = fraction(record.share, `${where}: "share"`);
    const max = fraction(record.max, `${where}: "max"`);
    if (share === null && max === null) {
      throw new PlaylistSpecError(`${where} needs "share", "max" or both`);
    }
    if (share !== null && max !== null && max < share) {
      throw new PlaylistSpecError(`${where}: "max" is below its "share"`);
    }
    if (
      years &&
      ((years.from !== null && (to ?? Number.POSITIVE_INFINITY) < years.from) ||
        (years.to !== null && (from ?? Number.NEGATIVE_INFINITY) > years.to))
    ) {
      throw new PlaylistSpecError(`${where} lies outside "years"`);
    }
    return { from, to, share: share ?? 0, max };
  });
  const total = eras.reduce((sum, era) => sum + era.share, 0);
  if (total > 1 + 1e-9) {
    throw new PlaylistSpecError(`${label}: the eras' shares add up to more than 1`);
  }
  for (const [index, era] of eras.entries()) {
    for (const other of eras.slice(index + 1)) {
      const start = Math.max(era.from ?? -Infinity, other.from ?? -Infinity);
      const end = Math.min(era.to ?? Infinity, other.to ?? Infinity);
      if (start <= end) {
        throw new PlaylistSpecError(`${label}: eras overlap`);
      }
    }
  }
  return eras;
}

/** `"energyOrder": false` opts a playlist out of the energy order; true is the default. */
function withEnergyOrder(value: unknown, label: string): { energyOrder?: false } {
  if (value === undefined || value === true) {
    return {};
  }
  if (value !== false) {
    throw new PlaylistSpecError(`${label}: "energyOrder" must be true or false`);
  }
  return { energyOrder: false };
}

function withRefresh(refresh: { day: number | 'daily'; hour: number | null } | undefined): {
  refresh?: { day: number | 'daily'; hour: number | null };
} {
  return refresh ? { refresh } : {};
}

/**
 * `{ "newReleases": { "days": 7, "size": 50, "perArtist": 2, "minListens": 1,
 * "recentListens": 5, "recentDays": 365, "fillFromYear": true } }` with an optional name, id,
 * minTracks and color; every setting has that default. `days` is at most 90, the most
 * ListenBrainz serves.
 */
function parseNewReleases(
  record: Record<string, unknown>,
  where: string,
  defaults: PlaylistDefaults,
): GenrePlaylistSpec {
  for (const key of Object.keys(record)) {
    if (
      !['newReleases', 'name', 'id', 'minTracks', 'color', 'refresh', 'energyOrder'].includes(key)
    ) {
      throw new PlaylistSpecError(`${where}: "${key}" is not a setting of a "newReleases" entry`);
    }
  }
  const settings = record.newReleases;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new PlaylistSpecError(`${where}: "newReleases" must be an object (it may be empty)`);
  }
  const s = settings as Record<string, unknown>;
  for (const key of Object.keys(s)) {
    if (
      ![
        'days',
        'size',
        'perArtist',
        'minListens',
        'recentListens',
        'recentDays',
        'fillFromYear',
      ].includes(key)
    ) {
      throw new PlaylistSpecError(`${where}: "newReleases.${key}" is not a setting`);
    }
  }
  if (s.fillFromYear !== undefined && typeof s.fillFromYear !== 'boolean') {
    throw new PlaylistSpecError(`${where}: "newReleases.fillFromYear" must be true or false`);
  }
  if (record.name !== undefined && (typeof record.name !== 'string' || !record.name.trim())) {
    throw new PlaylistSpecError(`${where}: "name" must be text`);
  }
  const name = (record.name as string | undefined)?.trim() ?? 'New Releases';
  const label = `playlist "${name}"`;
  if (
    record.id !== undefined &&
    (typeof record.id !== 'string' || !/^pl-[a-z0-9-]+$/.test(record.id))
  ) {
    throw new PlaylistSpecError(`${label}: "id" must look like "pl-my-playlist"`);
  }
  if (
    record.color !== undefined &&
    (typeof record.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(record.color))
  ) {
    throw new PlaylistSpecError(`${label}: "color" must be #rrggbb`);
  }
  void defaults;
  return {
    kind: 'newReleases',
    id: (record.id as string | undefined) ?? playlistIdFor(name),
    name,
    days: count(s.days, label, 'newReleases.days', 7, 1, FRESH_RELEASE_DAYS),
    size: count(s.size, label, 'newReleases.size', 50, 1),
    perArtist: count(s.perArtist, label, 'newReleases.perArtist', 2, 1),
    minListens: count(s.minListens, label, 'newReleases.minListens', 1, 0),
    recentListens: count(s.recentListens, label, 'newReleases.recentListens', 5, 0),
    recentDays: count(s.recentDays, label, 'newReleases.recentDays', 365, 1),
    fillFromYear: s.fillFromYear !== false,
    minTracks: count(record.minTracks, label, 'minTracks', 1, 0),
    color: (record.color as string | undefined) ?? null,
    ...withRefresh(parseRefresh(record.refresh, label)),
    ...withEnergyOrder(record.energyOrder, label),
  };
}

/**
 * `{ "name": "Fifties", "fixed": [{ "artist": "The Penguins", "title": "Earth Angel",
 * "year": 1954 }, ...] }` with an optional id, color and refresh: the exact tracks, in order.
 * `year` (the song's first release) is optional. The same artist and title twice is an error.
 */
function parseFixed(record: Record<string, unknown>, where: string): GenrePlaylistSpec {
  for (const key of Object.keys(record)) {
    if (!['fixed', 'name', 'id', 'color', 'refresh'].includes(key)) {
      throw new PlaylistSpecError(`${where}: "${key}" is not a setting of a "fixed" entry`);
    }
  }
  if (typeof record.name !== 'string' || !record.name.trim()) {
    throw new PlaylistSpecError(`${where}: a "fixed" playlist needs a "name"`);
  }
  const name = record.name.trim();
  const label = `playlist "${name}"`;
  if (!Array.isArray(record.fixed) || record.fixed.length === 0) {
    throw new PlaylistSpecError(`${label}: "fixed" must list { "artist", "title" } tracks`);
  }
  const seen = new Set<string>();
  const tracks = record.fixed.map((item, index): FixedTrack => {
    const at = `${label}: fixed[${index}]`;
    const entry = item as Record<string, unknown> | null;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PlaylistSpecError(`${at} must be { "artist", "title", "year" }`);
    }
    for (const key of Object.keys(entry)) {
      if (!['artist', 'title', 'year'].includes(key)) {
        throw new PlaylistSpecError(`${at}: "${key}" is not a track setting`);
      }
    }
    for (const key of ['artist', 'title'] as const) {
      if (typeof entry[key] !== 'string' || !entry[key].trim()) {
        throw new PlaylistSpecError(`${at}: "${key}" must be text`);
      }
    }
    const track = {
      artist: (entry.artist as string).trim(),
      title: (entry.title as string).trim(),
      year: year(entry.year, at, 'year', ''),
    };
    const key = matchKey(track.artist, track.title);
    if (seen.has(key)) {
      throw new PlaylistSpecError(`${at}: "${track.title}" by ${track.artist} is listed twice`);
    }
    seen.add(key);
    return track;
  });
  if (
    record.id !== undefined &&
    (typeof record.id !== 'string' || !/^pl-[a-z0-9-]+$/.test(record.id))
  ) {
    throw new PlaylistSpecError(`${label}: "id" must look like "pl-my-playlist"`);
  }
  if (
    record.color !== undefined &&
    (typeof record.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(record.color))
  ) {
    throw new PlaylistSpecError(`${label}: "color" must be #rrggbb`);
  }
  return {
    kind: 'fixed',
    id: (record.id as string | undefined) ?? playlistIdFor(name),
    name,
    tracks,
    color: (record.color as string | undefined) ?? null,
    // The list's order is the one written; the energy order never moves it.
    energyOrder: false,
    ...withRefresh(parseRefresh(record.refresh, label)),
  };
}

/**
 * The older settings as playlist definitions: `auto` is the user's top `count` genres; `list`
 * is one playlist per name in the `genres` list, published even when short, as before; `off`
 * is none. A name may be a bucket or any genre a bucket takes ("shoegaze" is Indie).
 */
export function legacyGenrePlaylists(
  settings: { mode: 'auto' | 'list' | 'off'; genres: string[]; count: number } & PlaylistDefaults,
  vocabulary: Vocabulary,
): GenrePlaylistSpec[] {
  if (settings.mode === 'off') {
    return [];
  }
  if (settings.mode === 'auto') {
    return settings.count > 0
      ? [
          {
            kind: 'auto',
            count: settings.count,
            size: settings.size,
            minTracks: settings.minTracks,
          },
        ]
      : [];
  }
  return settings.genres.map((genre) => {
    const bucket = findBucket(genre, vocabulary);
    if (!bucket) {
      throw new PlaylistSpecError(`genres: "${genre}" is not a genre definition`);
    }
    return {
      kind: 'genre',
      id: genrePlaylistId(bucket),
      name: genrePlaylistName(bucket),
      genres: [bucket],
      years: null,
      size: settings.size,
      minTracks: 0,
      shared: false,
      color: null,
      seeds: 5,
      tagRadio: true,
    };
  });
}

/** The playlists as `check-config` lists them. */
export function describePlaylists(specs: GenrePlaylistSpec[]): string {
  return (
    specs
      .map((spec) =>
        spec.kind === 'auto'
          ? `your top ${spec.count} genres`
          : spec.kind === 'newReleases'
            ? `${spec.name} (last ${spec.days} days, up to ${spec.size}, ${spec.perArtist} per artist, ` +
              `artists with ${spec.recentListens}+ listens in ${spec.recentDays} days)`
            : spec.kind === 'fixed'
              ? `${spec.name} (fixed, ${spec.tracks.length} tracks)`
              : `${spec.name} (${spec.genres.join(' + ')}${spec.seeded ? `; ${describeSeeded(spec.seeded)}` : ''})`,
      )
      .join(', ') || 'none'
  );
}

function describeSeeded(seeded: SeededSettings): string {
  return [
    `seeded: ${seeded.artists.length} artists${seeded.library ? ' and library artists' : ''}`,
    ...(seeded.startedBy !== null ? [`careers started by ${seeded.startedBy}`] : []),
    ...(seeded.styleCap !== null ? [`style cap ${Math.round(seeded.styleCap * 100)}%`] : []),
  ].join(', ');
}
