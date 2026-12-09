/**
 * The owned sweep: between weekly refreshes, tracks the user has since bought (they appear in
 * the library server) leave the current playlists. It reads the library the same way a
 * refresh does and matches with the same rules (recording MBID, ISRC, normalised artist and
 * title), then deletes the owned tracks from the current cycle's playlist entries.
 *
 * Clients keep a playlist's entries until its `changed` time moves, so each playlist that
 * lost a track gets a new changed time (`playlistChangedAt`), and the song count drops, which
 * is what Symfonium compares to decide on a resync.
 */
import type { Catalog } from './catalog/store.ts';
import { getMeta, setMeta, transaction, type Db } from './db.ts';
import { logger } from './log.ts';
import { isOwned, type LibraryIndex } from './sources/library.ts';

const log = logger('owned');

const changedKey = (playlistId: string) => `playlist_changed:${playlistId}`;

/** When a playlist last changed between refreshes, or 0. */
export function playlistChangedAt(db: Db, playlistId: string): number {
  return Number(getMeta(db, changedKey(playlistId)) ?? 0);
}

/** Removes owned tracks from the current cycle's playlists; returns the removed track ids. */
export function removeOwned(db: Db, catalog: Catalog, library: LibraryIndex): string[] {
  const cycle = catalog.cycle;
  if (!cycle) {
    return [];
  }
  const removed = new Set<string>();
  const now = Date.now();
  transaction(db, () => {
    for (const playlist of cycle.playlists) {
      let changed = false;
      for (const trackId of playlist.trackIds) {
        const track = catalog.song(trackId);
        if (
          !track ||
          !isOwned(library, {
            artist: track.artist,
            title: track.title,
            recordingMbid: track.recordingMbid,
            isrcs: [track.isrc],
          })
        ) {
          continue;
        }
        db.prepare(
          'DELETE FROM playlist_entries WHERE cycle_id = ? AND playlist_id = ? AND track_id = ?',
        ).run(cycle.id, playlist.id, trackId);
        removed.add(trackId);
        changed = true;
        log.info('bought since the refresh; removed from the playlist', {
          playlist: playlist.name,
          artist: track.artist,
          title: track.title,
        });
      }
      if (changed) {
        setMeta(db, changedKey(playlist.id), String(now));
      }
    }
  });
  if (removed.size > 0) {
    catalog.reload();
  }
  return [...removed];
}
