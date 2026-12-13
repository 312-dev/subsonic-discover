/**
 * The Last.fm client against a local server answering with recorded responses: parsing, the
 * error codes, and that the API key never reaches an error or a log line.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import { redactUrl, setLogSink } from '../src/log.ts';
import { candidateBucket } from '../src/discovery/candidates.ts';
import { lastfmTagScopes } from '../src/discovery/lastfm-tags.ts';
import { LastfmClient, LastfmError, redactKey } from '../src/sources/lastfm.ts';

const KEY = 'k3y0000000000000000000000000test';
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

let server: Server;
let api = '';
/** What the next requests answer, by method; a list is used up front first. */
let answers: Record<string, Array<{ status: number; body: string; type?: string }>> = {};
const seen: URLSearchParams[] = [];
const lines: string[] = [];
setLogSink((line) => lines.push(line));

before(async () => {
  server = createServer((req, res) => {
    const params = new URL(req.url ?? '/', 'http://x').searchParams;
    seen.push(params);
    const queue = answers[params.get('method') ?? ''] ?? [];
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    res.writeHead(answer?.status ?? 404, {
      'content-type': answer?.type ?? 'application/json',
    });
    res.end(answer?.body ?? '{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/2.0`;
});

after(() => new Promise((resolve) => server.close(resolve)));

const client = () =>
  new LastfmClient({ api, key: KEY, intervalMs: 1, rateWaitMs: 5, retryBaseMs: 1 });

test('similar tracks are read with play counts and lengths, in JSON, with the key', async () => {
  answers = { 'track.getSimilar': [{ status: 200, body: fixture('lastfm-track-similar.json') }] };
  seen.length = 0;
  const lastfm = client();
  const tracks = await lastfm.similarTracks('Wilco', 'Jesus, Etc.', 6);
  assert.equal(tracks.length, 6);
  assert.deepEqual(tracks[2], {
    name: 'Random Rules',
    artist: 'Silver Jews',
    playcount: 2366270,
    listeners: null,
    durationMs: tracks[2]?.durationMs ?? null,
  });
  const params = seen[0] as URLSearchParams;
  assert.equal(params.get('format'), 'json');
  assert.equal(params.get('api_key'), KEY);
  assert.equal(params.has('user'), false);
  assert.equal(params.has('username'), false);
  assert.deepEqual(lastfm.requestsByCall, { 'track.getSimilar': 1 });
});

test('top tracks carry listeners and play counts given as strings', async () => {
  answers = {
    'artist.getTopTracks': [{ status: 200, body: fixture('lastfm-artist-toptracks.json') }],
  };
  const tracks = await client().artistTopTracks('Big Thief', 4);
  assert.equal(tracks[1]?.name, 'Vampire Empire');
  assert.equal(tracks[1]?.playcount, 12388112);
  assert.equal(tracks[1]?.listeners, 763254);
});

test('tags, similar artists and tag top artists parse', async () => {
  answers = {
    'track.getTopTags': [{ status: 200, body: fixture('lastfm-track-toptags.json') }],
    'artist.getTopTags': [{ status: 200, body: fixture('lastfm-artist-toptags.json') }],
    'artist.getSimilar': [{ status: 200, body: fixture('lastfm-artist-similar.json') }],
    'tag.getTopArtists': [{ status: 200, body: fixture('lastfm-tag-topartists.json') }],
  };
  const lastfm = client();
  assert.deepEqual((await lastfm.trackTopTags('Big Thief', 'Not'))[1], {
    name: 'folk rock',
    count: 64,
  });
  assert.equal((await lastfm.artistTopTags('Big Thief'))[2]?.name, 'folk');
  assert.equal((await lastfm.similarArtists('Wilco', 5)).length, 5);
  assert.equal((await lastfm.tagTopArtists('folk', 1, 3)).length, 3);
});

test('a track Last.fm does not know (error 6) is an empty answer', async () => {
  answers = { 'track.getSimilar': [{ status: 400, body: fixture('lastfm-error.json') }] };
  assert.deepEqual(await client().similarTracks('Nobody', 'Nothing'), []);
});

test('a rate-limit answer (error 29) is waited out and retried', async () => {
  answers = {
    'artist.getTopTags': [
      { status: 429, body: '{"error":29,"message":"Rate limit exceeded"}' },
      { status: 200, body: fixture('lastfm-artist-toptags.json') },
    ],
  };
  seen.length = 0;
  assert.equal((await client().artistTopTags('Big Thief')).length, 8);
  assert.equal(seen.length, 2);
});

test('the API key never reaches an error or a log line', async () => {
  lines.length = 0;
  const failures: Error[] = [];
  const cases = [
    { status: 403, body: `{"error":10,"message":"Invalid API key ${KEY}"}` },
    { status: 200, body: '<html>bot check</html>', type: 'text/html' },
    { status: 429, body: '{"error":29,"message":"Rate limit exceeded"}' },
    { status: 500, body: 'not json at all' },
  ];
  for (const answer of cases) {
    answers = { 'track.getSimilar': [answer] };
    try {
      await client().similarTracks('Wilco', 'Kamera');
    } catch (error) {
      failures.push(error as Error);
    }
  }
  // A dead server fails at the network level.
  try {
    await new LastfmClient({
      api: 'http://127.0.0.1:1/2.0',
      key: KEY,
      intervalMs: 1,
      retryBaseMs: 1,
    }).similarTracks('Wilco', 'Kamera');
  } catch (error) {
    failures.push(error as Error);
  }
  assert.equal(failures.length, 5);
  assert.ok(failures.every((error) => error instanceof LastfmError));
  const text = [
    ...failures.map((error) => `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`),
    ...lines,
  ].join('\n');
  assert.ok(lines.length > 0, 'the rate limit was logged');
  assert.ok(!text.includes(KEY), 'the key leaked');
});

test('redaction removes an api_key value from URLs and text', () => {
  assert.equal(
    redactKey(`GET /2.0/?method=x&api_key=${KEY}&format=json`),
    'GET /2.0/?method=x&api_key=***&format=json',
  );
  assert.equal(redactKey(`key is ${KEY}`, KEY), 'key is ***');
  assert.equal(redactUrl(`/2.0/?api_key=${KEY}&method=x`), '/2.0/?api_key=***&method=x');
});

test('only tags that name a MusicBrainz genre become genre tags', () => {
  const trackTags = JSON.parse(fixture('lastfm-track-toptags.json')).toptags.tag;
  const artistTags = JSON.parse(fixture('lastfm-artist-toptags.json')).toptags.tag;
  const scopes = lastfmTagScopes(trackTags, artistTags);
  // "genius", "indie" and "female vocalists" are free text, and MusicBrainz names
  // "Alt-country" "alternative country", so it does not count either.
  assert.deepEqual(
    scopes.recording?.map((tag) => tag.tag),
    ['indie rock', 'folk rock', 'rock', 'americana', 'noise rock'],
  );
  assert.ok(!scopes.artist?.some((tag) => tag.tag === 'female vocalists'));
  assert.equal(candidateBucket({ tags: scopes, year: 2022 }), 'Indie');
});
