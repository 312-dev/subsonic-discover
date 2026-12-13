/**
 * Configuration from environment variables (prefix `SD_`) and an optional JSON file.
 *
 * Environment variables cover every scalar setting. The file (default `<data dir>/config.json`)
 * holds what an environment variable expresses badly: extra users, an explicit genre list and
 * the hooks. It may also carry scalar settings under `settings`, keyed by the same `SD_` names;
 * an environment variable wins over the file when both are set.
 *
 * Everything is validated once at start. A bad value stops the process with a message naming
 * the key, so a typo surfaces at boot rather than as a quiet default at 5 a.m. on Monday.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { isLogLevel, type LogLevel } from './log.ts';
import {
  defaultDefinitions,
  defaultVocabulary,
  mergeDefinitions,
  Vocabulary,
  VocabularyError,
} from './discovery/vocabulary.ts';
import { parseScheduleDay } from './scheduler.ts';
import type { GenrePlaylistSpec } from './discovery/build.ts';
import {
  legacyGenrePlaylists,
  parsePlaylists,
  PlaylistSpecError,
} from './discovery/playlist-specs.ts';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export type BadgePosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export type HookEvent =
  | 'track.starred'
  | 'track.unstarred'
  | 'track.rated'
  | 'track.played'
  | 'track.nowplaying'
  | 'refresh.completed';

export const HOOK_EVENTS: readonly HookEvent[] = [
  'track.starred',
  'track.unstarred',
  'track.rated',
  'track.played',
  'track.nowplaying',
  'refresh.completed',
];

export type HookPreset = 'navidrome-wishlist' | 'generic-json';

export interface HookConfig {
  /** Unique name, used in delivery logs and the outbox. Defaults to `hook-<index>`. */
  name: string;
  events: HookEvent[];
  url: string;
  method: string;
  /** Header values may contain `${ENV_VAR}`; they are expanded at delivery time, never stored. */
  headers: Record<string, string>;
  /** JSON template. `undefined` means the preset decides the body. */
  body?: unknown;
  timeoutMs: number;
  preset?: HookPreset;
  /** Name of the environment variable holding the HMAC secret, if signing is wanted. */
  secretEnv?: string;
}

export interface UserConfig {
  username: string;
  password: string;
  apiKey?: string;
}

