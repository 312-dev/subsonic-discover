import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';

import type { Candidate } from '../src/discovery/candidates.ts';
import { datedByArtist, earliestYear } from '../src/discovery/first-release.ts';
import { setLogSink } from '../src/log.ts';
import { MusicBrainzClient } from '../src/sources/musicbrainz.ts';

setLogSink(() => undefined);

interface Fixture {
  isrc: Record<string, { recordings: Array<{ isrcs: string[] }> }>;
  artist: Record<string, unknown>;
}

const fixture = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'fixtures/mb-first-release.json'), 'utf8'),
) as Fixture;

let server: Server;
let api = '';
const queries: string[] = [];
/** Searches of this kind ("isrc:" or "arid:") are refused, as a failed request. */
let refuse = '';

before(async () => {
  // Answers the two searches from the recorded MusicBrainz responses.
  server = createServer((request, response) => {
    const query = new URL(request.url ?? '', 'http://x').searchParams.get('query') ?? '';
    queries.push(query);
    if (refuse && query.startsWith(refuse)) {
      response.writeHead(400).end('refused');
      return;
    }
    let body: unknown = { recordings: [] };
    const isrcs = /^isrc:\((.*)\)$/.exec(query)?.[1]?.split(' OR ');
    const artist = /^arid:(\S+) AND recording:"(.*)"$/.exec(query);
    if (isrcs) {
      body = {
        recordings: Object.values(fixture.isrc).flatMap((entry) =>
          entry.recordings.filter((recording) =>
            recording.isrcs.some((isrc) => isrcs.includes(isrc)),
          ),
        ),
      };
    } else if (artist) {
      body = fixture.artist[`${artist[1]}|${artist[2]}`] ?? body;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

/** The three songs as a bank holds them (the ISRC search matched a reissue's recording). */
function banked(): Candidate[] {
  return [
    {
      artist: 'Montrose',
      title: 'Rock Candy',
      album: 'Montrose',
      recordingMbid: 'cf7456ab-27fc-40d9-98ff-aa092f1a0cb5',
      isrcs: ['USWB10902599', 'USWB10203131'],
      urlRels: [],
      year: 2020,
      firstReleaseYear: 2020,
      lengthMs: 303800,
      source: 'bank-ai-propose',
    },
    {
      artist: 'Martha Reeves & the Vandellas',
      title: 'Dancing in the Street (stereo version / stereo)',
      album: null,
      recordingMbid: 'c0f53950-bd38-4198-8acd-d8c3968b06ec',
      isrcs: ['USMO16400446'],
      urlRels: [],
      year: 2020,
      firstReleaseYear: 2020,
      lengthMs: 157000,
      source: 'bank-era-playlists',
    },
    {
      artist: 'XXXTENTACION',
      title: 'Depression & Obsession',
      album: null,
      recordingMbid: '77d67b63-1d3e-4b3a-a62b-4ac712c6aa6a',
      isrcs: ['USUYG1156893'],
      urlRels: [],
      year: 2017,
      firstReleaseYear: 2017,
      lengthMs: 144733,
      source: 'peer-3',
    },
  ];
}

test("a song on a reissue's recording is dated by the artist's earliest recording of it", async () => {
  queries.length = 0;
  const mb = new MusicBrainzClient({ api, intervalMs: 1 });
  const candidates = banked();
  const { moved, settled } = await datedByArtist(candidates, mb);
  const [rock, dancing, depression] = candidates;
  // The 1973 album recording, not the 2020 compilation's; its 1973 KSAN live take, first out
  // in 2017, and the demo are other takes and do not count.
  assert.equal(rock?.firstReleaseYear, 1973);
  assert.equal(rock?.year, 1973);
  // The 1965 album recording on MusicBrainz, not the 2020 stereo version's.
  assert.equal(dancing?.firstReleaseYear, 1965);
  // A song already on its first recording keeps its year (its ISRC's 2011 code is not a date).
  assert.equal(depression?.firstReleaseYear, 2017);
  assert.deepEqual(
    moved.map((candidate) => candidate.artist),
    ['Montrose', 'Martha Reeves & the Vandellas'],
  );
  assert.equal(settled.length, 3);
  // One ISRC search for all three, then one search per song.
  assert.equal(queries.filter((query) => query.startsWith('isrc:')).length, 1);
  assert.ok(
    queries.includes(
      'arid:9d1bc10a-24fe-4b41-8338-ea92d8101a09 AND recording:"Dancing in the Street"',
    ),
  );
  assert.equal(queries.length, 4);
});

test('only the same take of the same song counts toward the first release', () => {
  const recording = (
    title: string,
    date: string,
    lengthMs: number | null,
    disambiguation = '',
  ) => ({
    mbid: title,
    title,
    disambiguation,
    firstReleaseDate: date,
    lengthMs,
  });
  const song = { title: 'Rock Candy', lengthMs: 300_000 };
  assert.equal(earliestYear(song, [recording('Rock Candy', '2020-03-20', 303_800)]), 2020);
  // Live, demo and session takes, a different song sharing the title (length far off) and an
  // undated recording are not the song's first release.
  assert.equal(
    earliestYear(song, [
      recording('Rock Candy', '2020', 303_800),
      recording('Rock Candy', '1971', 300_000, 'live, Tampa'),
      recording('Rock Candy (demo)', '1972', 300_000),
      recording('Rock Candy (live KSAN Radio session, 1973)', '1969', 300_000),
      recording('Rock Candy', '1960', 120_000),
      recording('Rock Candy', '', 300_000),
    ]),
    2020,
  );
  // A length MusicBrainz does not know does not rule a recording out.
  assert.equal(earliestYear(song, [recording('Rock Candy', '1973', null)]), 1973);
});

test('a song whose lookup failed is not settled, so it can be asked again', async () => {
  const mb = new MusicBrainzClient({ api, intervalMs: 1 });
  try {
    for (const kind of ['isrc:', 'arid:']) {
      refuse = kind;
      const candidates = banked();
      const { moved, settled } = await datedByArtist(candidates, mb);
      assert.deepEqual([moved.length, settled.length], [0, 0], kind);
      assert.equal(candidates[0]?.firstReleaseYear, 2020);
    }
  } finally {
    refuse = '';
  }
});
