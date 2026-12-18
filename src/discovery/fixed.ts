/**
 * Fixed playlists: lists of exact tracks (see docs/PLAYLISTS.md, "Fixed playlists").
 *
 * Each listed track is looked up by its artist and title as a candidate that wants the
 * original recording. The matcher takes only a store track credited to the same artist, never
 * a karaoke, tribute, live or re-recorded version, and of those the one the store dates
 * earliest, so neither another artist's cover nor the artist's own later remake is served in
 * the original's place. A
 * hit is kept in `fixed_previews` for good and not looked up again, so the list serves the
 * same recording every week. A miss is reported and tried again at the next refresh (the
 * preview cache keeps a miss for SD_PREVIEW_MISS_DAYS, so that retry is usually free).
 */
import type { Track } from '../catalog/types.ts';
import type { Db } from '../db.ts';
import type { FixedTrack } from './build.ts';
import type { Candidate } from './candidates.ts';
import { matchKey } from './normalize.ts';

/** Why a listed track is not in the list this week. */
export type FixedSkip = 'no preview' | 'owned' | 'blocked' | 'same recording as an earlier track';

export interface FixedOutcome {
  /** The tracks served, in the list's order. */
  tracks: Track[];
  skipped: Array<{ artist: string; title: string; reason: FixedSkip }>;
  /** How many tracks were looked up in the store this time (not already kept). */
  lookedUp: number;
}

/** The key a listed track's preview is kept under: its artist and title, not its list. */
export function fixedKey(entry: Pick<FixedTrack, 'artist' | 'title'>): string {
  return `fixed:${matchKey(entry.artist, entry.title)}`;
}

/** The candidate a listed track is looked up as. */
export function fixedCandidate(entry: FixedTrack, playlistId: string): Candidate {
  return {
    artist: entry.artist,
    title: entry.title,
    album: null,
    recordingMbid: null,
    isrcs: [],
    urlRels: [],
    year: entry.year,
    firstReleaseYear: entry.year,
    original: true,
    source: `fixed:${playlistId}`,
  };
}

function readKept(db: Db, key: string): Track | null {
  const row = db.prepare('SELECT track FROM fixed_previews WHERE entry = ?').get(key) as
    { track: string } | undefined;
  return row ? (JSON.parse(row.track) as Track) : null;
}

function writeKept(db: Db, key: string, track: Track, now: number): void {
  db.prepare(
    'INSERT OR REPLACE INTO fixed_previews (entry, track, resolved_at) VALUES (?, ?, ?)',
  ).run(key, JSON.stringify(track), now);
}

/**
 * A fixed playlist's tracks for this refresh. `resolve` finds a preview for a track not kept
 * yet; `refuse` says why a resolved track must be left out (owned, blocked) or null. Heard and
 * earlier-offered tracks stay: a fixed list does not rotate.
 */
export async function resolveFixed(
  db: Db,
  spec: { id: string; tracks: FixedTrack[] },
  resolve: (candidate: Candidate) => Promise<Track | null>,
  refuse: (entry: FixedTrack, track: Track) => 'owned' | 'blocked' | null,
  now: number = Date.now(),
): Promise<FixedOutcome> {
  const outcome: FixedOutcome = { tracks: [], skipped: [], lookedUp: 0 };
  const ids = new Set<string>();
  for (const entry of spec.tracks) {
    const key = fixedKey(entry);
    let track = readKept(db, key);
    if (!track) {
      outcome.lookedUp += 1;
      track = await resolve(fixedCandidate(entry, spec.id));
      if (track) {
        writeKept(db, key, track, now);
      }
    }
    const skip = (reason: FixedSkip) =>
      outcome.skipped.push({ artist: entry.artist, title: entry.title, reason });
    if (!track) {
      skip('no preview');
      continue;
    }
    const served: Track = {
      ...track,
      year: entry.year ?? track.year,
      source: `fixed:${spec.id}`,
      createdAt: now,
    };
    const refused = refuse(entry, served);
    if (refused) {
      skip(refused);
      continue;
    }
    if (ids.has(served.id)) {
      skip('same recording as an earlier track');
      continue;
    }
    ids.add(served.id);
    outcome.tracks.push(served);
  }
  return outcome;
}