/** Playlist cover templates: the default and per-playlist choices. */
export interface CoverConfig {
  /** Template name or folder path; "none" for a plain 2x2 mosaic. */
  template: string;
  /** Keyed by playlist id without the `pl-` prefix, e.g. "discover-rock". */
  playlists: Record<string, { template?: string; color?: string }>;
}

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  configFile: string | null;
  logLevel: LogLevel;
  users: UserConfig[];
  adminToken: string | null;

  listenbrainzUser: string | null;
  listenbrainzToken: string | null;
  loveOnStar: boolean;
  historyWalk: boolean;

  libraryUrl: string | null;
  libraryUser: string | null;
  libraryPassword: string | null;
  /**
   * Playlists on the library server whose songs are left out of taste: they do not count as
   * recent listens of their artists (still heard). SD_TASTE_EXCLUDE_PLAYLISTS, comma-separated.
   */
  tasteExcludePlaylists: string[];

  refreshDay: number | 'daily';
  refreshHour: number;
  refreshOnStart: boolean;
  /**
   * Days in which a song first offered may be offered again (a rebuild in the same week); after
   * that it is never offered again. 0 bars every earlier offer.
   */
  offerWindowDays: number;
  /**
   * The AI review of the genre playlists (see ai-review.ts). Off unless SD_AI_REVIEW is on;
   * the credential is the Anthropic SDK's own (ANTHROPIC_API_KEY and so on), never set here.
   */
  aiReview: {
    enabled: boolean;
    model: string;
    webSearch: boolean;
    maxSearches: number;
    effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    /** Times its size each genre playlist is drafted for the review to pick from. */
    depth: number;
  };
  /**
   * The AI artist scout (see ai-scout.ts). Off unless SD_AI_SCOUT is on; model, effort, web
   * search and its budget are the genre review's settings.
   */
  aiScout: {
    enabled: boolean;
    maxArtists: number;
  };
  /**
   * Order each rebuilt playlist from the most exciting track to the calmest, by Claude's
   * energy rating (see ai-energy.ts); SD_AI_ENERGY_ORDER, off by default. A playlist
   * definition opts out with `"energyOrder": false`.
   */
  aiEnergyOrder: boolean;
  /**
   * The candidate bank and its replenisher (see src/bank/). Off restores the weekly gather
   * alone for genre playlists.
   */
  bank: {
    enabled: boolean;
    /** Days a candidate stays banked after it was first found. */
    days: number;
    /** Outside requests one replenish run may make at most. */
    budget: number;
    /** Hour of day the replenisher runs on its own; null: only before a refresh and by hand. */
    hour: number | null;
    /** Whether a refresh replenishes first when a bucket is under its target. */
    beforeRefresh: boolean;
  };
  /**
   * Last.fm (see sources/lastfm.ts): with a key, the bank's first lane (`lastfm`) and the
   * genre tags of every bank find. The key is read from the environment only.
   */
  lastfm: {
    apiKey: string | null;
    /** Leave out artists the listener knows (heard or counted). */
    skipKnown: boolean;
    /** Leave out songs Last.fm counts more plays for than this; 0 keeps every song. */
    maxPlaycount: number;
  };
  /** The AI artist proposer, the bank's last-resort lane (see ai-propose.ts). */
  aiPropose: {
    enabled: boolean;
    /** Artists asked for per bucket. */
    artists: number;
  };
  /** Lane depths set by hand; the rest are sized from the playlists (see `laneDepth`). */
  laneDepth: {
    recommendations?: number;
    peers?: number;
    peerTracks?: number;
    similaritySeeds?: number;
  };
  /** Share of a preview, 0 to 100, a client must play for the server to count it played. */
  playedPercent: number;
  /** Minutes between owned sweeps (bought tracks leave the playlists); 0 turns it off. */
  ownedSweepMinutes: number;

  playlistSize: number;
  maxPerArtist: number;
  genreMode: 'auto' | 'list' | 'off';
  genres: string[];
  /** The genre definitions: the shipped ones with the config file's `genreDefinitions`. */
  vocabulary: Vocabulary;
  /** Genre playlists to build: the config file's `playlists`, or the older settings read as such. */
  genrePlaylists: GenrePlaylistSpec[];
  genreCount: number;
  genreMinTracks: number;
  genrePlaylistSize: number;
  explorationPlaylist: boolean;
  earlierPicks: number;

  itunesCountry: string;
  itunesRatePerMinute: number;
  previewDeezer: boolean;
  /** The Deezer discovery lanes (see discovery/deezer-lane.ts); needs the history walk. */
  deezerLane: boolean;
  /** Leave out Christmas and other holiday music. */
  excludeHoliday: boolean;
  previewCacheDays: number;
  previewMissDays: number;

  badge: boolean;
  badgePosition: BadgePosition;
  coverCacheMb: number;
  covers: CoverConfig;

  hooks: HookConfig[];
  hookMaxAttempts: number;
  /** Days a delivered hook row is kept. */
  hookRetentionDays: number;

  /** Base URLs, overridable so tests can point the server at local fakes. */
  endpoints: {
    listenbrainz: string;
    listenbrainzLabs: string;
    musicbrainz: string;
    itunes: string;
    deezer: string;
    lastfm: string;
  };
}

