/**
 * The year a song first came out, across the recordings MusicBrainz files it under.
 *
 * A track found by ISRC is matched to the MusicBrainz recording that carries the code, and that
 * recording's first release is the year its genre and era are decided by. A remaster or a
 * compilation is often filed as a recording of its own, though, and then its first release is
 * the reissue's: Montrose's "Rock Candy" (1973) sits on a recording first out on a 2020
 * compilation, Martha and the Vandellas' "Dancing in the Street" (1964) on a stereo version
 * first out in 2020. So the artist's recordings with the same title are searched (one request
 * per song, `artistRecordings`), and the earliest first release among them is the song's.
 *
 * Not every recording with the title counts: a live, demo, remix, instrumental, acoustic or
 * session take is another performance, and its date is not the song's; nor is a recording more
 * than `LENGTH_SLACK` longer or shorter than the one matched, when both lengths are known (an
 * artist's two different songs can share a title). The answer only ever moves a year earlier:
 * a reissue is never older than the original.
 */
import type { MbArtistRecording, MbIsrcRecording } from '../sources/musicbrainz.ts';
import type { Candidate } from './candidates.ts';
import { matchKey, normalizeTitle } from './normalize.ts';

/** How far a recording's length may differ from the matched one's and still be the same take. */
export const LENGTH_SLACK = 0.15;

/** A title or disambiguation naming another performance of the song. */
const OTHER_TAKE =
  /\b(live|demo|remix|re-mix|instrumental|acoustic|rehearsal|outtake|alternate|session|karaoke)\b/i;

/**
 * The lookups `datedByArtist` makes; replenish passes cached, timed ones. `recordingsByIsrc`
 * leaves out an ISRC whose search failed, and `artistRecordings` throws when it fails.
 */
export interface FirstReleaseLookups {
  recordingsByIsrc(isrcs: string[]): Promise<Map<string, MbIsrcRecording[]>>;
  artistRecordings(artistMbid: string, title: string): Promise<MbArtistRecording[]>;
}

/**
 * The earliest first-release year among `recordings` that are the candidate's song: same
 * title, not another take, about the same length. Null when none has a date.
 */
export function earliestYear(
  candidate: Pick<Candidate, 'title' | 'lengthMs'>,
  recordings: MbArtistRecording[],
): number | null {
  const title = normalizeTitle(candidate.title);
  const length = candidate.lengthMs ?? null;
  const years = recordings
    .filter(
      (recording) =>
        normalizeTitle(recording.title) === title &&
        !OTHER_TAKE.test(`${recording.title} ${recording.disambiguation}`) &&
        (length === null ||
          recording.lengthMs === null ||
          Math.abs(recording.lengthMs - length) <= length * LENGTH_SLACK),
    )
    .map((recording) => Number(recording.firstReleaseDate.slice(0, 4)))
    .filter((year) => year > 0);
  return years.length > 0 ? Math.min(...years) : null;
}

/** A title without its bracketed notes ("(stereo version)"), as the search is asked for it. */
export function plainTitle(title: string): string {
  return title
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The recording an ISRC search returned for the candidate: its own, else one by its artist. */
function isrcEntry(candidate: Candidate, entries: MbIsrcRecording[]): MbIsrcRecording | null {
  const lead = (name: string) => matchKey(name, '').split('|')[0] ?? '';
  return (
    entries.find((entry) => entry.mbid === candidate.recordingMbid) ??
    entries.find((entry) => lead(entry.credit) === lead(candidate.artist)) ??
    null
  );
}

/**
 * Dates each candidate by its song's first release (see the module comment), in place: its
 * `firstReleaseYear` and `year` move earlier when an earlier recording is found, and a
 * candidate with no first-release year gains its ISRC recording's. The artist is found by the
 * candidate's first ISRC (40 a request); a candidate with none is left as it is. Returns the
 * candidates whose year moved, and those settled: every lookup they needed was answered (a
 * candidate with no ISRC, or no recording of its artist, needs none past the ISRC search).
 * A candidate whose lookup failed is in neither, so a later run can ask again.
 */
export async function datedByArtist(
  candidates: Candidate[],
  lookups: FirstReleaseLookups,
): Promise<{ moved: Candidate[]; settled: Candidate[] }> {
  const withIsrc = candidates.filter((candidate) => candidate.isrcs.length > 0);
  const found =
    withIsrc.length > 0
      ? await lookups.recordingsByIsrc([
          ...new Set(withIsrc.flatMap((candidate) => candidate.isrcs.slice(0, 1))),
        ])
      : new Map<string, MbIsrcRecording[]>();
  const moved: Candidate[] = [];
  const settled = candidates.filter((candidate) => candidate.isrcs.length === 0);
  for (const candidate of withIsrc) {
    const listed = found.get(candidate.isrcs[0] as string);
    if (!listed) {
      continue;
    }
    const entry = isrcEntry(candidate, listed);
    const artist = entry?.artistMbids?.[0];
    if (!entry || !artist) {
      settled.push(candidate);
      continue;
    }
    let recordings: MbArtistRecording[];
    try {
      recordings = await lookups.artistRecordings(artist, plainTitle(candidate.title));
    } catch {
      continue;
    }
    settled.push(candidate);
    const before = candidate.firstReleaseYear ?? null;
    const own = Number(entry.firstReleaseDate.slice(0, 4)) || null;
    const earliest = earliestYear(
      { title: candidate.title, lengthMs: candidate.lengthMs ?? entry.lengthMs ?? null },
      recordings,
    );
    const first = [before, own, earliest].filter((year): year is number => year !== null);
    if (first.length === 0) {
      continue;
    }
    const year = Math.min(...first);
    if (year !== before) {
      candidate.firstReleaseYear = year;
      candidate.year = candidate.year === null ? year : Math.min(candidate.year, year);
      moved.push(candidate);
    }
  }
  return { moved, settled };
}
