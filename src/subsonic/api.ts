/**
 * Subsonic and OpenSubsonic API methods over the in-memory catalog.
 *
 * Every method returns the JSON-shaped payload that goes inside `subsonic-response`; the
 * router serializes it as JSON or XML. Binary methods (`stream`, `getCoverArt`) live in their
 * own modules. Previews are read-only: playlist edits are refused with code 50.
 */
import { getTrackById, type AlbumView, type ArtistView, type Catalog } from '../catalog/store.ts';
import type { Track } from '../catalog/types.ts';
import type { Config, UserConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { scheduleOfPlaylist } from '../discovery/schedules.ts';
import { normalizeName } from '../discovery/normalize.ts';
import type { HookDispatcher, HookEventData, TrackInfo } from '../hooks/dispatcher.ts';
import { logger } from '../log.ts';
import { describeSchedule } from '../scheduler.ts';
import { playlistChangedAt } from '../owned-sweep.ts';
import { addLocalPlay, isSeededSong } from '../sources/listen-index.ts';
import type { ListenBrainzClient } from '../sources/listenbrainz.ts';
import type { Params } from './params.ts';
import { ErrorCode, SubsonicApiError } from './response.ts';

const log = logger('api');

export const PREVIEW_SECONDS = 30;
const FOLDER_ID = 1;

export interface ApiContext {
  db: Db;
  catalog: Catalog;
  config: Config;
  hooks: HookDispatcher;
  lb: ListenBrainzClient | null;
  user: UserConfig;
  params: Params;
  /** The time, in milliseconds; tests replace it. */
  now: () => number;
}

type Payload = Record<string, unknown>;

interface UserState {
  starred: Map<string, number>;
  ratings: Map<string, number>;
  plays: Map<string, { count: number; last: number }>;
}

function userState(ctx: ApiContext): UserState {
  const name = ctx.user.username;
  const starred = new Map(
    (
      ctx.db
        .prepare('SELECT track_id, starred_at FROM stars WHERE username = ?')
        .all(name) as Array<{
        track_id: string;
        starred_at: number;
      }>
    ).map((row) => [row.track_id, row.starred_at]),
  );
  const ratings = new Map(
    (
      ctx.db.prepare('SELECT track_id, rating FROM ratings WHERE username = ?').all(name) as Array<{
        track_id: string;
        rating: number;
      }>
    ).map((row) => [row.track_id, row.rating]),
  );
  const plays = new Map(
    (
      ctx.db
        .prepare(
          'SELECT track_id, COUNT(*) AS count, MAX(played_at) AS last FROM plays WHERE username = ? GROUP BY track_id',
        )
        .all(name) as Array<{ track_id: string; count: number; last: number }>
    ).map((row) => [row.track_id, { count: row.count, last: row.last }]),
  );
  return { starred, ratings, plays };
}

const iso = (ms: number) => new Date(ms).toISOString();

export function songJson(track: Track, state?: UserState): Payload {
  const starred = state?.starred.get(track.id);
  const rating = state?.ratings.get(track.id);
  const plays = state?.plays.get(track.id);
  return {
    id: track.id,
    parent: track.albumId,
    isDir: false,
    title: track.title,
    album: track.album,
    artist: track.artist,
    track: track.trackNumber ?? undefined,
    year: track.year ?? undefined,
    genre: track.genre ?? undefined,
    coverArt: track.id,
    contentType: 'audio/mp4',
    suffix: 'm4a',
    duration: PREVIEW_SECONDS,
    bitRate: 256,
    path: `preview/${track.id}.m4a`,
    discNumber: track.discNumber ?? undefined,
    created: iso(track.createdAt),
    albumId: track.albumId,
    artistId: track.artistId,
    type: 'music',
    mediaType: 'song',
    isVideo: false,
    starred: starred ? iso(starred) : undefined,
    userRating: rating ?? undefined,
    playCount: plays?.count ?? 0,
    played: plays ? iso(plays.last) : undefined,
    comment: track.appleUrl
      ? `30 second preview. Full track: ${track.appleUrl}`
      : '30 second preview',
    musicBrainzId: track.recordingMbid ?? undefined,
    isrc: track.isrc ? [track.isrc] : [],
    genres: track.genre ? [{ name: track.genre }] : [],
    artists: [{ id: track.artistId, name: track.artist }],
    displayArtist: track.artist,
    albumArtists: [{ id: track.artistId, name: track.artist }],
    displayAlbumArtist: track.artist,
  };
}

export function albumJson(album: AlbumView, state?: UserState): Payload {
  const starred = state?.starred.get(album.id);
  return {
    id: album.id,
    name: album.name,
    title: album.name,
    album: album.name,
    artist: album.artist,
    artistId: album.artistId,
    coverArt: album.id,
    songCount: album.songs.length,
    duration: album.songs.length * PREVIEW_SECONDS,
    playCount: album.songs.reduce((sum, song) => sum + (state?.plays.get(song.id)?.count ?? 0), 0),
    created: iso(album.created),
    year: album.year ?? undefined,
    genre: album.genre ?? undefined,
    starred: starred ? iso(starred) : undefined,
    isDir: true,
    parent: album.artistId,
    genres: album.genre ? [{ name: album.genre }] : [],
    artists: [{ id: album.artistId, name: album.artist }],
    displayArtist: album.artist,
    isCompilation: false,
  };
}

export function artistJson(artist: ArtistView, state?: UserState): Payload {
  const starred = state?.starred.get(artist.id);
  return {
    id: artist.id,
    name: artist.name,
    albumCount: artist.albums.length,
    coverArt: artist.id,
    starred: starred ? iso(starred) : undefined,
  };
}

/**
 * A playlist's description: what it is, then when it resets, from its schedule as configured
 * now ("Updates every Friday."), so a change of schedule shows without a rebuild.
 */
export function playlistComment(playlist: { id: string; comment: string }, config: Config): string {
  const when = describeSchedule(scheduleOfPlaylist(playlist.id, config));
  return playlist.comment ? `${playlist.comment.replace(/\.?$/, '.')} ${when}` : when;
}

function playlistJson(
  ctx: ApiContext,
  playlist: { id: string; name: string; comment: string; trackIds: string[] },
): Payload {
  // A playlist that lost a bought track between refreshes counts as changed from then on.
  const changed = iso(
    Math.max(ctx.catalog.cycle?.finishedAt ?? Date.now(), playlistChangedAt(ctx.db, playlist.id)),
  );
  return {
    id: playlist.id,
    name: playlist.name,
    comment: playlistComment(playlist, ctx.config),
    owner: ctx.user.username,
    public: true,
    songCount: playlist.trackIds.length,
    duration: playlist.trackIds.length * PREVIEW_SECONDS,
    created: changed,
    changed,
    coverArt: playlist.id,
    readonly: true,
  };
}

function page<T>(items: T[], offset: number, count: number): T[] {
  return count <= 0 ? [] : items.slice(offset, offset + count);
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
  }
  return copy;
}