/** Every environment variable the server reads, with its documented default. */
export const ENV_VARS = [
  'SD_HOST',
  'SD_PORT',
  'SD_DATA_DIR',
  'SD_CONFIG_FILE',
  'SD_LOG_LEVEL',
  'SD_USER',
  'SD_PASSWORD',
  'SD_API_KEY',
  'SD_ADMIN_TOKEN',
  'SD_LISTENBRAINZ_USER',
  'SD_LISTENBRAINZ_TOKEN',
  'SD_LISTENBRAINZ_LOVE_ON_STAR',
  'SD_HISTORY_WALK',
  'SD_LIBRARY_URL',
  'SD_LIBRARY_USER',
  'SD_LIBRARY_PASSWORD',
  'SD_TASTE_EXCLUDE_PLAYLISTS',
  'SD_REFRESH_DAY',
  'SD_REFRESH_HOUR',
  'SD_REFRESH_ON_START',
  'SD_OWNED_SWEEP_MINUTES',
  'SD_OFFER_WINDOW_DAYS',
  'SD_PLAYED_PERCENT',
  'SD_AI_REVIEW',
  'SD_AI_MODEL',
  'SD_AI_WEB_SEARCH',
  'SD_AI_MAX_SEARCHES',
  'SD_AI_EFFORT',
  'SD_AI_REVIEW_DEPTH',
  'SD_AI_SCOUT',
  'SD_AI_SCOUT_ARTISTS',
  'SD_AI_ENERGY_ORDER',
  'SD_BANK',
  'SD_BANK_DAYS',
  'SD_BANK_BUDGET',
  'SD_BANK_HOUR',
  'SD_BANK_BEFORE_REFRESH',
  'SD_AI_PROPOSE',
  'SD_AI_PROPOSE_ARTISTS',
  'SD_LASTFM_API_KEY',
  'SD_LASTFM_SKIP_KNOWN',
  'SD_LASTFM_MAX_PLAYCOUNT',
  'SD_RECOMMENDATIONS',
  'SD_PEERS',
  'SD_PEER_TRACKS',
  'SD_SIMILARITY_SEEDS',
  'SD_PLAYLIST_SIZE',
  'SD_MAX_PER_ARTIST',
  'SD_GENRE_MODE',
  'SD_GENRE_PLAYLISTS',
  'SD_GENRE_MIN_TRACKS',
  'SD_GENRE_PLAYLIST_SIZE',
  'SD_EXPLORATION_PLAYLIST',
  'SD_EARLIER_PICKS',
  'SD_ITUNES_COUNTRY',
  'SD_ITUNES_RATE',
  'SD_PREVIEW_DEEZER',
  'SD_DEEZER_LANE',
  'SD_EXCLUDE_HOLIDAY',
  'SD_PREVIEW_CACHE_DAYS',
  'SD_PREVIEW_MISS_DAYS',
  'SD_BADGE',
  'SD_BADGE_POSITION',
  'SD_COVER_CACHE_MB',
  'SD_COVER_TEMPLATE',
  'SD_HOOK_STARRED_URL',
  'SD_WISHLIST_URL',
  'SD_HOOK_MAX_ATTEMPTS',
  'SD_HOOK_RETENTION_DAYS',
  'SD_LISTENBRAINZ_API',
  'SD_LISTENBRAINZ_LABS_API',
  'SD_MUSICBRAINZ_API',
  'SD_ITUNES_API',
  'SD_DEEZER_API',
  'SD_LASTFM_API',
] as const;

type EnvName = (typeof ENV_VARS)[number];

/** Credentials that must not sit in the config file. */
const ENV_ONLY = new Set<string>(['SD_LASTFM_API_KEY']);
type Source = Partial<Record<EnvName, string>>;

const FILE_KEYS = new Set([
  'users',
  'genres',
  'genreDefinitions',
  'playlists',
  'hooks',
  'settings',
  'covers',
]);
const HOOK_KEYS = new Set([
  'name',
  'events',
  'url',
  'method',
  'headers',
  'body',
  'timeout',
  'preset',
  'secretEnv',
]);

class Reader {
  private readonly source: Source;

  constructor(source: Source) {
    this.source = source;
  }

  raw(key: EnvName): string | undefined {
    const value = this.source[key];
    return value === undefined || value.trim() === '' ? undefined : value.trim();
  }

  string(key: EnvName, fallback: string): string {
    return this.raw(key) ?? fallback;
  }

  optional(key: EnvName): string | null {
    return this.raw(key) ?? null;
  }

  int(key: EnvName, fallback: number, min: number, max: number): number {
    const value = this.raw(key);
    if (value === undefined) {
      return fallback;
    }
    if (!/^-?\d+$/.test(value)) {
      throw new ConfigError(`${key} must be a whole number, got "${value}"`);
    }
    const parsed = Number(value);
    if (parsed < min || parsed > max) {
      throw new ConfigError(`${key} must be between ${min} and ${max}, got ${parsed}`);
    }
    return parsed;
  }

  /** A whole number in range, or null when the variable is not set. */
  optionalInt(key: EnvName, min: number, max: number): number | null {
    return this.raw(key) === undefined ? null : this.int(key, 0, min, max);
  }

  bool(key: EnvName, fallback: boolean): boolean {
    const value = this.raw(key)?.toLowerCase();
    if (value === undefined) {
      return fallback;
    }
    if (['1', 'true', 'yes', 'on'].includes(value)) {
      return true;
    }
    if (['0', 'false', 'no', 'off'].includes(value)) {
      return false;
    }
    throw new ConfigError(`${key} must be true or false, got "${value}"`);
  }

  url(key: EnvName, fallback: string | null): string | null {
    const value = this.raw(key);
    if (value === undefined) {
      return fallback;
    }
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('not http');
      }
    } catch {
      throw new ConfigError(`${key} must be an http(s) URL, got "${value}"`);
    }
    return value.replace(/\/+$/, '');
  }
}

