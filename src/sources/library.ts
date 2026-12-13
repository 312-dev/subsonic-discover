/**
 * The "owned" index: the user's own library, read from their Subsonic server.
 *
 * Built once per refresh from a paged, empty-query `search3`. Navidrome answers `query=""` with
 * every song; some servers need the two literal quote characters instead, so when the bare
 * empty query returns nothing the read is retried with `""`.
 *
 * "Do I own this" is answered in order of reliability: MusicBrainz recording id, then ISRC,
 * then normalized artist and title in every credit form.
 */
import { logger } from '../log.ts';
import { artistVariants, trackKeys } from '../discovery/normalize.ts';
import type { SubsonicClient, SubsonicSong } from './subsonic-client.ts';

const log = logger('library');

const PAGE_SIZE = 500;
/** An artist below this many owned tracks is a guest credit, not a neglected collection. */
const NEGLECTED_MIN_TRACKS = 4;
const NEGLECTED_MAX_PLAYS_PER_TRACK = 1;
const NEGLECTED_LIMIT = 300;

export interface NeglectedArtist {
  name: string;
  genre: string | null;
  plays: number;
  tracks: number;
}

/** A library artist by membership alone: no play counts (see `LibraryIndex.artists`). */
export interface LibraryArtist {
  name: string;
  genre: string | null;
  tracks: number;
  /** The earliest year among its songs, or null when none has one. */
  earliestYear: number | null;
}

/** What the index counts per lead artist while reading the library. */
type ArtistTally = LibraryArtist & { plays: number };

export interface LibraryIndex {
  recordingMbids: Set<string>;
  isrcs: Set<string>;
  trackKeys: Set<string>;
  artistNames: Set<string>;
  /** Artists owned in quantity and rarely played, most neglected first. */
  neglectedArtists: NeglectedArtist[];
  /** Every album or track artist, with the genre of its first song read and its song count. */
  artists: LibraryArtist[];
  songCount: number;
}

export function emptyLibrary(): LibraryIndex {
  return {
    recordingMbids: new Set(),
    isrcs: new Set(),
    trackKeys: new Set(),
    artistNames: new Set(),
    neglectedArtists: [],
    artists: [],
    songCount: 0,
  };
}

export interface OwnershipQuery {
  artist: string;
  title: string;
  recordingMbid?: string | null;
  isrcs?: Array<string | null | undefined>;
}

export function isOwned(index: LibraryIndex, item: OwnershipQuery): boolean {
  if (item.recordingMbid && index.recordingMbids.has(item.recordingMbid)) {
    return true;
  }
  for (const isrc of item.isrcs ?? []) {
    if (isrc && index.isrcs.has(isrc.toUpperCase())) {
      return true;
    }
  }
  return trackKeys(item.artist, item.title).some((key) => index.trackKeys.has(key));
}

/** Adds one library song to the index. Exported for tests. */
export function addSong(
  index: LibraryIndex,
  song: SubsonicSong,
  perArtist: Map<string, ArtistTally>,
): void {
  index.songCount += 1;
  if (song.musicBrainzId) {
    index.recordingMbids.add(song.musicBrainzId);
  }
  const isrcs = Array.isArray(song.isrc) ? song.isrc : song.isrc ? [song.isrc] : [];
  for (const isrc of isrcs) {
    index.isrcs.add(isrc.toUpperCase());
  }
  // Both the track artist and the album artist are indexed: they differ on compilations and
  // ListenBrainz may report either one.
  const credits = new Set<string>();
  for (const credit of [
    song.artist,
    song.albumArtist,
    song.displayAlbumArtist,
    ...(song.artists ?? []).map((artist) => artist.name),
  ]) {
    if (credit) {
      credits.add(credit);
    }
  }
  for (const credit of credits) {
    for (const key of trackKeys(credit, song.title)) {
      index.trackKeys.add(key);
    }
    for (const variant of artistVariants(credit)) {
      index.artistNames.add(variant);
    }
  }
  const lead = song.albumArtist || song.artist;
  if (lead) {
    const key = artistVariants(lead)[0] ?? lead;
    const entry = perArtist.get(key) ?? {
      name: lead,
      genre: song.genre ?? null,
      plays: 0,
      tracks: 0,
      earliestYear: null,
    };
    entry.tracks += 1;
    if (song.year && song.year > 1000) {
      entry.earliestYear = Math.min(entry.earliestYear ?? song.year, song.year);
    }
    entry.plays += song.playCount ?? 0;
    entry.genre ??= song.genre ?? null;
    perArtist.set(key, entry);
  }
}

