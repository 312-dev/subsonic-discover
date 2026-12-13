/**
 * Deezer's public API: the preview fallback (`SD_PREVIEW_DEEZER`, off by default) and the
 * Deezer discovery lane (`SD_DEEZER_LANE`, off by default; see discovery/deezer-lane.ts).
 *
 * Deezer's API terms are stricter than Apple's about how previews may be used, which is why
 * the fallback is opt-in. Deezer preview URLs are signed and expire, so a stream that fails is
 * re-resolved by track id.
 *
 * Rate: measured on 2026-12-11, about 50 requests in 5 seconds were answered and the rest got
 * HTTP 200 with `{"error":{"type":"Exception","message":"Quota limit exceeded","code":4}}`
 * and no rate-limit headers (the documentation is behind a login). Every request here waits
 * for a slot in a window of `RATE_LIMIT` requests per `RATE_WINDOW_MS`; a quota answer
 * during a refresh waits a window and asks again, up to `QUOTA_RETRIES` times.
 */
import { pageBackoff, readJson, request, sleep, UpstreamPageError } from '../http.ts';

/** Requests per window: under the measured 50, for room beside other users of the address. */
export const RATE_LIMIT = 40;
export const RATE_WINDOW_MS = 5000;
const QUOTA_RETRIES = 3;
/** Deezer's error code for an exceeded quota. */
const QUOTA_CODE = 4;

export interface DeezerArtist {
  id: number;
  name: string;
  nb_fan?: number;
}

export interface DeezerTrack {
  id: number;
  title: string;
  preview?: string;
  link?: string;
  /** In the full track object (`track`), not in lists (radio, top, search). */
  isrc?: string;
  /** Beats per minute, in the full track object; 0 when Deezer has not measured it. */
  bpm?: number;
  /** Loudness in dB, in the full track object. */
  gain?: number;
  track_position?: number;
  disk_number?: number;
  release_date?: string;
  artist?: { id: number; name: string };
  album?: {
    id: number;
    title: string;
    cover_xl?: string;
    cover_big?: string;
    release_date?: string;
  };
}

export class DeezerClient {
  private readonly api: string;
  private readonly rateLimit: number;
  private readonly windowMs: number;
  /** When each request of the current window was sent. */
  private readonly sent: number[] = [];
  requestCount = 0;
  /** Requests per endpoint ("track", "search", "artistTop" and so on), for the bank's report. */
  readonly requestsByCall: Record<string, number> = {};

  constructor(options: { api: string; rateLimit?: number; windowMs?: number }) {
    this.api = options.api.replace(/\/+$/, '');
    this.rateLimit = options.rateLimit ?? RATE_LIMIT;
    this.windowMs = options.windowMs ?? RATE_WINDOW_MS;
  }