function indexOf(ctx: ApiContext, state: UserState): Payload[] {
  const groups = new Map<string, Payload[]>();
  for (const artist of ctx.catalog.artists) {
    const stripped = artist.name.replace(/^(the|an|a)\s+/i, '');
    const first = stripped.charAt(0).toUpperCase();
    const letter = /[A-Z]/.test(first) ? first : '#';
    groups.set(letter, [...(groups.get(letter) ?? []), artistJson(artist, state)]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)))
    .map(([name, artist]) => ({ name, artist }));
}

function findSong(ctx: ApiContext, id: string): Track {
  const song = ctx.catalog.song(id);
  if (!song) {
    throw new SubsonicApiError(ErrorCode.NotFound, 'Song not found');
  }
  return song;
}

function trackInfo(ctx: ApiContext, track: Track): TrackInfo {
  return {
    id: track.id,
    artist: track.artist,
    title: track.title,
    album: track.album,
    isrc: track.isrc,
    musicbrainz_id: track.recordingMbid,
    apple_url: track.appleUrl,
    apple_track_id: track.provider === 'itunes' ? track.providerTrackId : null,
    genre: track.genre,
    playlist: ctx.catalog.playlistOf(track.id)?.name ?? null,
  };
}

function emit(
  ctx: ApiContext,
  data: Omit<HookEventData, 'user' | 'timestamp'> & { timestamp?: number },
): void {
  ctx.hooks.emit({
    ...data,
    user: ctx.user.username,
    timestamp: data.timestamp ?? Math.floor(Date.now() / 1000),
  });
}

