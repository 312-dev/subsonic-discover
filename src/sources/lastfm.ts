/**
 * Last.fm client (SD_LASTFM_API_KEY): the read-only methods the bank's `lastfm` lane uses.
 * Nothing here is tied to a Last.fm user: no `user.*` method is called and no username is
 * sent. Seeds come from this app's own taste data.
 *
 * The API root is https://ws.audioscrobbler.com/2.0/, asked for JSON (`format=json`). Last.fm
 * asks for an identifiable User-Agent (the project's, from http.ts) and warns that a key
 * "continuously making several calls per second" may be suspended, so requests go through one
 * serial queue spaced `INTERVAL_MS` apart. An error answer is JSON with a numeric `error`:
 * 29 (rate limit exceeded) waits `RATE_WAIT_MS` and retries; 11 (service offline), 16
 * (temporary error) and 8 (operation failed) retry with backoff; 6 (a track or artist Last.fm
 * does not know) is an empty answer; anything else (10, invalid key; 26, suspended key) fails.
 *
 * The key travels in the query string, so it is never put in an error or a log line: every
 * URL and message this client surfaces passes through `redactKey` first.
 */
import { readJson, request, sleep, UpstreamPageError } from '../http.ts';
import { logger } from '../log.ts';

const log = logger('lastfm');

/** Spacing between requests: about two a second, below "several calls per second". */
const INTERVAL_MS = 500;
/** The wait after a rate-limit answer (error 29). */
const RATE_WAIT_MS = 30_000;
const RETRIES = 3;

/** Error codes from https://www.last.fm/api/errorcodes. */
const RATE_LIMITED = 29;
const NOT_FOUND = 6;
const TRANSIENT = new Set([8, 11, 16]);

export interface LastfmTrack {
  name: string;
  artist: string;
  /** Plays over all listeners, when the method reports it. */
  playcount: number | null;
  /** Distinct listeners, when the method reports it. */
  listeners: number | null;
  /** Length in milliseconds, when known. */
  durationMs: number | null;
}

export interface LastfmArtist {
  name: string;
  /** track.getSimilar's and artist.getSimilar's 0 to 1 similarity, when given. */
  match: number | null;
}

export interface LastfmTag {
  name: string;
  /** Last.fm's weight, 0 to 100, relative to the item's strongest tag. */
  count: number;
}

/** A Last.fm failure that is not "not found": the message never holds the key. */
export class LastfmError extends Error {
  override name = 'LastfmError';
  readonly code: number | null;

  constructor(message: string, code: number | null = null) {
    super(message);
    this.code = code;
  }
}

