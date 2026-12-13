/**
 * Last.fm tags as genre tags the genre rules can read (genre.ts).
 *
 * The rules count only curated MusicBrainz genres. Last.fm tags are free text ("seen live",
 * "female vocalists", "genius"), so a tag counts here only when its name, lower case, is one
 * of the MusicBrainz genre names in `genres/musicbrainz-genres.txt` (the genre list as of
 * 2026-12). A track's tags stand where MusicBrainz recording tags would and the artist's
 * tags where artist tags would; Last.fm's weights (0 to 100, relative to the strongest tag)
 * stand in for vote counts, which the rules compare with each other, never with a fixed bar.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { LastfmTag } from '../sources/lastfm.ts';
import type { Tag, TagScopes } from './genre.ts';

/** Marks a tag as a known genre name read from Last.fm (genre.ts reads any truthy value). */
export const LASTFM_GENRE = 'lastfm';

let genreNames: Set<string> | null = null;

/** The MusicBrainz genre names, lower case, read once. */
export function musicBrainzGenres(): Set<string> {
  if (genreNames) {
    return genreNames;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = [
    path.join(here, '..', '..', 'genres', 'musicbrainz-genres.txt'),
    path.join(here, '..', 'genres', 'musicbrainz-genres.txt'),
  ].find((candidate) => existsSync(candidate));
  if (!file) {
    throw new Error('genres/musicbrainz-genres.txt not found');
  }
  genreNames = new Set(
    readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.trim().toLowerCase())
      .filter(Boolean),
  );
  return genreNames;
}

function genreTags(tags: LastfmTag[], genres: Set<string>): Tag[] {
  const out = new Map<string, Tag>();
  for (const tag of tags) {
    const name = tag.name.trim().toLowerCase();
    if (genres.has(name) && tag.count > 0 && !out.has(name)) {
      out.set(name, { tag: name, count: tag.count, genre_mbid: LASTFM_GENRE });
    }
  }
  return [...out.values()];
}

/** A track's and its artist's Last.fm tags as recording and artist genre tags. */
export function lastfmTagScopes(
  trackTags: LastfmTag[],
  artistTags: LastfmTag[],
  genres: Set<string> = musicBrainzGenres(),
): TagScopes {
  const recording = genreTags(trackTags, genres);
  const artist = genreTags(artistTags, genres);
  return {
    ...(recording.length > 0 ? { recording } : {}),
    ...(artist.length > 0 ? { artist } : {}),
  };
}