function matchingSearch(query: string): (text: string) => boolean {
  const cleaned = query
    .replace(/^"+|"+$/g, '')
    .replace(/\*/g, '')
    .trim();
  const words = normalizeName(cleaned).split(' ').filter(Boolean);
  if (words.length === 0) {
    return () => true;
  }
  return (text) => {
    const normalized = ` ${normalizeName(text)} `;
    return words.every((word) => normalized.includes(word));
  };
}

function albumList(ctx: ApiContext, state: UserState): AlbumView[] {
  const type = ctx.params.require('type');
  const albums = ctx.catalog.albums;
  const lastPlay = (album: AlbumView) =>
    Math.max(0, ...album.songs.map((song) => state.plays.get(song.id)?.last ?? 0));
  const playCount = (album: AlbumView) =>
    album.songs.reduce((sum, song) => sum + (state.plays.get(song.id)?.count ?? 0), 0);
  switch (type) {
    case 'newest':
      return [...albums].sort((a, b) => b.created - a.created);
    case 'recent':
      return albums
        .filter((album) => lastPlay(album) > 0)
        .sort((a, b) => lastPlay(b) - lastPlay(a));
    case 'frequent':
      return albums
        .filter((album) => playCount(album) > 0)
        .sort((a, b) => playCount(b) - playCount(a));
    case 'random':
      return shuffle(albums);
    case 'alphabeticalByName':
      return [...albums].sort((a, b) => a.name.localeCompare(b.name));
    case 'alphabeticalByArtist':
      return [...albums].sort(
        (a, b) => a.artist.localeCompare(b.artist) || a.name.localeCompare(b.name),
      );
    case 'starred':
      return albums.filter(
        (album) =>
          state.starred.has(album.id) || album.songs.some((song) => state.starred.has(song.id)),
      );
    case 'highest':
      return albums
        .filter((album) => album.songs.some((song) => state.ratings.has(song.id)))
        .sort(
          (a, b) =>
            Math.max(...b.songs.map((song) => state.ratings.get(song.id) ?? 0)) -
            Math.max(...a.songs.map((song) => state.ratings.get(song.id) ?? 0)),
        );
    case 'byGenre': {
      const genre = ctx.params.require('genre').toLowerCase();
      return albums.filter((album) =>
        album.songs.some((song) => song.genre?.toLowerCase() === genre),
      );
    }
    case 'byYear': {
      const from = ctx.params.int('fromYear', 0);
      const to = ctx.params.int('toYear', 9999);
      const low = Math.min(from, to);
      const high = Math.max(from, to);
      const inRange = albums.filter(
        (album) => album.year !== null && album.year >= low && album.year <= high,
      );
      return inRange.sort((a, b) =>
        from <= to ? (a.year ?? 0) - (b.year ?? 0) : (b.year ?? 0) - (a.year ?? 0),
      );
    }
    default:
      throw new SubsonicApiError(ErrorCode.Generic, `Unknown album list type: ${type}`);
  }
}

/**
 * A song by id: the current catalog first, then any track offered in an earlier week. Clients
 * keep showing last week's playlists until they sync, and `stream` still plays those tracks,
 * so stars, ratings and scrobbles on them must count too.
 */
function anySong(ctx: ApiContext, id: string): Track | undefined {
  return ctx.catalog.song(id) ?? getTrackById(ctx.db, id) ?? undefined;
}