/** `text` with every `api_key` value (and the key itself, when given) replaced by `***`. */
export function redactKey(text: string, key?: string | null): string {
  let out = text.replace(/(api_key=)[^&\s"']*/gi, '$1***');
  if (key) {
    out = out.split(key).join('***');
  }
  return out;
}

function num(value: unknown): number | null {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

type Raw = Record<string, unknown>;

function list(value: unknown): Raw[] {
  if (Array.isArray(value)) {
    return value as Raw[];
  }
  // A single result comes back as an object, not a one-element array.
  return value && typeof value === 'object' ? [value as Raw] : [];
}

function artistName(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const raw = value as Raw | null;
  return String(raw?.name ?? raw?.['#text'] ?? '');
}

function toTrack(raw: Raw, durationUnit: 's' | 'ms'): LastfmTrack | null {
  const name = String(raw.name ?? '').trim();
  const artist = artistName(raw.artist).trim();
  if (!name || !artist) {
    return null;
  }
  const duration = num(raw.duration);
  return {
    name,
    artist,
    playcount: num(raw.playcount),
    listeners: num(raw.listeners),
    durationMs: duration ? (durationUnit === 's' ? duration * 1000 : duration) : null,
  };
}

function toTags(raw: unknown): LastfmTag[] {
  return list((raw as Raw | null)?.tag)
    .map((tag) => ({ name: String(tag.name ?? '').trim(), count: num(tag.count) ?? 0 }))
    .filter((tag) => tag.name);
}

export class LastfmClient {
  private readonly api: string;
  private readonly key: string;
  private readonly intervalMs: number;
  private readonly rateWaitMs: number;
  private readonly retryBaseMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  requestCount = 0;
  /** Requests per method ("track.getSimilar" and so on), for the bank's report. */
  readonly requestsByCall: Record<string, number> = {};

  constructor(options: {
    api: string;
    key: string;
    intervalMs?: number;
    rateWaitMs?: number;
    /** The first retry's wait after a failed or transient answer; each retry doubles it. */
    retryBaseMs?: number;
  }) {
    this.api = options.api.replace(/\/+$/, '');
    this.key = options.key;
    this.intervalMs = options.intervalMs ?? INTERVAL_MS;
    this.rateWaitMs = options.rateWaitMs ?? RATE_WAIT_MS;
    this.retryBaseMs = options.retryBaseMs ?? 1000;
  }

  private backoff(attempt: number): Promise<void> {
    return sleep(Math.min(this.retryBaseMs * 2 ** attempt, 8 * this.retryBaseMs));
  }

  private schedule<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.then(
      () => sleep(this.intervalMs),
      () => sleep(this.intervalMs),
    );
    return result;
  }

  private redact(text: string): string {
    return redactKey(text, this.key);
  }

  /** One method call; null when Last.fm does not know the item (error 6). */
  private async call(method: string, params: Record<string, string>): Promise<Raw | null> {
    const query = new URLSearchParams({ method, ...params, format: 'json' });
    const shown = `${this.api}/?${query.toString()}`;
    query.set('api_key', this.key);
    const url = `${this.api}/?${query.toString()}`;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      let body: Raw;
      try {
        body = await this.schedule(async () => {
          this.requestCount += 1;
          this.requestsByCall[method] = (this.requestsByCall[method] ?? 0) + 1;
          const response = await request(url, { headers: { Accept: 'application/json' } });
          // Last.fm answers most errors with a 4xx and a JSON body; read it either way.
          return readJson<Raw>(response, shown);
        });
      } catch (error) {
        const message =
          error instanceof UpstreamPageError
            ? error.message
            : this.redact(`${method} failed: ${(error as Error).message}`);
        lastError = new LastfmError(this.redact(message));
        await this.backoff(attempt);
        continue;
      }
      const code = num(body.error);
      if (code === null) {
        return body;
      }
      if (code === NOT_FOUND) {
        return null;
      }
      const message = this.redact(
        `${method}: Last.fm error ${code}: ${String(body.message ?? '')}`,
      );
      lastError = new LastfmError(message, code);
      if (code === RATE_LIMITED) {
        log.warn(`${message}; waiting ${Math.round(this.rateWaitMs / 1000)} s`);
        await sleep(this.rateWaitMs);
        continue;
      }
      if (TRANSIENT.has(code)) {
        await this.backoff(attempt);
        continue;
      }
      throw lastError;
    }
    throw lastError ?? new LastfmError(`${method} failed`);
  }

  /** Tracks Last.fm's listeners play alongside this one, most similar first. */
  async similarTracks(artist: string, track: string, limit = 50): Promise<LastfmTrack[]> {
    const body = await this.call('track.getSimilar', {
      artist,
      track,
      limit: String(limit),
      autocorrect: '1',
    });
    return list((body?.similartracks as Raw | undefined)?.track)
      .map((raw) => toTrack(raw, 's'))
      .filter((entry): entry is LastfmTrack => entry !== null);
  }

  /** Artists similar to this one, most similar first. */
  async similarArtists(artist: string, limit = 30): Promise<LastfmArtist[]> {
    const body = await this.call('artist.getSimilar', {
      artist,
      limit: String(limit),
      autocorrect: '1',
    });
    return list((body?.similarartists as Raw | undefined)?.artist)
      .map((raw) => ({ name: String(raw.name ?? '').trim(), match: num(raw.match) }))
      .filter((entry) => entry.name);
  }

  /** An artist's most played tracks, with play and listener counts. */
  async artistTopTracks(artist: string, limit = 5): Promise<LastfmTrack[]> {
    const body = await this.call('artist.getTopTracks', {
      artist,
      limit: String(limit),
      autocorrect: '1',
    });
    return list((body?.toptracks as Raw | undefined)?.track)
      .map((raw) => toTrack(raw, 's'))
      .filter((entry): entry is LastfmTrack => entry !== null);
  }

  /** Artists most tagged with `tag`, one page of `limit`. */
  async tagTopArtists(tag: string, page = 1, limit = 50): Promise<LastfmArtist[]> {
    const body = await this.call('tag.getTopArtists', {
      tag,
      page: String(page),
      limit: String(limit),
    });
    return list((body?.topartists as Raw | undefined)?.artist)
      .map((raw) => ({ name: String(raw.name ?? '').trim(), match: null }))
      .filter((entry) => entry.name);
  }

  /** A track's tags, strongest first. */
  async trackTopTags(artist: string, track: string): Promise<LastfmTag[]> {
    const body = await this.call('track.getTopTags', { artist, track, autocorrect: '1' });
    return toTags(body?.toptags);
  }

  /** An artist's tags, strongest first. */
  async artistTopTags(artist: string): Promise<LastfmTag[]> {
    const body = await this.call('artist.getTopTags', { artist, autocorrect: '1' });
    return toTags(body?.toptags);
  }
}
