/**
 * ListenBrainz client: one rate gate in front of every request to the main API, plus the
 * endpoints the discovery job reads.
 *
 * The allowance is about thirty requests per ten seconds per address, and the service says
 * where the window stands on every response (`X-RateLimit-Remaining`, `X-RateLimit-Reset-In`).
 * The gate keeps that reading in one place and holds requests while the window is nearly
 * spent. Background work (the listen-history walk) stops at a deeper reserve so foreground
 * requests in the same window are served first.
 *
 * ListenBrainz also sheds load with 502/503 and by closing connections, and recovers within
 * seconds, so server faults and network errors are retried with backoff. An HTML page served
 * in place of JSON (a bot check in front of the API) is waited out with a longer backoff. The
 * labs host (similarity) publishes no rate headers and is asked for little, so it is not gated.
 */
import {
  HttpError,
  isAbortError,
  pageBackoff,
  readJson,
  request,
  sleep,
  UpstreamPageError,
} from '../http.ts';
import { logger } from '../log.ts';
import type {
  LbArtistMetadataEntry,
  LbArtistStat,
  LbFreshRelease,
  LbListen,
  LbPlaylistSummary,
  LbPlaylistTrack,
  LbPopularRecording,
  LbRecommendation,
  LbRecordingMetadata,
  LbRecordingStat,
  LbSimilarArtist,
  LbSimilarRecording,
  LbSimilarUser,
  LbTagRadioRecording,
} from './listenbrainz-types.ts';

const log = logger('listenbrainz');

/** Requests left in the window at which foreground requests wait. */
const RESERVE = 4;
/** Requests left at which background requests wait: most of the window. */
const BACKGROUND_RESERVE = 18;
const MAX_IN_FLIGHT = 4;
const RESET_MARGIN_MS = 250;
const RETRIES = 3;

/**
 * MusicBrainz ids per metadata request. Bounded by URL length: about 100 ids fit in the 4 KB
 * request line the service accepts, and an oversized one fails as a 502, not a 400.
 */
export const METADATA_BATCH_SIZE = 75;

const SIMILAR_ARTISTS_ALGORITHM =
  'session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30';
const SIMILAR_RECORDINGS_ALGORITHM =
  'session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30';

export class ListenBrainzClient {
  private readonly api: string;
  private readonly labs: string;
  private readonly token: string | null;
  private inFlight = 0;
  private remaining = Number.POSITIVE_INFINITY;
  private resetAt = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly waitingBackground: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  /** Requests issued, for the refresh statistics. */
  requestCount = 0;

  constructor(options: { api: string; labs: string; token?: string | null }) {
    this.api = options.api.replace(/\/+$/, '');
    this.labs = options.labs.replace(/\/+$/, '');
    this.token = options.token ?? null;
  }