function setStar(ctx: ApiContext, starOn: boolean): Payload {
  const ids = [
    ...ctx.params.getAll('id'),
    ...ctx.params.getAll('albumId'),
    ...ctx.params.getAll('artistId'),
  ];
  if (ids.length === 0) {
    throw new SubsonicApiError(ErrorCode.MissingParameter, 'Required parameter is missing: id');
  }
  const now = Date.now();
  for (const id of ids) {
    const changed = starOn
      ? ctx.db
          .prepare('INSERT OR IGNORE INTO stars (username, track_id, starred_at) VALUES (?, ?, ?)')
          .run(ctx.user.username, id, now).changes
      : ctx.db
          .prepare('DELETE FROM stars WHERE username = ? AND track_id = ?')
          .run(ctx.user.username, id).changes;
    // Starring a starred track (or unstarring an unstarred one) is a no-op and fires nothing.
    const song = Number(changed) > 0 ? anySong(ctx, id) : undefined;
    if (song) {
      log.info(starOn ? 'starred' : 'unstarred', { artist: song.artist, title: song.title });
      emit(ctx, {
        event: starOn ? 'track.starred' : 'track.unstarred',
        track: trackInfo(ctx, song),
      });
      // A seeded playlist's songs stay out of the listener's ListenBrainz taste.
      if (
        starOn &&
        ctx.config.loveOnStar &&
        ctx.lb &&
        song.recordingMbid &&
        !fromSeededPlaylist(ctx, song)
      ) {
        const mbid = song.recordingMbid;
        ctx.lb
          .love(mbid)
          .catch((error: unknown) => log.warn('ListenBrainz love failed', { error }));
      }
    }
  }
  ctx.catalog.reload();
  return {};
}

function setRating(ctx: ApiContext): Payload {
  const id = ctx.params.require('id');
  const rating = ctx.params.int('rating', -1, -1, 5);
  if (rating < 0) {
    throw new SubsonicApiError(ErrorCode.MissingParameter, 'Required parameter is missing: rating');
  }
  const now = Date.now();
  if (rating === 0) {
    ctx.db
      .prepare('DELETE FROM ratings WHERE username = ? AND track_id = ?')
      .run(ctx.user.username, id);
  } else {
    ctx.db
      .prepare(
        'INSERT INTO ratings (username, track_id, rating, rated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(username, track_id) DO UPDATE SET rating = excluded.rating, rated_at = excluded.rated_at',
      )
      .run(ctx.user.username, id, rating, now);
  }
  const song = anySong(ctx, id);
  if (song) {
    if (rating === 1) {
      // One star means "never suggest this again". It leaves at the next refresh.
      ctx.db
        .prepare(
          "INSERT OR REPLACE INTO blocklist (match_key, track_id, reason, created_at) VALUES (?, ?, 'rating', ?)",
        )
        .run(song.matchKey, song.id, now);
      log.info('blocked by a one-star rating', { artist: song.artist, title: song.title });
    } else {
      ctx.db
        .prepare("DELETE FROM blocklist WHERE match_key = ? AND reason = 'rating'")
        .run(song.matchKey);
    }
    emit(ctx, { event: 'track.rated', track: trackInfo(ctx, song), rating });
  }
  return {};
}

/** Extra time a preview may take to play, for buffering and short pauses. */
const PLAY_GRACE_MS = 60_000;

/**
 * Whether a track is a seeded playlist's (such as Roots): served in one now, or served
 * in one before (see `registerSeededSongs`). Its plays and stars are kept, but stay out of
 * the listener's taste.
 */
function fromSeededPlaylist(ctx: ApiContext, song: Track): boolean {
  const playlist = ctx.catalog.playlistOf(song.id);
  if (
    playlist &&
    ctx.config.genrePlaylists.some(
      (spec) => spec.kind === 'genre' && spec.seeded && spec.id === playlist.id,
    )
  ) {
    return true;
  }
  return isSeededSong(ctx.db, song.matchKey);
}