/** `${NAME}` references in a string, expanded from the environment. Unset names are an error. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv, where: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const resolved = env[name];
    if (resolved === undefined) {
      throw new ConfigError(`${where} references \${${name}}, which is not set`);
    }
    return resolved;
  });
}

function readFile(file: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(`config file ${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(`config file ${file} must contain a JSON object`);
  }
  const object = parsed as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!FILE_KEYS.has(key)) {
      throw new ConfigError(
        `config file key "${key}" is not recognised (expected one of: ${[...FILE_KEYS].join(', ')})`,
      );
    }
  }
  return object;
}

function parseUsers(value: unknown, env: NodeJS.ProcessEnv): UserConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ConfigError('config file key "users" must be a list');
  }
  return value.map((entry, index) => {
    const where = `users[${index}]`;
    if (!entry || typeof entry !== 'object') {
      throw new ConfigError(`${where} must be an object`);
    }
    const user = entry as Record<string, unknown>;
    if (typeof user.username !== 'string' || !user.username) {
      throw new ConfigError(`${where}.username is required`);
    }
    if (typeof user.password !== 'string' || !user.password) {
      throw new ConfigError(`${where}.password is required`);
    }
    const apiKey = user.apiKey;
    if (apiKey !== undefined && typeof apiKey !== 'string') {
      throw new ConfigError(`${where}.apiKey must be a string`);
    }
    return {
      username: user.username,
      password: expandEnv(user.password, env, `${where}.password`),
      apiKey: apiKey ? expandEnv(apiKey, env, `${where}.apiKey`) : undefined,
    };
  });
}

function parseHooks(value: unknown): HookConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ConfigError('config file key "hooks" must be a list');
  }
  return value.map((entry, index) => parseHook(entry, `hooks[${index}]`, `hook-${index + 1}`));
}

export function parseHook(entry: unknown, where: string, defaultName: string): HookConfig {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new ConfigError(`${where} must be an object`);
  }
  const hook = entry as Record<string, unknown>;
  for (const key of Object.keys(hook)) {
    if (!HOOK_KEYS.has(key)) {
      throw new ConfigError(`${where}.${key} is not a recognised hook setting`);
    }
  }
  const preset = hook.preset;
  if (preset !== undefined && preset !== 'navidrome-wishlist' && preset !== 'generic-json') {
    throw new ConfigError(
      `${where}.preset must be "navidrome-wishlist" or "generic-json", got ${JSON.stringify(preset)}`,
    );
  }
  if (typeof hook.url !== 'string') {
    throw new ConfigError(`${where}.url is required`);
  }
  try {
    new URL(hook.url);
  } catch {
    throw new ConfigError(`${where}.url is not a valid URL: "${hook.url}"`);
  }
  const defaultEvents: HookEvent[] =
    preset === 'navidrome-wishlist' ? ['track.starred', 'track.unstarred'] : [];
  const events = hook.events ?? defaultEvents;
  if (!Array.isArray(events) || events.length === 0) {
    throw new ConfigError(`${where}.events must be a non-empty list of events`);
  }
  for (const event of events) {
    if (!HOOK_EVENTS.includes(event as HookEvent)) {
      throw new ConfigError(
        `${where}.events contains unknown event "${String(event)}" (known: ${HOOK_EVENTS.join(', ')})`,
      );
    }
  }
  const headers = hook.headers ?? {};
  if (typeof headers !== 'object' || Array.isArray(headers) || headers === null) {
    throw new ConfigError(`${where}.headers must be an object of strings`);
  }
  for (const [name, headerValue] of Object.entries(headers)) {
    if (typeof headerValue !== 'string') {
      throw new ConfigError(`${where}.headers.${name} must be a string`);
    }
  }
  const method = hook.method ?? 'POST';
  if (typeof method !== 'string' || !/^[A-Za-z]+$/.test(method)) {
    throw new ConfigError(`${where}.method must be an HTTP method name`);
  }
  const timeout = hook.timeout ?? 10;
  if (typeof timeout !== 'number' || timeout <= 0 || timeout > 120) {
    throw new ConfigError(`${where}.timeout must be a number of seconds between 0 and 120`);
  }
  const name = hook.name ?? defaultName;
  if (typeof name !== 'string' || !name) {
    throw new ConfigError(`${where}.name must be a non-empty string`);
  }
  if (hook.secretEnv !== undefined && typeof hook.secretEnv !== 'string') {
    throw new ConfigError(`${where}.secretEnv must be the name of an environment variable`);
  }
  return {
    name,
    events: events as HookEvent[],
    url: hook.url,
    method: method.toUpperCase(),
    headers: headers as Record<string, string>,
    body: hook.body,
    timeoutMs: timeout * 1000,
    preset: preset as HookPreset | undefined,
    secretEnv: hook.secretEnv as string | undefined,
  };
}

function parseCovers(value: unknown, setting: string | null): CoverConfig {
  if (value === undefined) {
    return { template: setting ?? 'duotone', playlists: {} };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError('config file key "covers" must be an object');
  }
  const covers = value as Record<string, unknown>;
  for (const key of Object.keys(covers)) {
    if (key !== 'default' && key !== 'playlists') {
      throw new ConfigError(
        `config file covers.${key} is not recognised (expected default, playlists)`,
      );
    }
  }
  if (
    covers.default !== undefined &&
    (typeof covers.default !== 'string' || !covers.default.trim())
  ) {
    throw new ConfigError('config file covers.default must be a template name');
  }
  const playlists: CoverConfig['playlists'] = {};
  const raw = covers.playlists ?? {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(
      'config file covers.playlists must map playlist ids to { template, color }',
    );
  }
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    const where = `config file covers.playlists.${id}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ConfigError(`${where} must be an object with "template" and/or "color"`);
    }
    const { template, color, ...rest } = entry as Record<string, unknown>;
    const extra = Object.keys(rest)[0];
    if (extra) {
      throw new ConfigError(`${where}.${extra} is not recognised (expected template, color)`);
    }
    if (template !== undefined && (typeof template !== 'string' || !template.trim())) {
      throw new ConfigError(`${where}.template must be a template name`);
    }
    if (
      color !== undefined &&
      (typeof color !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(color))
    ) {
      throw new ConfigError(`${where}.color must be a #rrggbb colour`);
    }
    playlists[id.replace(/^pl-/, '')] = {
      ...(template === undefined ? {} : { template: (template as string).trim() }),
      ...(color === undefined ? {} : { color: color as string }),
    };
  }
  return {
    template: setting ?? ((covers.default as string | undefined)?.trim() || 'duotone'),
    playlists,
  };
}

function parseGenres(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((genre) => typeof genre !== 'string' || !genre)) {
    throw new ConfigError('config file key "genres" must be a list of genre names');
  }
  return value as string[];
}

function aiEffort(value: string): Config['aiReview']['effort'] {
  const lowered = value.toLowerCase();
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(lowered)) {
    return lowered as Config['aiReview']['effort'];
  }
  throw new ConfigError(`SD_AI_EFFORT must be low, medium, high, xhigh or max, got "${value}"`);
}

function parseDay(value: string | undefined): number | 'daily' {
  if (value === undefined) {
    return 1;
  }
  const day = parseScheduleDay(value);
  if (day !== null) {
    return day;
  }
  throw new ConfigError(
    `SD_REFRESH_DAY must be a weekday (mon..sun), 0-6 (0 is Sunday) or "daily", got "${value}"`,
  );
}

/**
 * Builds the configuration from an environment map.
 *
 * Takes the environment as a parameter so tests can build configs without touching
 * `process.env`.
 */
