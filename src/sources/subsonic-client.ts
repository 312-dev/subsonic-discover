/**
 * A minimal Subsonic API client, used to read the user's own library.
 *
 * Authenticates with token auth (`t` = md5(password + salt), `s` = salt), so the password is
 * never sent over the wire.
 */
import { createHash, randomBytes } from 'node:crypto';

import { HttpError, request } from '../http.ts';

export interface SubsonicSong {
  id: string;
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  displayAlbumArtist?: string;
  genre?: string;
  /** The album's year as the server has it: a reissue's when the copy is a reissue. */
  year?: number;
  playCount?: number;
  musicBrainzId?: string;
  /** OpenSubsonic: a list of ISRCs. Some servers send a single string. */
  isrc?: string[] | string;
  artists?: Array<{ id?: string; name: string }>;
  albumArtists?: Array<{ id?: string; name: string }>;
}

export class SubsonicError extends Error {
  override name = 'SubsonicError';
  readonly code: number;

  constructor(code: number, message: string) {
    super(`Subsonic error ${code}: ${message}`);
    this.code = code;
  }
}

export class SubsonicClient {
  private readonly baseUrl: string;
  private readonly user: string;
  private readonly password: string;

  constructor(options: { url: string; user: string; password: string }) {
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.user = options.user;
    this.password = options.password;
  }

  async call<T>(method: string, params: Record<string, string | number> = {}): Promise<T> {
    const salt = randomBytes(8).toString('hex');
    const token = createHash('md5')
      .update(this.password + salt)
      .digest('hex');
    const query = new URLSearchParams({
      u: this.user,
      t: token,
      s: salt,
      v: '1.16.1',
      c: 'subsonic-discover',
      f: 'json',
    });
    for (const [key, value] of Object.entries(params)) {
      query.set(key, String(value));
    }
    const url = `${this.baseUrl}/rest/${method}?${query.toString()}`;
    const response = await request(url, { timeoutMs: 60_000 });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status, url);
    }
    const body = (await response.json()) as { 'subsonic-response'?: Record<string, unknown> };
    const envelope = body['subsonic-response'];
    if (!envelope) {
      throw new Error(`library server answered ${method} without a subsonic-response`);
    }
    if (envelope.status !== 'ok') {
      const error = (envelope.error ?? {}) as { code?: number; message?: string };
      throw new SubsonicError(error.code ?? 0, error.message ?? 'unknown error');
    }
    return envelope as T;
  }

  /** The user's playlists on the server: `getPlaylists`. */
  async playlists(): Promise<Array<{ id: string; name: string }>> {
    const body = await this.call<{
      playlists?: { playlist?: Array<{ id: string; name: string }> };
    }>('getPlaylists');
    return body.playlists?.playlist ?? [];
  }

  /** A playlist's songs: `getPlaylist`. */
  async playlistSongs(id: string): Promise<SubsonicSong[]> {
    const body = await this.call<{ playlist?: { entry?: SubsonicSong[] } }>('getPlaylist', { id });
    return body.playlist?.entry ?? [];
  }

  /** One page of songs from an empty-query `search3`. */
  async songPage(offset: number, count: number, query: string): Promise<SubsonicSong[]> {
    const body = await this.call<{ searchResult3?: { song?: SubsonicSong[] } }>('search3', {
      query,
      songCount: count,
      songOffset: offset,
      artistCount: 0,
      albumCount: 0,
    });
    return body.searchResult3?.song ?? [];
  }
}