/**
 * Records a play: a row in `plays`, the heard index's local-play key (the song is not offered
 * again and its artist counts as known), and the `track.played` hook. A seeded playlist's
 * song gets no local-play key, so playing it does not steer the taste-driven playlists; it is
 * not offered again all the same, as every song first offered in an earlier week.
 */
function recordPlay(ctx: ApiContext, song: Track, time: number): void {
  ctx.db
    .prepare('INSERT INTO plays (username, track_id, played_at) VALUES (?, ?, ?)')
    .run(ctx.user.username, song.id, time);
  if (!fromSeededPlaylist(ctx, song)) {
    addLocalPlay(ctx.db, song.artist, song.title);
  }
  emit(ctx, {
    event: 'track.played',
    track: trackInfo(ctx, song),
    timestamp: Math.floor(time / 1000),
  });
}

/**
 * `scrobble`. A played report (`submission=true`, the default) is a play. A now-playing
 * report (`submission=false`) starts timing the track for this user and client; the next
 * now-playing report from them ends it, and the earlier track is a play when it ran at least
 * SD_PLAYED_PERCENT of the preview. Nothing else is seen while a track plays: a pause counts as
 * listening, and a stop, a closed app or the last track of a session sends nothing, so a gap
 * longer than the preview plus `PLAY_GRACE_MS` is not counted, and a session's last track
 * counts only by the client's own played report. One start is counted once, however it is
 * seen. Stream requests (clients fetch the next track ahead) are never plays.
 */
function scrobble(ctx: ApiContext): Payload {
  const ids = ctx.params.getAll('id');
  if (ids.length === 0) {
    throw new SubsonicApiError(ErrorCode.MissingParameter, 'Required parameter is missing: id');
  }
  const times = ctx.params.getAll('time');
  const submission = ctx.params.bool('submission', true);
  const client = ctx.params.get('c') ?? '';
  const percent = ctx.config.playedPercent;
  const current = () =>
    ctx.db
      .prepare(
        'SELECT track_id, started_at, counted FROM now_playing WHERE username = ? AND client = ?',
      )
      .get(ctx.user.username, client) as
      { track_id: string; started_at: number; counted: number } | undefined;
  const markCounted = () =>
    ctx.db
      .prepare('UPDATE now_playing SET counted = 1 WHERE username = ? AND client = ?')
      .run(ctx.user.username, client);
  for (const [index, id] of ids.entries()) {
    const song = anySong(ctx, id);
    if (!song) {
      continue;
    }
    const now = ctx.now();
    if (submission) {
      const playing = current();
      if (playing?.track_id === id) {
        if (playing.counted) {
          continue;
        }
        markCounted();
      }
      recordPlay(ctx, song, Number(times[index]) || now);
      continue;
    }
    const previous = current();
    if (previous && !previous.counted) {
      const elapsed = now - previous.started_at;
      const before = anySong(ctx, previous.track_id);
      if (
        before &&
        elapsed <= PREVIEW_SECONDS * 1000 + PLAY_GRACE_MS &&
        elapsed >= (percent / 100) * PREVIEW_SECONDS * 1000
      ) {
        recordPlay(ctx, before, previous.started_at);
      }
    }
    ctx.db
      .prepare(
        `INSERT INTO now_playing (username, client, track_id, started_at, counted) VALUES (?, ?, ?, ?, 0)
         ON CONFLICT (username, client) DO UPDATE SET track_id = excluded.track_id,
           started_at = excluded.started_at, counted = 0`,
      )
      .run(ctx.user.username, client, id, now);
    if (percent === 0) {
      markCounted();
      recordPlay(ctx, song, now);
    }
    emit(ctx, { event: 'track.nowplaying', track: trackInfo(ctx, song) });
  }
  return {};
}

/**
 * The OpenSubsonic extensions served. `subsonicDiscover` tells a client this is a preview-only
 * discovery source; version 1 promises what docs/CLIENTS.md "Detecting subsonic-discover"
 * says, and nothing more.
 */
