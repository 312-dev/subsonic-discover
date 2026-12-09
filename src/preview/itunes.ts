/**
 * iTunes Search API client (https://performance-partners.apple.com/search-api).
 *
 * Apple documents roughly 20 calls per minute per address, publishes no header to read the
 * remaining budget from, and answers 403 for several minutes once it is overrun. Every call
 * therefore takes a token from a bucket that refills at the configured rate, queued in order.
 * A batched `lookup?id=a,b,c` costs one token however many ids it carries.
 */
import { HttpError, pageBackoff, readJson, request, sleep, UpstreamPageError } from '../http.ts';
import { logger } from '../log.ts';

const log = logger('itunes');

export interface ItunesTrack {
  wrapperType?: string;
  kind?: string;
  trackId: number;
  collectionId: number;
  artistId: number;
  trackName: string;
  artistName: string;
  collectionName: string;
  collectionArtistName?: string;
  previewUrl?: string;
  artworkUrl100?: string;
  trackViewUrl?: string;
  releaseDate?: string;
  primaryGenreName?: string;
  trackNumber?: number;
  discNumber?: number;
  trackTimeMillis?: number;
  country?: string;
}

/** Ids per batched lookup. Apple accepts long lists; 150 keeps the URL comfortably short. */
const LOOKUP_BATCH = 150;
const BURST = 3;
/** After a 403/429 the whole client pauses this long before trying again. */
const PENALTY_MS = 60_000;

export class ItunesClient {
  private readonly api: string;
  private readonly refillMs: number;
  private tokens = BURST;
  private lastRefill = Date.now();
  private queue: Promise<void> = Promise.resolve();
  private pausedUntil = 0;
  requestCount = 0;

  constructor(options: { api: string; ratePerMinute: number }) {
    this.api = options.api.replace(/\/+$/, '');
    this.refillMs = 60_000 / options.ratePerMinute;
  }

  private takeToken(): Promise<void> {
    const turn = this.queue.then(async () => {
      for (;;) {
        const now = Date.now();
        if (now < this.pausedUntil) {
          await sleep(this.pausedUntil - now);
          continue;
        }
        this.tokens = Math.min(BURST, this.tokens + (now - this.lastRefill) / this.refillMs);
        this.lastRefill = now;
        if (this.tokens >= 1) {
          this.tokens -= 1;
          return;
        }
        await sleep((1 - this.tokens) * this.refillMs);
      }
    });
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async call(path: string): Promise<ItunesTrack[]> {
    const url = `${this.api}${path}`;
    let pages = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.takeToken();
      this.requestCount += 1;
      let response: Response;
      try {
        response = await request(url, { timeoutMs: 20_000 });
      } catch (error) {
        log.debug('request failed, retrying', { error });
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (response.status === 403 || response.status === 429) {
        await response.body?.cancel();
        this.pausedUntil = Date.now() + PENALTY_MS;
        log.warn('rate limited by Apple, pausing', {
          status: response.status,
          seconds: PENALTY_MS / 1000,
        });
        continue;
      }
      if (response.status >= 500) {
        await response.body?.cancel();
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new HttpError(response.status, url);
      }
      // Answered as `text/javascript`, but the body is JSON.
      try {
        const body = await readJson<{ results?: ItunesTrack[] }>(response, url);
        return body.results ?? [];
      } catch (error) {
        // An HTML page in place of JSON pauses every lookup, like a rate limit, and does not
        // use up an attempt.
        const wait = error instanceof UpstreamPageError ? pageBackoff(pages) : null;
        if (wait === null) {
          throw error;
        }
        pages += 1;
        attempt -= 1;
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + wait);
        log.warn(`${(error as Error).message}; pausing ${Math.round(wait / 1000)} s`);
      }
    }
    throw new Error(`iTunes request kept failing: ${new URL(url).pathname}`);
  }

  /**
   * One lookup for a listener waiting on playback: it skips the queue, the rate-limit pause and
   * the retries, and gives up after `timeoutMs`. It still spends a token, so the background
   * refresh slows down to make room for it.
   */
  async lookupNow(id: string, country: string, timeoutMs: number): Promise<ItunesTrack | null> {
    this.tokens -= 1;
    this.requestCount += 1;
    const url = `${this.api}/lookup?id=${encodeURIComponent(id)}&country=${encodeURIComponent(country)}`;
    const response = await request(url, { timeoutMs });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status, url);
    }
    const body = await readJson<{ results?: ItunesTrack[] }>(response, url);
    return (
      (body.results ?? []).find(
        (track) => track.kind === 'song' || track.wrapperType === 'track',
      ) ?? null
    );
  }

  /** Songs by Apple track id, in one or more batched calls. */
  async lookup(ids: string[], country: string): Promise<ItunesTrack[]> {
    const results: ItunesTrack[] = [];
    for (let index = 0; index < ids.length; index += LOOKUP_BATCH) {
      const batch = ids.slice(index, index + LOOKUP_BATCH);
      const found = await this.call(
        `/lookup?id=${batch.join(',')}&country=${encodeURIComponent(country)}`,
      );
      results.push(
        ...found.filter((track) => track.kind === 'song' || track.wrapperType === 'track'),
      );
    }
    return results;
  }

  /** Song search. `attribute: 'artistTerm'` limits matching to artist names. */
  async search(
    term: string,
    country: string,
    limit = 10,
    attribute?: 'artistTerm',
  ): Promise<ItunesTrack[]> {
    const params = new URLSearchParams({ term, entity: 'song', limit: String(limit), country });
    if (attribute) {
      params.set('attribute', attribute);
    }
    const found = await this.call(`/search?${params.toString()}`);
    return found.filter((track) => track.kind === 'song' || track.wrapperType === 'track');
  }
}

/** The artwork URL at a given square size. The size is a path segment Apple re-renders on demand. */
export function artworkAtSize(artworkUrl: string, pixels: number): string {
  return artworkUrl.replace(/\/\d+x\d+(bb)?(-\d+)?\.(jpg|png|webp)$/, `/${pixels}x${pixels}bb.jpg`);
}

/**
 * An Apple Music track link and its storefront, e.g. `https://music.apple.com/gb/song/671942200`
 * or `.../album/name/123?i=671942200`. Track ids are per storefront: looking up a `gb` id in
 * the default `us` store returns nothing, so the storefront travels with the id.
 */
export function parseAppleMusicUrl(url: string): { id: string; storefront: string } | null {
  const match = /(?:music|itunes)\.apple\.com\/([a-z]{2})\//i.exec(url);
  if (!match?.[1]) {
    return null;
  }
  const albumTrackId = /[?&]i=(\d+)/.exec(url)?.[1];
  const songId = /\/song\/(?:[^/?#]*\/)?(\d+)/.exec(url)?.[1];
  const id = albumTrackId ?? songId;
  return id ? { id, storefront: match[1].toLowerCase() } : null;
}
