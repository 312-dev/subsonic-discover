/**
 * The catalog the Subsonic API serves: the latest committed cycle's playlists plus every
 * starred track, held in memory.
 *
 * A refresh writes a whole new cycle in one transaction and the catalog switches to it in one
 * step, so a client never sees half a refresh. The catalog also notices cycles committed by
 * another process (the CLI) by checking the newest cycle id at most every few seconds.
 */
import { bankFirstReleaseYear } from '../bank/store.ts';
import type { Db } from '../db.ts';
import type { Cycle, Playlist, RefreshStats, Track } from './types.ts';

const RECHECK_MS = 5000;

export interface AlbumView {
  id: string;
  name: string;
  artist: string;
  artistId: string;
  year: number | null;
  genre: string | null;
  created: number;
  songs: Track[];
}

export interface ArtistView {
  id: string;
  name: string;
  albums: AlbumView[];
}

interface TrackRow {
  id: string;
  provider: string;
  provider_track_id: string;
  title: string;
  artist: string;
  album: string;
  album_id: string;
  artist_id: string;
  year: number | null;
  genre: string | null;
  track_number: number | null;
  disc_number: number | null;
  isrc: string | null;
  recording_mbid: string | null;
  apple_url: string | null;
  preview_url: string;
  artwork_url: string | null;
  storefront: string | null;
  match_key: string;
  source: string | null;
  created_at: number;
}

export function rowToTrack(row: TrackRow): Track {
  return {
    id: row.id,
    provider: row.provider === 'deezer' ? 'deezer' : 'itunes',
    providerTrackId: row.provider_track_id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    albumId: row.album_id,
    artistId: row.artist_id,
    year: row.year,
    genre: row.genre,
    trackNumber: row.track_number,
    discNumber: row.disc_number,
    isrc: row.isrc,
    recordingMbid: row.recording_mbid,
    appleUrl: row.apple_url,
    previewUrl: row.preview_url,
    artworkUrl: row.artwork_url,
    storefront: row.storefront,
    matchKey: row.match_key,
    source: row.source,
    createdAt: row.created_at,
  };
}

/**
 * Inserts or updates a track. `created_at` keeps its first value. The year is the song's
 * first-release year when the bank has dated it (`bankFirstReleaseYear`), whatever source
 * the track came through, so a row written or reused by any playlist takes it.
 */
export function upsertTrack(db: Db, track: Track): void {
  const year = bankFirstReleaseYear(db, track.matchKey) ?? track.year;
  db.prepare(
    `INSERT INTO tracks (id, provider, provider_track_id, title, artist, album, album_id, artist_id, year, genre,
       track_number, disc_number, isrc, recording_mbid, apple_url, preview_url, artwork_url, storefront, match_key,
       source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, artist = excluded.artist, album = excluded.album,
       album_id = excluded.album_id, artist_id = excluded.artist_id, year = excluded.year, genre = excluded.genre,
       track_number = excluded.track_number, disc_number = excluded.disc_number,
       isrc = COALESCE(excluded.isrc, tracks.isrc), recording_mbid = COALESCE(excluded.recording_mbid, tracks.recording_mbid),
       apple_url = excluded.apple_url, preview_url = excluded.preview_url, artwork_url = excluded.artwork_url,
       storefront = excluded.storefront, match_key = excluded.match_key`,
  ).run(
    track.id,
    track.provider,
    track.providerTrackId,
    track.title,
    track.artist,
    track.album,
    track.albumId,
    track.artistId,
    year,
    track.genre,
    track.trackNumber,
    track.discNumber,
    track.isrc,
    track.recordingMbid,
    track.appleUrl,
    track.previewUrl,
    track.artworkUrl,
    track.storefront,
    track.matchKey,
    track.source,
    track.createdAt,
  );
}

export function getTrackById(db: Db, id: string): Track | null {
  const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) as TrackRow | undefined;
  return row ? rowToTrack(row) : null;
}

/**
 * A stored track for a cover id that is no longer in the catalog: the track itself, or the
 * first track stored for an album or artist id. Clients that synced last week's catalog still
 * ask for those covers.
 */
export function getTrackForCover(db: Db, id: string): Track | null {
  const row = (db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) ??
    db.prepare('SELECT * FROM tracks WHERE album_id = ? ORDER BY id LIMIT 1').get(id) ??
    db.prepare('SELECT * FROM tracks WHERE artist_id = ? ORDER BY id LIMIT 1').get(id)) as
    TrackRow | undefined;
  return row ? rowToTrack(row) : null;
}