const EXTENSIONS = [
  { name: 'formPost', versions: [1] },
  { name: 'apiKeyAuthentication', versions: [1] },
  { name: 'subsonicDiscover', versions: [1] },
];

/** The `getOpenSubsonicExtensions` answer; app.ts serves it without a login. */
export function openSubsonicExtensions(): Payload {
  return { openSubsonicExtensions: EXTENSIONS };
}

export type Handler = (ctx: ApiContext) => Payload;

const readOnly: Handler = () => {
  throw new SubsonicApiError(ErrorCode.NotAuthorized, 'Discovery playlists are read-only');
};

export const handlers: Record<string, Handler> = {
  ping: () => ({}),
  getLicense: () => ({ license: { valid: true } }),
  getOpenSubsonicExtensions: () => openSubsonicExtensions(),
  tokenInfo: (ctx) => ({ tokenInfo: { username: ctx.user.username } }),
  getMusicFolders: () => ({ musicFolders: { musicFolder: [{ id: FOLDER_ID, name: 'Previews' }] } }),

  getIndexes: (ctx) => {
    const state = userState(ctx);
    return {
      indexes: {
        ignoredArticles: 'The An A',
        lastModified: ctx.catalog.cycle?.finishedAt ?? 0,
        index: indexOf(ctx, state),
      },
    };
  },
  getArtists: (ctx) => ({
    artists: { ignoredArticles: 'The An A', index: indexOf(ctx, userState(ctx)) },
  }),

  getMusicDirectory: (ctx) => {
    const id = ctx.params.require('id');
    const state = userState(ctx);
    const artist = ctx.catalog.artist(id);
    if (artist) {
      return {
        directory: {
          id: artist.id,
          name: artist.name,
          child: artist.albums.map((album) => ({
            ...albumJson(album, state),
            title: album.name,
            isDir: true,
          })),
        },
      };
    }
    const album = ctx.catalog.album(id);
    if (album) {
      return {
        directory: {
          id: album.id,
          parent: album.artistId,
          name: album.name,
          child: album.songs.map((song) => songJson(song, state)),
        },
      };
    }
    throw new SubsonicApiError(ErrorCode.NotFound, 'Directory not found');
  },

  getArtist: (ctx) => {
    const artist = ctx.catalog.artist(ctx.params.require('id'));
    if (!artist) {
      throw new SubsonicApiError(ErrorCode.NotFound, 'Artist not found');
    }
    const state = userState(ctx);
    return {
      artist: {
        ...artistJson(artist, state),
        album: artist.albums.map((album) => albumJson(album, state)),
      },
    };
  },
  getArtistInfo: () => ({ artistInfo: { similarArtist: [] } }),
  getArtistInfo2: () => ({ artistInfo2: { similarArtist: [] } }),

  getAlbum: (ctx) => {
    const album = ctx.catalog.album(ctx.params.require('id'));
    if (!album) {
      throw new SubsonicApiError(ErrorCode.NotFound, 'Album not found');
    }
    const state = userState(ctx);
    return {
      album: { ...albumJson(album, state), song: album.songs.map((song) => songJson(song, state)) },
    };
  },
  getAlbumInfo: () => ({ albumInfo: {} }),
  getAlbumInfo2: () => ({ albumInfo: {} }),

  getAlbumList: (ctx) => {
    const state = userState(ctx);
    const albums = page(
      albumList(ctx, state),
      ctx.params.int('offset', 0),
      ctx.params.int('size', 10, 0, 500),
    );
    return { albumList: { album: albums.map((album) => albumJson(album, state)) } };
  },
  getAlbumList2: (ctx) => {
    const state = userState(ctx);
    const albums = page(
      albumList(ctx, state),
      ctx.params.int('offset', 0),
      ctx.params.int('size', 10, 0, 500),
    );
    return { albumList2: { album: albums.map((album) => albumJson(album, state)) } };
  },

  getSong: (ctx) => ({ song: songJson(findSong(ctx, ctx.params.require('id')), userState(ctx)) }),

  getRandomSongs: (ctx) => {
    const state = userState(ctx);
    const genre = ctx.params.get('genre')?.toLowerCase();
    const from = ctx.params.optionalInt('fromYear');
    const to = ctx.params.optionalInt('toYear');
    const songs = shuffle(
      ctx.catalog.songs.filter(
        (song) =>
          (!genre || song.genre?.toLowerCase() === genre) &&
          (from === undefined || (song.year ?? 0) >= from) &&
          (to === undefined || (song.year ?? 0) <= to),
      ),
    ).slice(0, ctx.params.int('size', 10, 0, 500));
    return { randomSongs: { song: songs.map((song) => songJson(song, state)) } };
  },
  getSongsByGenre: (ctx) => {
    const state = userState(ctx);
    const genre = ctx.params.require('genre').toLowerCase();
    const songs = page(
      ctx.catalog.songs.filter((song) => song.genre?.toLowerCase() === genre),
      ctx.params.int('offset', 0),
      ctx.params.int('count', 10, 0, 500),
    );
    return { songsByGenre: { song: songs.map((song) => songJson(song, state)) } };
  },
  getGenres: (ctx) => {
    const genres = new Map<string, { songs: number; albums: Set<string> }>();
    for (const song of ctx.catalog.songs) {
      if (!song.genre) {
        continue;
      }
      const entry = genres.get(song.genre) ?? { songs: 0, albums: new Set<string>() };
      entry.songs += 1;
      entry.albums.add(song.albumId);
      genres.set(song.genre, entry);
    }
    return {
      genres: {
        genre: [...genres.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([value, entry]) => ({
            songCount: entry.songs,
            albumCount: entry.albums.size,
            value,
          })),
      },
    };
  },

  search2: (ctx) => ({ searchResult2: search(ctx) }),
  search3: (ctx) => ({ searchResult3: search(ctx) }),

  getPlaylists: (ctx) => ({
    playlists: { playlist: ctx.catalog.playlists.map((playlist) => playlistJson(ctx, playlist)) },
  }),
  getPlaylist: (ctx) => {
    const playlist = ctx.catalog.playlist(ctx.params.require('id'));
    if (!playlist) {
      throw new SubsonicApiError(ErrorCode.NotFound, 'Playlist not found');
    }
    const state = userState(ctx);
    const entries = playlist.trackIds
      .map((id) => ctx.catalog.song(id))
      .filter((song): song is Track => song !== undefined)
      .map((song) => songJson(song, state));
    return { playlist: { ...playlistJson(ctx, playlist), entry: entries } };
  },
  createPlaylist: readOnly,
  updatePlaylist: readOnly,
  deletePlaylist: readOnly,

  getStarred: (ctx) => ({ starred: starredPayload(ctx) }),
  getStarred2: (ctx) => ({ starred2: starredPayload(ctx) }),
  star: (ctx) => setStar(ctx, true),
  unstar: (ctx) => setStar(ctx, false),
  setRating,
  scrobble,

  getUser: (ctx) => {
    const username = ctx.params.get('username') ?? ctx.user.username;
    if (username.toLowerCase() !== ctx.user.username.toLowerCase()) {
      throw new SubsonicApiError(ErrorCode.NotAuthorized, 'Only your own user can be read');
    }
    return {
      user: {
        username: ctx.user.username,
        email: '',
        scrobblingEnabled: true,
        adminRole: false,
        settingsRole: false,
        downloadRole: false,
        uploadRole: false,
        playlistRole: true,
        coverArtRole: true,
        commentRole: false,
        podcastRole: false,
        streamRole: true,
        jukeboxRole: false,
        shareRole: false,
        videoConversionRole: false,
        folder: [FOLDER_ID],
      },
    };
  },
  getScanStatus: (ctx) => ({ scanStatus: { scanning: false, count: ctx.catalog.songCount } }),
  startScan: (ctx) => ({ scanStatus: { scanning: false, count: ctx.catalog.songCount } }),
  getBookmarks: () => ({ bookmarks: {} }),
  getPlayQueue: () => ({}),
  savePlayQueue: () => ({}),
  getInternetRadioStations: () => ({ internetRadioStations: {} }),
  getPodcasts: () => ({ podcasts: {} }),
  getNewestPodcasts: () => ({ newestPodcasts: {} }),
  getLyrics: () => ({ lyrics: {} }),
  getLyricsBySongId: () => ({ lyricsList: {} }),
  getNowPlaying: () => ({ nowPlaying: {} }),
  getTopSongs: (ctx) => {
    const artist = normalizeName(ctx.params.require('artist'));
    const state = userState(ctx);
    const songs = ctx.catalog.songs
      .filter((song) => normalizeName(song.artist) === artist)
      .slice(0, ctx.params.int('count', 50, 0, 500));
    return { topSongs: { song: songs.map((song) => songJson(song, state)) } };
  },
  getSimilarSongs: (ctx) => ({ similarSongs: { song: similarSongs(ctx) } }),
  getSimilarSongs2: (ctx) => ({ similarSongs2: { song: similarSongs(ctx) } }),
};