export function neglectedFrom(perArtist: Map<string, ArtistTally>): NeglectedArtist[] {
  return [...perArtist.values()]
    .filter((artist) => artist.tracks >= NEGLECTED_MIN_TRACKS)
    .filter((artist) => artist.plays / artist.tracks <= NEGLECTED_MAX_PLAYS_PER_TRACK)
    .sort((a, b) => a.plays / a.tracks - b.plays / b.tracks || b.tracks - a.tracks)
    .slice(0, NEGLECTED_LIMIT);
}

export async function buildLibraryIndex(client: SubsonicClient): Promise<LibraryIndex> {
  const index = emptyLibrary();
  const perArtist = new Map<string, ArtistTally>();
  let query = '';
  let first = await client.songPage(0, PAGE_SIZE, query);
  if (first.length === 0) {
    query = '""';
    first = await client.songPage(0, PAGE_SIZE, query);
  }
  let page = first;
  let offset = 0;
  const seen = new Set<string>();
  while (page.length > 0) {
    let fresh = 0;
    for (const song of page) {
      if (seen.has(song.id)) {
        continue;
      }
      seen.add(song.id);
      fresh += 1;
      addSong(index, song, perArtist);
    }
    // A server that ignores the offset would return page one for ever.
    if (fresh === 0 || page.length < PAGE_SIZE) {
      break;
    }
    offset += page.length;
    if (offset % 5000 === 0) {
      log.info('reading library', { songs: offset });
    }
    page = await client.songPage(offset, PAGE_SIZE, query);
  }
  index.neglectedArtists = neglectedFrom(perArtist);
  index.artists = [...perArtist.values()].map(({ name, genre, tracks, earliestYear }) => ({
    name,
    genre,
    tracks,
    earliestYear,
  }));
  log.info('library indexed', {
    songs: index.songCount,
    withMbid: index.recordingMbids.size,
    withIsrc: index.isrcs.size,
    neglectedArtists: index.neglectedArtists.length,
  });
  return index;
}

/**
 * The songs of the named playlists on the library server (names compared without case), for
 * the playlists left out of taste (SD_TASTE_EXCLUDE_PLAYLISTS); `missing` lists the names the
 * server has no playlist for. A song's `musicBrainzId` is read as its recording MBID, as the
 * owned index reads it.
 */
export async function readPlaylistSongs(
  client: SubsonicClient,
  names: string[],
): Promise<{
  songs: Array<{ artist: string; title: string; recordingMbid: string | null }>;
  missing: string[];
}> {
  const all = await client.playlists();
  const songs: Array<{ artist: string; title: string; recordingMbid: string | null }> = [];
  const missing: string[] = [];
  for (const name of names) {
    const wanted = name.trim().toLowerCase();
    const found = all.filter((playlist) => playlist.name.trim().toLowerCase() === wanted);
    if (found.length === 0) {
      missing.push(name);
    }
    for (const playlist of found) {
      for (const song of await client.playlistSongs(playlist.id)) {
        if (song.artist && song.title) {
          songs.push({
            artist: song.artist,
            title: song.title,
            recordingMbid: song.musicBrainzId || null,
          });
        }
      }
    }
  }
  return { songs, missing };
}
