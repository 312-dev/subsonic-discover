/**
 * What a playlist cover says: the eyebrow and title split out of the playlist name, its genre,
 * track count and build date.
 */
import type { Playlist } from '../catalog/types.ts';
import { DISCOVER_WEEKLY, EARLIER_PICKS, EXPLORATION } from '../discovery/build.ts';
import type { CoverSubject } from './render.ts';

export function playlistSubject(playlist: Playlist, builtAt: number, color?: string): CoverSubject {
  const base = {
    key: playlist.id.replace(/^pl-/, ''),
    name: playlist.name,
    count: playlist.trackIds.length,
    date: new Date(builtAt),
    ...(color ? { color } : {}),
  };
  if (playlist.id === DISCOVER_WEEKLY.id) {
    return { ...base, eyebrow: 'Discover', title: 'Weekly', genre: null };
  }
  if (playlist.id === EXPLORATION.id) {
    return { ...base, eyebrow: 'ListenBrainz', title: 'Exploration', genre: null };
  }
  if (playlist.id === EARLIER_PICKS.id) {
    return { ...base, eyebrow: 'Discover', title: 'Earlier picks', genre: null };
  }
  const genre = /^Discover:\s*(.+)$/.exec(playlist.name)?.[1];
  if (genre) {
    return { ...base, eyebrow: 'Discover', title: genre, genre };
  }
  return { ...base, eyebrow: 'Discover', title: playlist.name, genre: null };
}