function starredPayload(ctx: ApiContext): Payload {
  const state = userState(ctx);
  return {
    artist: ctx.catalog.artists
      .filter((artist) => state.starred.has(artist.id))
      .map((artist) => artistJson(artist, state)),
    album: ctx.catalog.albums
      .filter((album) => state.starred.has(album.id))
      .map((album) => albumJson(album, state)),
    song: ctx.catalog.songs
      .filter((song) => state.starred.has(song.id))
      .map((song) => songJson(song, state)),
  };
}

/** Other tracks from the playlist the seed is in; discovery has no wider similarity graph. */
function similarSongs(ctx: ApiContext): Payload[] {
  const id = ctx.params.require('id');
  const count = ctx.params.int('count', 50, 0, 500);
  const state = userState(ctx);
  const seedSongs =
    ctx.catalog.song(id) !== undefined
      ? [id]
      : (
          ctx.catalog.album(id)?.songs ??
          ctx.catalog.artist(id)?.albums.flatMap((album) => album.songs) ??
          []
        ).map((song) => song.id);
  const playlist = seedSongs.map((songId) => ctx.catalog.playlistOf(songId)).find(Boolean);
  if (!playlist) {
    return [];
  }
  return playlist.trackIds
    .filter((trackId) => !seedSongs.includes(trackId))
    .map((trackId) => ctx.catalog.song(trackId))
    .filter((song): song is Track => song !== undefined)
    .slice(0, count)
    .map((song) => songJson(song, state));
}