/** A playlist definition's `color` is its cover colour unless `covers` already sets one. */
function withPlaylistColors(covers: CoverConfig, playlists: GenrePlaylistSpec[]): CoverConfig {
  const merged = { ...covers.playlists };
  for (const spec of playlists) {
    if (spec.kind !== 'auto' && spec.color) {
      const key = spec.id.replace(/^pl-/, '');
      merged[key] = { color: spec.color, ...merged[key] };
    }
  }
  return { ...covers, playlists: merged };
}

/** The shipped genre definitions with the config file's on top; problems are config errors. */
function parseVocabulary(value: unknown): Vocabulary {
  try {
    const definitions =
      value === undefined
        ? defaultDefinitions()
        : mergeDefinitions(defaultDefinitions(), value, 'genreDefinitions');
    return value === undefined ? defaultVocabulary() : new Vocabulary(definitions);
  } catch (error) {
    if (error instanceof VocabularyError) {
      throw new ConfigError(error.message);
    }
    throw error;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const fromEnv: Source = {};
  for (const key of ENV_VARS) {
    if (env[key] !== undefined) {
      fromEnv[key] = env[key];
    }
  }
  const unknown = Object.keys(env).filter(
    (key) => key.startsWith('SD_') && !(ENV_VARS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    throw new ConfigError(`unknown environment variable ${unknown[0]} (check the spelling)`);
  }

  const dataDir = path.resolve(
    fromEnv.SD_DATA_DIR?.trim() || (existsSync('/data') ? '/data' : 'data'),
  );
  const explicitFile = fromEnv.SD_CONFIG_FILE?.trim();
  const configFile = explicitFile ? path.resolve(explicitFile) : path.join(dataDir, 'config.json');
  let file: Record<string, unknown> = {};
  let usedFile: string | null = null;
  if (existsSync(configFile)) {
    file = readFile(configFile);
    usedFile = configFile;
  } else if (explicitFile) {
    throw new ConfigError(`SD_CONFIG_FILE points at ${configFile}, which does not exist`);
  }

  const settings = file.settings ?? {};
  if (typeof settings !== 'object' || Array.isArray(settings) || settings === null) {
    throw new ConfigError('config file key "settings" must be an object of SD_ settings');
  }
  const merged: Source = {};
  for (const [key, value] of Object.entries(settings)) {
    if (!(ENV_VARS as readonly string[]).includes(key)) {
      throw new ConfigError(`config file settings key "${key}" is not a known SD_ setting`);
    }
    if (ENV_ONLY.has(key)) {
      throw new ConfigError(`${key} is read from the environment only, not the config file`);
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new ConfigError(`config file settings.${key} must be a string, number or boolean`);
    }
    merged[key as EnvName] = String(value);
  }
  Object.assign(merged, fromEnv);
  const read = new Reader(merged);

  const logLevel = read.string('SD_LOG_LEVEL', 'info').toLowerCase();
  if (!isLogLevel(logLevel)) {
    throw new ConfigError(`SD_LOG_LEVEL must be debug, info, warn or error, got "${logLevel}"`);
  }

  const users = parseUsers(file.users, env);
  const envUser = read.optional('SD_USER');
  const envPassword = read.optional('SD_PASSWORD');
  if ((envUser === null) !== (envPassword === null)) {
    throw new ConfigError('SD_USER and SD_PASSWORD must be set together');
  }
  if (envUser && envPassword) {
    users.unshift({
      username: envUser,
      password: envPassword,
      apiKey: read.optional('SD_API_KEY') ?? undefined,
    });
  } else if (read.optional('SD_API_KEY')) {
    throw new ConfigError(
      'SD_API_KEY needs SD_USER and SD_PASSWORD (the key logs in as that user)',
    );
  }
  const names = new Set<string>();
  for (const user of users) {
    if (names.has(user.username.toLowerCase())) {
      throw new ConfigError(`user "${user.username}" is defined twice`);
    }
    names.add(user.username.toLowerCase());
  }

  const libraryUrl = read.url('SD_LIBRARY_URL', null);
  const libraryUser = read.optional('SD_LIBRARY_USER');
  const libraryPassword = read.optional('SD_LIBRARY_PASSWORD');
  if (libraryUrl && (!libraryUser || !libraryPassword)) {
    throw new ConfigError('SD_LIBRARY_URL needs SD_LIBRARY_USER and SD_LIBRARY_PASSWORD');
  }

  const genres = parseGenres(file.genres);
  const vocabulary = parseVocabulary(file.genreDefinitions);
  const genreModeRaw = read.string('SD_GENRE_MODE', genres.length > 0 ? 'list' : 'auto');
  if (genreModeRaw !== 'auto' && genreModeRaw !== 'list' && genreModeRaw !== 'off') {
    throw new ConfigError(`SD_GENRE_MODE must be auto, list or off, got "${genreModeRaw}"`);
  }
  if (genreModeRaw === 'list' && genres.length === 0 && file.playlists === undefined) {
    throw new ConfigError('SD_GENRE_MODE is "list" but the config file has no "genres" list');
  }
  if (file.playlists !== undefined && file.genres !== undefined) {
    throw new ConfigError('the config file has both "playlists" and "genres"; keep "playlists"');
  }
  const playlistDefaults = {
    size: read.int('SD_GENRE_PLAYLIST_SIZE', 20, 1, 500),
    minTracks: read.int('SD_GENRE_MIN_TRACKS', 15, 1, 500),
  };
  const genreCount = read.int('SD_GENRE_PLAYLISTS', 4, 0, 20);
  let genrePlaylists: GenrePlaylistSpec[];
  try {
    genrePlaylists =
      genreModeRaw === 'off'
        ? []
        : file.playlists !== undefined
          ? parsePlaylists(file.playlists, playlistDefaults, vocabulary)
          : legacyGenrePlaylists(
              { mode: genreModeRaw, genres, count: genreCount, ...playlistDefaults },
              vocabulary,
            );
  } catch (error) {
    if (error instanceof PlaylistSpecError) {
      throw new ConfigError(error.message);
    }
    throw error;
  }

  const badgePosition = read.string('SD_BADGE_POSITION', 'bottom-left');
  if (!['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(badgePosition)) {
    throw new ConfigError(
      `SD_BADGE_POSITION must be top-left, top-right, bottom-left or bottom-right, got "${badgePosition}"`,
    );
  }

  const country = read.string('SD_ITUNES_COUNTRY', 'us').toLowerCase();
  if (!/^[a-z]{2}$/.test(country)) {
    throw new ConfigError(`SD_ITUNES_COUNTRY must be a two-letter store code, got "${country}"`);
  }

  const hooks = parseHooks(file.hooks);
  const starredUrl = read.url('SD_HOOK_STARRED_URL', null);
  if (starredUrl) {
    hooks.push(
      parseHook(
        { name: 'env-starred', events: ['track.starred'], url: starredUrl, preset: 'generic-json' },
        'SD_HOOK_STARRED_URL',
        'env-starred',
      ),
    );
  }
  const wishlistUrl = read.url('SD_WISHLIST_URL', null);
  if (wishlistUrl) {
    hooks.push(
      parseHook(
        { name: 'env-wishlist', url: wishlistUrl, preset: 'navidrome-wishlist' },
        'SD_WISHLIST_URL',
        'env-wishlist',
      ),
    );
  }
  const hookNames = new Set<string>();
  for (const hook of hooks) {
    if (hookNames.has(hook.name)) {
      throw new ConfigError(`hook name "${hook.name}" is used twice`);
    }
    hookNames.add(hook.name);
    for (const [header, value] of Object.entries(hook.headers)) {
      // Validated now so a missing secret is a boot error rather than a failed delivery.
      expandEnv(value, env, `hook "${hook.name}" header ${header}`);
    }
    if (hook.secretEnv && env[hook.secretEnv] === undefined) {
      throw new ConfigError(`hook "${hook.name}" secretEnv ${hook.secretEnv} is not set`);
    }
  }

  // A seeded playlist is filled only from the bank, which its own lanes stock.
  const seeded = genrePlaylists.find((spec) => spec.kind === 'genre' && spec.seeded);
  if (seeded?.kind === 'genre' && !read.bool('SD_BANK', true)) {
    throw new ConfigError(`playlist "${seeded.name}" is seeded and needs the bank (SD_BANK)`);
  }

  const loveOnStar = read.bool('SD_LISTENBRAINZ_LOVE_ON_STAR', false);
  const listenbrainzToken = read.optional('SD_LISTENBRAINZ_TOKEN');
  if (loveOnStar && !listenbrainzToken) {
    throw new ConfigError('SD_LISTENBRAINZ_LOVE_ON_STAR needs SD_LISTENBRAINZ_TOKEN');
  }

  return {
    host: read.string('SD_HOST', '0.0.0.0'),
    port: read.int('SD_PORT', 4534, 0, 65535),
    dataDir,
    configFile: usedFile,
    logLevel,
    users,
    adminToken: read.optional('SD_ADMIN_TOKEN'),

    listenbrainzUser: read.optional('SD_LISTENBRAINZ_USER'),
    listenbrainzToken,
    loveOnStar,
    historyWalk: read.bool('SD_HISTORY_WALK', true),

    libraryUrl,
    libraryUser,
    libraryPassword,
    tasteExcludePlaylists: (read.raw('SD_TASTE_EXCLUDE_PLAYLISTS') ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),

    refreshDay: parseDay(read.raw('SD_REFRESH_DAY')),
    refreshHour: read.int('SD_REFRESH_HOUR', 5, 0, 23),
    refreshOnStart: read.bool('SD_REFRESH_ON_START', true),
    ownedSweepMinutes: read.int('SD_OWNED_SWEEP_MINUTES', 60, 0, 10_080),
    offerWindowDays: read.int('SD_OFFER_WINDOW_DAYS', 6, 0, 365),
    playedPercent: read.int('SD_PLAYED_PERCENT', 50, 0, 100),
    aiReview: {
      enabled: read.bool('SD_AI_REVIEW', false),
      model: read.string('SD_AI_MODEL', 'claude-opus-5-5'),
      webSearch: read.bool('SD_AI_WEB_SEARCH', true),
      maxSearches: read.int('SD_AI_MAX_SEARCHES', 20, 0, 200),
      effort: aiEffort(read.string('SD_AI_EFFORT', 'medium')),
      depth: read.int('SD_AI_REVIEW_DEPTH', 3, 1, 5),
    },
    aiScout: {
      enabled: read.bool('SD_AI_SCOUT', false),
      maxArtists: read.int('SD_AI_SCOUT_ARTISTS', 30, 1, 200),
    },
    aiEnergyOrder: read.bool('SD_AI_ENERGY_ORDER', false),
    bank: {
      enabled: read.bool('SD_BANK', true),
      days: read.int('SD_BANK_DAYS', 90, 7, 730),
      budget: read.int('SD_BANK_BUDGET', 1500, 0, 100_000),
      hour: read.optionalInt('SD_BANK_HOUR', 0, 23),
      beforeRefresh: read.bool('SD_BANK_BEFORE_REFRESH', true),
    },
    lastfm: {
      // Env only: a key in the config file is refused above.
      apiKey: fromEnv.SD_LASTFM_API_KEY?.trim() || null,
      skipKnown: read.bool('SD_LASTFM_SKIP_KNOWN', true),
      maxPlaycount: read.int('SD_LASTFM_MAX_PLAYCOUNT', 5_000_000, 0, 1_000_000_000),
    },
    aiPropose: {
      enabled: read.bool('SD_AI_PROPOSE', false),
      artists: read.int('SD_AI_PROPOSE_ARTISTS', 15, 1, 50),
    },
    laneDepth: Object.fromEntries(
      (
        [
          ['recommendations', read.optionalInt('SD_RECOMMENDATIONS', 1, 1000)],
          ['peers', read.optionalInt('SD_PEERS', 1, 25)],
          ['peerTracks', read.optionalInt('SD_PEER_TRACKS', 1, 1000)],
          ['similaritySeeds', read.optionalInt('SD_SIMILARITY_SEEDS', 1, 25)],
        ] as const
      ).filter(([, value]) => value !== null),
    ),

    playlistSize: read.int('SD_PLAYLIST_SIZE', 30, 1, 500),
    maxPerArtist: read.int('SD_MAX_PER_ARTIST', 2, 1, 50),
    genreMode: genreModeRaw,
    genres,
    vocabulary,
    genrePlaylists,
    genreCount,
    genreMinTracks: playlistDefaults.minTracks,
    genrePlaylistSize: playlistDefaults.size,
    explorationPlaylist: read.bool('SD_EXPLORATION_PLAYLIST', true),
    earlierPicks: read.int('SD_EARLIER_PICKS', 10, 0, 500),

    itunesCountry: country,
    itunesRatePerMinute: read.int('SD_ITUNES_RATE', 20, 1, 600),
    previewDeezer: read.bool('SD_PREVIEW_DEEZER', false),
    deezerLane: read.bool('SD_DEEZER_LANE', false),
    excludeHoliday: read.bool('SD_EXCLUDE_HOLIDAY', true),
    previewCacheDays: read.int('SD_PREVIEW_CACHE_DAYS', 30, 1, 3650),
    previewMissDays: read.int('SD_PREVIEW_MISS_DAYS', 7, 1, 3650),

    badge: read.bool('SD_BADGE', true),
    badgePosition: badgePosition as BadgePosition,
    coverCacheMb: read.int('SD_COVER_CACHE_MB', 200, 0, 100000),
    covers: withPlaylistColors(
      parseCovers(file.covers, read.optional('SD_COVER_TEMPLATE')?.trim() || null),
      genrePlaylists,
    ),

    hooks,
    hookMaxAttempts: read.int('SD_HOOK_MAX_ATTEMPTS', 8, 1, 50),
    hookRetentionDays: read.int('SD_HOOK_RETENTION_DAYS', 30, 1, 3650),

    endpoints: {
      listenbrainz: read.url('SD_LISTENBRAINZ_API', 'https://api.listenbrainz.org') as string,
      listenbrainzLabs: read.url(
        'SD_LISTENBRAINZ_LABS_API',
        'https://labs.api.listenbrainz.org',
      ) as string,
      musicbrainz: read.url('SD_MUSICBRAINZ_API', 'https://musicbrainz.org') as string,
      itunes: read.url('SD_ITUNES_API', 'https://itunes.apple.com') as string,
      deezer: read.url('SD_DEEZER_API', 'https://api.deezer.com') as string,
      lastfm: read.url('SD_LASTFM_API', 'https://ws.audioscrobbler.com/2.0') as string,
    },
  };
}