export function latestCycle(db: Db): Cycle | null {
  const row = db
    .prepare(
      "SELECT id, finished_at, stats FROM cycles WHERE status = 'committed' ORDER BY id DESC LIMIT 1",
    )
    .get() as { id: number; finished_at: number; stats: string | null } | undefined;
  if (!row) {
    return null;
  }
  const playlists = db
    .prepare(
      'SELECT id, name, comment, built_at FROM playlists WHERE cycle_id = ? ORDER BY position',
    )
    .all(row.id) as Array<{
    id: string;
    name: string;
    comment: string | null;
    built_at: number | null;
  }>;
  const entries = db
    .prepare(
      'SELECT playlist_id, track_id FROM playlist_entries WHERE cycle_id = ? ORDER BY playlist_id, position',
    )
    .all(row.id) as Array<{ playlist_id: string; track_id: string }>;
  const byPlaylist = new Map<string, string[]>();
  for (const entry of entries) {
    byPlaylist.set(entry.playlist_id, [
      ...(byPlaylist.get(entry.playlist_id) ?? []),
      entry.track_id,
    ]);
  }
  return {
    id: row.id,
    finishedAt: row.finished_at,
    stats: row.stats ? (JSON.parse(row.stats) as RefreshStats) : null,
    playlists: playlists.map((playlist) => ({
      id: playlist.id,
      name: playlist.name,
      comment: playlist.comment ?? '',
      trackIds: byPlaylist.get(playlist.id) ?? [],
      builtAt: playlist.built_at ?? row.finished_at,
    })),
  };
}

/**
 * Starred ids that are songs. `stars` also holds album and artist ids, which are not songs and
 * must not be counted; the served catalog and the refresh's song-count rule both use this.
 */
export function starredSongIds(db: Db): string[] {
  return (
    db
      .prepare(
        'SELECT DISTINCT s.track_id FROM stars s JOIN tracks t ON t.id = s.track_id ORDER BY s.track_id',
      )
      .all() as Array<{ track_id: string }>
  ).map((row) => row.track_id);
}

export class Catalog {
  private readonly db: Db;
  cycle: Cycle | null = null;
  playlists: Playlist[] = [];
  /** Every song in the catalog, in a stable order: playlist order first, then starred extras. */
  songs: Track[] = [];
  private byId = new Map<string, Track>();
  albums: AlbumView[] = [];
  private albumsById = new Map<string, AlbumView>();
  artists: ArtistView[] = [];
  private artistsById = new Map<string, ArtistView>();
  private checkedAt = 0;
  /** Bumped on every reload; lets callers cache derived data. */
  generation = 0;

  constructor(db: Db) {
    this.db = db;
  }

  /** Reloads from the database: the latest committed cycle plus all starred tracks. */
  reload(): void {
    const cycle = latestCycle(this.db);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const playlist of cycle?.playlists ?? []) {
      for (const id of playlist.trackIds) {
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }
    for (const id of starredSongIds(this.db)) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    const songs: Track[] = [];
    for (const id of ids) {
      const track = getTrackById(this.db, id);
      if (track) {
        songs.push(track);
      }
    }
    const albums = new Map<string, AlbumView>();
    for (const song of songs) {
      const album = albums.get(song.albumId) ?? {
        id: song.albumId,
        name: song.album,
        artist: song.artist,
        artistId: song.artistId,
        year: song.year,
        genre: song.genre,
        created: song.createdAt,
        songs: [],
      };
      album.songs.push(song);
      album.created = Math.min(album.created, song.createdAt);
      albums.set(song.albumId, album);
    }
    const artists = new Map<string, ArtistView>();
    for (const album of albums.values()) {
      const artist = artists.get(album.artistId) ?? {
        id: album.artistId,
        name: album.artist,
        albums: [],
      };
      artist.albums.push(album);
      artists.set(album.artistId, artist);
    }
    this.cycle = cycle;
    // A stored cycle may include a playlist with no entries; clients would list it empty.
    this.playlists = (cycle?.playlists ?? []).filter((playlist) => playlist.trackIds.length > 0);
    this.songs = songs;
    this.byId = new Map(songs.map((song) => [song.id, song]));
    this.albums = [...albums.values()];
    this.albumsById = albums;
    this.artists = [...artists.values()].sort((a, b) => a.name.localeCompare(b.name));
    this.artistsById = artists;
    this.checkedAt = Date.now();
    this.generation += 1;
  }

  /** Reloads when another process has committed a newer cycle. */
  refreshIfStale(): void {
    if (Date.now() - this.checkedAt < RECHECK_MS) {
      return;
    }
    this.checkedAt = Date.now();
    const row = this.db
      .prepare("SELECT MAX(id) AS id FROM cycles WHERE status = 'committed'")
      .get() as {
      id: number | null;
    };
    if ((row.id ?? null) !== (this.cycle?.id ?? null)) {
      this.reload();
    }
  }

  song(id: string): Track | undefined {
    return this.byId.get(id);
  }

  album(id: string): AlbumView | undefined {
    return this.albumsById.get(id);
  }

  artist(id: string): ArtistView | undefined {
    return this.artistsById.get(id);
  }

  playlist(id: string): Playlist | undefined {
    return this.playlists.find((playlist) => playlist.id === id);
  }

  /** The playlist a song is in, for hook payloads. */
  playlistOf(trackId: string): Playlist | undefined {
    return this.playlists.find((playlist) => playlist.trackIds.includes(trackId));
  }

  get songCount(): number {
    return this.songs.length;
  }
}