  /** Waits until a request fits in the rate window, and takes the slot. */
  private async slot(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (this.sent.length > 0 && now - (this.sent[0] as number) >= this.windowMs) {
        this.sent.shift();
      }
      if (this.sent.length < this.rateLimit) {
        this.sent.push(now);
        return;
      }
      await sleep(this.windowMs - (now - (this.sent[0] as number)) + 1);
    }
  }

  /**
   * A JSON body, or null on any failure. During a refresh (`wait`), an HTML page in place of
   * JSON is waited out with `retryTimings.pageBackoffMs` and a quota answer with a rate
   * window; a lookup for a waiting listener gives up at once.
   */
  private async getJson<T>(
    call: string,
    path: string,
    timeoutMs = 15_000,
    wait = true,
  ): Promise<T | null> {
    const url = `${this.api}${path}`;
    for (let pages = 0, quotas = 0; ; pages += 1) {
      await this.slot();
      this.requestCount += 1;
      this.requestsByCall[call] = (this.requestsByCall[call] ?? 0) + 1;
      try {
        const response = await request(url, { timeoutMs });
        if (!response.ok) {
          await response.body?.cancel();
          return null;
        }
        const body = await readJson<T & { error?: { code?: number } }>(response, url);
        if (body.error?.code === QUOTA_CODE && wait && quotas < QUOTA_RETRIES) {
          quotas += 1;
          await sleep(this.windowMs);
          continue;
        }
        return body.error ? null : body;
      } catch (error) {
        const delay = wait && error instanceof UpstreamPageError ? pageBackoff(pages) : null;
        if (delay === null) {
          return null;
        }
        await sleep(delay);
      }
    }
  }

  track(id: string, timeoutMs?: number): Promise<DeezerTrack | null> {
    return this.getJson<DeezerTrack>(
      'track',

      `/track/${encodeURIComponent(id)}`,
      timeoutMs,
      timeoutMs === undefined,
    );
  }

  async search(artist: string, title: string): Promise<DeezerTrack[]> {
    const q = `artist:"${artist.replace(/"/g, '')}" track:"${title.replace(/"/g, '')}"`;
    const body = await this.getJson<{ data?: DeezerTrack[] }>(
      'search',

      `/search/track?q=${encodeURIComponent(q)}`,
    );
    return body?.data ?? [];
  }

  /** Artists whose name matches `name`, Deezer's best match first. */
  async searchArtist(name: string, limit = 5): Promise<DeezerArtist[]> {
    const body = await this.getJson<{ data?: DeezerArtist[] }>(
      'searchArtist',

      `/search/artist?q=${encodeURIComponent(name)}&limit=${limit}`,
    );
    return body?.data ?? [];
  }

  /** Artists Deezer relates to an artist (it lists up to 20). */
  async relatedArtists(artistId: number): Promise<DeezerArtist[]> {
    const body = await this.getJson<{ data?: DeezerArtist[] }>(
      'relatedArtists',
      `/artist/${artistId}/related`,
    );
    return body?.data ?? [];
  }

  /** Tracks of an artist's Deezer radio: the artist and artists like them. */
  async artistRadio(artistId: number): Promise<DeezerTrack[]> {
    const body = await this.getJson<{ data?: DeezerTrack[] }>(
      'artistRadio',
      `/artist/${artistId}/radio`,
    );
    return body?.data ?? [];
  }

  /** Public playlists whose title matches `query`, Deezer's best match first. */
  async searchPlaylists(
    query: string,
    limit = 10,
  ): Promise<Array<{ id: number; title: string; nb_tracks: number }>> {
    const body = await this.getJson<{
      data?: Array<{ id: number; title: string; nb_tracks: number }>;
    }>('searchPlaylists', `/search/playlist?q=${encodeURIComponent(query)}&limit=${limit}`);
    return body?.data ?? [];
  }

  /** A playlist's tracks, in order, at most `limit`. */
  async playlistTracks(id: number, limit = 100): Promise<DeezerTrack[]> {
    const body = await this.getJson<{ data?: DeezerTrack[] }>(
      'playlistTracks',

      `/playlist/${id}/tracks?limit=${limit}`,
    );
    return body?.data ?? [];
  }

  /** An artist's albums, singles and compilations on Deezer, at most `limit`, in no set order. */
  async artistAlbums(
    artistId: number,
    limit = 100,
  ): Promise<Array<{ id: number; title: string; release_date?: string }>> {
    const body = await this.getJson<{
      data?: Array<{ id: number; title: string; release_date?: string }>;
    }>('artistAlbums', `/artist/${artistId}/albums?limit=${limit}`);
    return body?.data ?? [];
  }

  /** An artist's most played tracks on Deezer. */
  async artistTop(artistId: number, limit: number): Promise<DeezerTrack[]> {
    const body = await this.getJson<{ data?: DeezerTrack[] }>(
      'artistTop',

      `/artist/${artistId}/top?limit=${limit}`,
    );
    return body?.data ?? [];
  }
}

/** The numeric track id in a `https://www.deezer.com/track/69018826` link. */
export function parseDeezerTrackId(url: string): string | null {
  return /deezer\.com\/(?:[a-z]{2}\/)?track\/(\d+)/i.exec(url)?.[1] ?? null;
}