/**
 * search2/search3. An empty query (or `""`) matches everything, which is how clients read a
 * whole library page by page. Songs come back in the catalog's stable order, so
 * `songOffset = count - 1` returns exactly the last song; Symfonium uses that probe to notice
 * a changed song count.
 */
function search(ctx: ApiContext): Payload {
  const state = userState(ctx);
  const matches = matchingSearch(ctx.params.get('query') ?? '');
  const artists = ctx.catalog.artists.filter((artist) => matches(artist.name));
  const albums = ctx.catalog.albums.filter((album) => matches(`${album.name} ${album.artist}`));
  const songs = ctx.catalog.songs.filter((song) =>
    matches(`${song.title} ${song.artist} ${song.album}`),
  );
  return {
    artist: page(
      artists,
      ctx.params.int('artistOffset', 0),
      ctx.params.int('artistCount', 20, 0, 10_000),
    ).map((artist) => artistJson(artist, state)),
    album: page(
      albums,
      ctx.params.int('albumOffset', 0),
      ctx.params.int('albumCount', 20, 0, 10_000),
    ).map((album) => albumJson(album, state)),
    song: page(
      songs,
      ctx.params.int('songOffset', 0),
      ctx.params.int('songCount', 20, 0, 10_000),
    ).map((song) => songJson(song, state)),
  };
}
