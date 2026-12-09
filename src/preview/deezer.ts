/**
 * Deezer preview fallback. Off by default (`SD_PREVIEW_DEEZER=false`).
 *
 * Deezer's API terms are stricter than Apple's about how previews may be used, which is why
 * this is opt-in. Deezer preview URLs are signed and expire, so a stream that fails is
 * re-resolved by track id.
 */
import { pageBackoff, readJson, request, sleep, UpstreamPageError } from '../http.ts';

export interface DeezerTrack {
  id: number;
  title: string;
  preview?: string;
  link?: string;
  isrc?: string;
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
  requestCount = 0;

  constructor(options: { api: string }) {
    this.api = options.api.replace(/\/+$/, '');
  }

  /**
   * A JSON body, or null on any failure. During a refresh (`wait`), an HTML page in place of
   * JSON is waited out with `retryTimings.pageBackoffMs`; a lookup for a waiting listener
   * gives up at once.
   */
  private async getJson<T>(path: string, timeoutMs = 15_000, wait = true): Promise<T | null> {
    const url = `${this.api}${path}`;
    for (let pages = 0; ; pages += 1) {
      this.requestCount += 1;
      try {
        const response = await request(url, { timeoutMs });
        if (!response.ok) {
          await response.body?.cancel();
          return null;
        }
        const body = await readJson<T & { error?: unknown }>(response, url);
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
      `/track/${encodeURIComponent(id)}`,
      timeoutMs,
      timeoutMs === undefined,
    );
  }

  async search(artist: string, title: string): Promise<DeezerTrack[]> {
    const q = `artist:"${artist.replace(/"/g, '')}" track:"${title.replace(/"/g, '')}"`;
    const body = await this.getJson<{ data?: DeezerTrack[] }>(
      `/search/track?q=${encodeURIComponent(q)}`,
    );
    return body?.data ?? [];
  }
}

/** The numeric track id in a `https://www.deezer.com/track/69018826` link. */
export function parseDeezerTrackId(url: string): string | null {
  return /deezer\.com\/(?:[a-z]{2}\/)?track\/(\d+)/i.exec(url)?.[1] ?? null;
}