  /**
   * A gated request against the main API, retried on server faults and dropped connections.
   * An HTML page in place of JSON (a bot check) holds the whole gate for the backoff in
   * `retryTimings.pageBackoffMs`, so every request waits it out together.
   */
  async get<T>(
    path: string,
    options: { background?: boolean; signal?: AbortSignal } = {},
  ): Promise<T | undefined> {
    const url = `${this.api}/1${path}`;
    let lastError: unknown;
    let pages = 0;
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      options.signal?.throwIfAborted();
      try {
        const headers: Record<string, string> = this.token
          ? { Authorization: `Token ${this.token}` }
          : {};
        const response = await this.gated(
          url,
          { signal: options.signal, headers },
          options.background ?? false,
        );
        if (response.status === 429) {
          // The gate has read the reset headers and holds the next request until then.
          await response.body?.cancel();
          lastError = new HttpError(429, url);
          continue;
        }
        if (response.status >= 500) {
          lastError = new HttpError(response.status, url);
          await response.body?.cancel();
          await sleep(Math.min(1000 * 2 ** attempt, 8000), options.signal);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new HttpError(response.status, url);
        }
        // "No data for this user and range" is answered with 204 and no body.
        if (response.status === 204) {
          return undefined;
        }
        return await readJson<T>(response, url);
      } catch (error) {
        if (error instanceof UpstreamPageError) {
          const wait = pageBackoff(pages);
          if (wait === null) {
            throw error;
          }
          pages += 1;
          this.holdFor(wait);
          log.warn(`${error.message}; waiting ${Math.round(wait / 1000)} s before retrying`);
          // A page does not use up a server-fault retry.
          attempt -= 1;
          lastError = error;
          continue;
        }
        if (error instanceof HttpError || (isAbortError(error) && options.signal?.aborted)) {
          throw error;
        }
        lastError = error;
        await sleep(Math.min(1000 * 2 ** attempt, 8000), options.signal);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Holds every queued request for `ms`, as a 429 does. */
  private holdFor(ms: number): void {
    this.remaining = 0;
    this.resetAt = Math.max(this.resetAt, Date.now() + ms);
  }

  async post(path: string, body: unknown): Promise<void> {
    if (!this.token) {
      throw new Error('a ListenBrainz token is needed for this request');
    }
    const url = `${this.api}/1${path}`;
    const response = await this.gated(
      url,
      {
        method: 'POST',
        headers: { Authorization: `Token ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      false,
    );
    await response.body?.cancel();
    if (!response.ok) {
      throw new HttpError(response.status, url);
    }
  }

  private async gated(
    url: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    },
    background: boolean,
  ): Promise<Response> {
    await this.acquire(background);
    try {
      this.requestCount += 1;
      const response = await request(url, { ...init, timeoutMs: 30_000 });
      this.observe(response);
      return response;
    } finally {
      this.inFlight -= 1;
      this.pump();
    }
  }

  private acquire(background: boolean): Promise<void> {
    return new Promise((resolve) => {
      (background ? this.waitingBackground : this.waiting).push(resolve);
      this.pump();
    });
  }

  private holdMs(reserve: number): number {
    if (Date.now() >= this.resetAt) {
      this.remaining = Number.POSITIVE_INFINITY;
      return 0;
    }
    return this.remaining > reserve ? 0 : this.resetAt - Date.now() + RESET_MARGIN_MS;
  }

  private observe(response: Response): void {
    const resetIn = Number(response.headers.get('x-ratelimit-reset-in') ?? NaN);
    const left = Number(response.headers.get('x-ratelimit-remaining') ?? NaN);
    if (Number.isFinite(resetIn)) {
      this.resetAt = Date.now() + resetIn * 1000;
    }
    if (response.status === 429) {
      this.remaining = 0;
      if (!Number.isFinite(resetIn)) {
        this.resetAt = Math.max(this.resetAt, Date.now() + 10_000);
      }
      return;
    }
    if (Number.isFinite(left)) {
      this.remaining = left;
    }
  }

  private pump(): void {
    while (this.inFlight < MAX_IN_FLIGHT) {
      const background = this.waiting.length === 0;
      const queue = background ? this.waitingBackground : this.waiting;
      if (queue.length === 0) {
        return;
      }
      const wait = this.holdMs(background ? BACKGROUND_RESERVE : RESERVE);
      if (wait > 0) {
        if (this.timer === null) {
          this.timer = setTimeout(() => {
            this.timer = null;
            this.pump();
          }, wait);
        }
        return;
      }
      this.inFlight += 1;
      this.remaining -= 1;
      queue.shift()?.();
    }
  }

  /** Similarity on the labs host. Seeds are a repeated query parameter, not a list. */
  private async labsGet<T>(
    path: string,
    parameter: string,
    mbids: string[],
    algorithm: string,
  ): Promise<T[]> {
    const params = new URLSearchParams();
    for (const mbid of mbids) {
      params.append(parameter, mbid);
    }
    params.set('algorithm', algorithm);
    const url = `${this.labs}${path}?${params.toString()}`;
    let lastError: unknown;
    let pages = 0;
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      try {
        const response = await request(url, { timeoutMs: 30_000 });
        if (response.status >= 500) {
          lastError = new HttpError(response.status, url);
          await response.body?.cancel();
          await sleep(Math.min(1000 * 2 ** attempt, 8000));
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new HttpError(response.status, url);
        }
        return await readJson<T[]>(response, url);
      } catch (error) {
        if (error instanceof UpstreamPageError) {
          const wait = pageBackoff(pages);
          if (wait === null) {
            throw error;
          }
          pages += 1;
          log.warn(`${error.message}; waiting ${Math.round(wait / 1000)} s before retrying`);
          attempt -= 1;
          lastError = error;
          await sleep(wait);
          continue;
        }
        if (error instanceof HttpError) {
          throw error;
        }
        lastError = error;
        await sleep(Math.min(1000 * 2 ** attempt, 8000));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  // Endpoints ---------------------------------------------------------------------------

  async playlistsCreatedFor(user: string): Promise<LbPlaylistSummary[]> {
    const body = await this.get<{ playlists: LbPlaylistSummary[] }>(
      `/user/${encodeURIComponent(user)}/playlists/createdfor`,
    );
    return body?.playlists ?? [];
  }

  async playlist(mbid: string): Promise<LbPlaylistTrack[]> {
    const body = await this.get<{ playlist: { track: LbPlaylistTrack[] } }>(`/playlist/${mbid}`);
    return body?.playlist.track ?? [];
  }

  async recommendations(user: string, count = 200): Promise<LbRecommendation[]> {
    const body = await this.get<{ payload: { mbids: LbRecommendation[] } }>(
      `/cf/recommendation/user/${encodeURIComponent(user)}/recording?count=${count}`,
    );
    return body?.payload.mbids ?? [];
  }

  async topArtists(user: string, range: string, count: number): Promise<LbArtistStat[]> {
    const body = await this.get<{ payload: { artists: LbArtistStat[] } }>(
      `/stats/user/${encodeURIComponent(user)}/artists?range=${range}&count=${count}`,
    );
    return body?.payload.artists ?? [];
  }

  async topRecordings(user: string, range: string, count: number): Promise<LbRecordingStat[]> {
    const body = await this.get<{ payload: { recordings: LbRecordingStat[] } }>(
      `/stats/user/${encodeURIComponent(user)}/recordings?range=${range}&count=${count}`,
    );
    return body?.payload.recordings ?? [];
  }

  async similarUsers(user: string): Promise<LbSimilarUser[]> {
    const body = await this.get<{ payload: LbSimilarUser[] }>(
      `/user/${encodeURIComponent(user)}/similar-users`,
    );
    return [...(body?.payload ?? [])].sort((a, b) => b.similarity - a.similarity);
  }

  /** New releases scored against the user's listening. `days` is capped at 90 by the API. */
  async freshReleases(user: string, days = 90): Promise<LbFreshRelease[]> {
    const body = await this.get<{ payload: { releases: LbFreshRelease[] } }>(
      `/user/${encodeURIComponent(user)}/fresh_releases?days=${days}`,
    );
    return body?.payload.releases ?? [];
  }

  async topRecordingsForArtist(artistMbid: string): Promise<LbPopularRecording[]> {
    const body = await this.get<LbPopularRecording[]>(
      `/popularity/top-recordings-for-artist/${artistMbid}`,
    );
    return body ?? [];
  }

  /** Recordings carrying a tag, from LB Radio. `pop_begin`/`pop_end` are popularity percentiles. */
  async tagRadio(
    tag: string,
    count: number,
    popBegin = 0,
    popEnd = 70,
  ): Promise<LbTagRadioRecording[]> {
    const params = new URLSearchParams({
      tag,
      operator: 'or',
      pop_begin: String(popBegin),
      pop_end: String(popEnd),
      count: String(count),
    });
    const body = await this.get<LbTagRadioRecording[]>(`/lb-radio/tags?${params.toString()}`);
    return body ?? [];
  }

  /** Recording metadata in batches, keyed by MBID. A failed batch is logged and skipped. */
  async recordingMetadata(mbids: string[]): Promise<LbRecordingMetadata> {
    const merged: LbRecordingMetadata = {};
    for (let index = 0; index < mbids.length; index += METADATA_BATCH_SIZE) {
      const batch = mbids.slice(index, index + METADATA_BATCH_SIZE);
      try {
        const result = await this.get<LbRecordingMetadata>(
          `/metadata/recording/?recording_mbids=${batch.join(',')}&inc=artist+release+tag`,
        );
        Object.assign(merged, result ?? {});
      } catch (error) {
        log.warn('recording metadata batch failed', { size: batch.length, error });
      }
    }
    return merged;
  }

  async artistMetadata(mbids: string[]): Promise<LbArtistMetadataEntry[]> {
    const entries: LbArtistMetadataEntry[] = [];
    for (let index = 0; index < mbids.length; index += METADATA_BATCH_SIZE) {
      const batch = mbids.slice(index, index + METADATA_BATCH_SIZE);
      try {
        const result = await this.get<LbArtistMetadataEntry[]>(
          `/metadata/artist/?artist_mbids=${batch.join(',')}&inc=tag`,
        );
        entries.push(...(result ?? []));
      } catch (error) {
        log.warn('artist metadata batch failed', { size: batch.length, error });
      }
    }
    return entries;
  }

  similarArtists(seeds: string[]): Promise<LbSimilarArtist[]> {
    if (seeds.length === 0) {
      return Promise.resolve([]);
    }
    return this.labsGet('/similar-artists/json', 'artist_mbids', seeds, SIMILAR_ARTISTS_ALGORITHM);
  }

  similarRecordings(seeds: string[]): Promise<LbSimilarRecording[]> {
    if (seeds.length === 0) {
      return Promise.resolve([]);
    }
    return this.labsGet(
      '/similar-recordings/json',
      'recording_mbids',
      seeds,
      SIMILAR_RECORDINGS_ALGORITHM,
    );
  }

  async listenCount(user: string): Promise<number> {
    const body = await this.get<{ payload: { count: number } }>(
      `/user/${encodeURIComponent(user)}/listen-count`,
      { background: true },
    );
    return body?.payload.count ?? 0;
  }

  /** One page of listens, newest first, strictly older than `maxTs` when given. */
  async listens(user: string, maxTs: number | null, count = 1000): Promise<LbListen[]> {
    const params = new URLSearchParams({ count: String(count) });
    if (maxTs !== null) {
      params.set('max_ts', String(maxTs));
    }
    const body = await this.get<{ payload: { listens: LbListen[] } }>(
      `/user/${encodeURIComponent(user)}/listens?${params.toString()}`,
      { background: true },
    );
    return body?.payload.listens ?? [];
  }

  /** Sends "love" feedback for a recording. Needs a user token. */
  love(recordingMbid: string): Promise<void> {
    return this.post('/feedback/recording-feedback', { recording_mbid: recordingMbid, score: 1 });
  }
}
