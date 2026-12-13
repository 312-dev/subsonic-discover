/**
 * The AI review of the genre playlists, with a fake client: no network, no key. The build's
 * side (keep, move, drop, the draft depth, the artist cap) is tested through `buildPlaylists` with
 * a review function; the reviewer's side (cache, request, paused turns, failures) through
 * `AiReviewer`; and both together through a refresh against the fake world.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { AiReviewer, MAX_RESUMES, type ReviewClient } from '../src/ai-review.ts';
import { createApp } from '../src/app.ts';
import type { Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import {
  buildPlaylists,
  type BuildInput,
  type GenrePlaylistSpec,
  type ReviewDraft,
  type ReviewVerdict,
} from '../src/discovery/build.ts';
import type { Candidate } from '../src/discovery/candidates.ts';
import { matchKey } from '../src/discovery/normalize.ts';
import { defaultVocabulary } from '../src/discovery/vocabulary.ts';
import { setLogSink } from '../src/log.ts';
import { startFakeWorld, worldEnv } from './helpers/fake-world.ts';

setLogSink(() => undefined);

const candidate = (artist: string, title: string, genre: string): Candidate => ({
  artist,
  title,
  album: null,
  recordingMbid: `mbid-${artist}-${title}`,
  isrcs: [],
  urlRels: [],
  tags: { recording: [{ tag: genre, count: 3, genre_mbid: 'g' }] },
  year: 2020,
  source: 'test',
});

const idOf = (artist: string, title: string) => `tr-${artist}-${title}`;

const trackFor = (c: Candidate): Track => ({
  id: idOf(c.artist, c.title),
  provider: 'itunes',
  providerTrackId: '1',
  title: c.title,
  artist: c.artist,
  album: 'Album',
  albumId: `al-${c.artist}`,
  artistId: `ar-${c.artist}`,
  year: 2020,
  genre: null,
  trackNumber: 1,
  discNumber: 1,
  isrc: null,
  recordingMbid: c.recordingMbid,
  appleUrl: null,
  previewUrl: 'http://example.invalid/p.m4a',
  artworkUrl: null,
  storefront: 'us',
  matchKey: matchKey(c.artist, c.title),
  source: c.source,
  createdAt: 0,
});

const playlist = (genre: string, size = 3): GenrePlaylistSpec => ({
  kind: 'genre',
  id: `pl-discover-${genre.toLowerCase()}`,
  name: `Discover: ${genre}`,
  genres: [genre],
  years: null,
  size,
  minTracks: 1,
  shared: false,
  color: null,
  seeds: 5,
  tagRadio: true,
});

type Verdicts = Record<string, Pick<ReviewVerdict, 'action' | 'bucket'>>;

/** A review that answers from a table by track id; every other track has no verdict. */
function reviewFrom(verdicts: Verdicts, seen: ReviewDraft[][] = []) {
  return async (drafts: ReviewDraft[]) => {
    seen.push(drafts);
    const out = new Map<string, ReviewVerdict>();
    for (const draft of drafts) {
      const verdict = verdicts[draft.trackId];
      if (verdict) {
        out.set(draft.trackId, {
          fit: null,
          ...verdict,
          reason: 'test',
          confidence: 'high',
          cached: false,
        });
      }
    }
    return out;
  };
}

async function build(
  candidates: Candidate[],
  genrePlaylists: GenrePlaylistSpec[],
  more: Partial<BuildInput> = {},
) {
  let resolved = 0;
  const result = await buildPlaylists({
    candidates,
    exploration: [],
    rankedGenres: [],
    previousGenres: [],
    previousTracks: [],
    pinnedIds: new Set(),
    previousSongCount: 0,
    resolve: async (c) => {
      resolved += 1;
      return trackFor(c);
    },
    accept: () => true,
    expandGenre: async () => [],
    options: {
      playlistSize: 0,
      maxPerArtist: 2,
      genrePlaylists,
      explorationPlaylist: false,
      earlierPicks: 0,
    },
    ...more,
  });
  const lists = new Map(result.playlists.map((entry) => [entry.id, entry.trackIds]));
  return { result, lists, resolved };
}

const rock = ['R1', 'R2', 'R3', 'R4', 'R5'].map((artist) => candidate(artist, 'song', 'rock'));
const pop = ['P1', 'P2'].map((artist) => candidate(artist, 'song', 'pop'));

test('with the review off, no margin is drafted and the rules decide alone', async () => {
  const { lists, resolved, result } = await build(rock, [playlist('Rock')]);
  assert.deepEqual(
    lists.get('pl-discover-rock'),
    ['R1', 'R2', 'R3'].map((a) => idOf(a, 'song')),
  );
  assert.equal(resolved, 3);
  assert.equal(result.review, null);
});

test('a dropped track is replaced from the reviewed margin', async () => {
  const seen: ReviewDraft[][] = [];
  const { lists, result } = await build(rock, [playlist('Rock')], {
    review: reviewFrom({ [idOf('R1', 'song')]: { action: 'drop', bucket: null } }, seen),
  });
  // Size 3 drafts up to 9 (three times its size): all five rock tracks, in one review.
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.length, 5);
  assert.deepEqual(
    lists.get('pl-discover-rock'),
    ['R2', 'R3', 'R4'].map((a) => idOf(a, 'song')),
  );
  assert.equal(result.review?.dropped, 1);
  assert.equal(result.review?.verdicts[0]?.to, null);
});

test('a moved track joins the playlist of its genre when it has room', async () => {
  const { lists, result } = await build([...rock, ...pop], [playlist('Rock'), playlist('Pop')], {
    review: reviewFrom({ [idOf('R2', 'song')]: { action: 'move', bucket: 'Pop' } }),
  });
  assert.deepEqual(
    lists.get('pl-discover-rock'),
    ['R1', 'R3', 'R4'].map((a) => idOf(a, 'song')),
  );
  assert.deepEqual(lists.get('pl-discover-pop'), [
    idOf('P1', 'song'),
    idOf('P2', 'song'),
    idOf('R2', 'song'),
  ]);
  assert.equal(result.review?.moved, 1);
  assert.equal(result.tracks.get(idOf('R2', 'song'))?.bucket, 'Pop');
});

test('a move to a genre with no playlist leaves the track out', async () => {
  const { lists, result } = await build(rock, [playlist('Rock')], {
    review: reviewFrom({ [idOf('R1', 'song')]: { action: 'move', bucket: 'Metal' } }),
  });
  assert.deepEqual(
    lists.get('pl-discover-rock'),
    ['R2', 'R3', 'R4'].map((a) => idOf(a, 'song')),
  );
  assert.equal(result.review?.unplaced, 1);
  assert.ok(![...lists.values()].flat().includes(idOf('R1', 'song')));
});

test('a move respects the artist cap and the size of the playlist it goes to', async () => {
  const twice = [candidate('P1', 'a', 'pop'), candidate('P1', 'b', 'pop')];
  const byP1 = candidate('P1', 'rock song', 'rock');
  const { lists, result } = await build(
    [byP1, ...rock, ...twice],
    [playlist('Rock'), playlist('Pop')],
    {
      review: reviewFrom({ [idOf('P1', 'rock song')]: { action: 'move', bucket: 'Pop' } }),
    },
  );
  // Pop has room, but already two tracks by P1, the cap.
  assert.deepEqual(lists.get('pl-discover-pop'), [idOf('P1', 'a'), idOf('P1', 'b')]);
  assert.equal(result.review?.unplaced, 1);
  // A full playlist stays at its size: the move takes the place of its last drafted track.
  const full = await build(
    [...rock, ...pop, candidate('P3', 'song', 'pop')],
    [playlist('Rock'), playlist('Pop')],
    { review: reviewFrom({ [idOf('R1', 'song')]: { action: 'move', bucket: 'Pop' } }) },
  );
  const popList = full.lists.get('pl-discover-pop') ?? [];
  const unreviewed = await build(
    [...rock, ...pop, candidate('P3', 'song', 'pop')],
    [playlist('Rock'), playlist('Pop')],
    {},
  );
  const before = unreviewed.lists.get('pl-discover-pop') ?? [];
  assert.equal(popList.length, 3);
  assert.deepEqual(popList, [...before.slice(0, 2), idOf('R1', 'song')]);
  assert.equal(full.result.review?.moved, 1);
});

// The reviewer, with a fake client.

const vocabulary = defaultVocabulary();
const settings = {
  model: 'claude-opus-5-5',
  webSearch: true,
  maxSearches: 20,
  effort: 'medium' as const,
};
const listener = [
  { name: 'Discover: Alternative', genres: ['Rock'] },
  { name: 'Discover: Pop', genres: ['Pop'] },
];

function draftOf(artist: string, genre: 'Rock' | 'Pop'): ReviewDraft {
  const c = candidate(artist, 'song', genre.toLowerCase());
  const name = genre === 'Rock' ? 'Discover: Alternative' : 'Discover: Pop';
  return {
    trackId: idOf(artist, 'song'),
    playlist: { id: `pl-${genre}`, name, genres: [genre] },
    bucket: genre,
    track: trackFor(c),
    candidate: c,
    years: { confirmed: 2020, bound: 2020, source: 'test' },
  };
}

const message = (
  stop: Anthropic.StopReason,
  content: unknown[],
  container: string | null = null,
): Anthropic.Message =>
  ({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: settings.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    container: container ? { id: container, expires_at: '' } : null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }) as unknown as Anthropic.Message;

const submit = (verdicts: unknown[]) => ({
  type: 'tool_use',
  id: 'toolu_1',
  name: 'submit_verdicts',
  input: { verdicts },
});

/** A fake client answering from a list of responses (or errors), recording each request. */
function fakeClient(answers: Array<Anthropic.Message | Error>) {
  const requests: Anthropic.MessageStreamParams[] = [];
  const client: ReviewClient = {
    messages: {
      stream(params) {
        requests.push(structuredClone(params));
        const answer = answers.shift();
        return {
          finalMessage: async () => {
            if (!answer || answer instanceof Error) {
              throw answer ?? new Error('no answer left');
            }
            return answer;
          },
        };
      },
    },
  };
  return { client, requests };
}

/** The request's track ids by artist, read from its track lines. */
function idsByArtist(request: Anthropic.MessageStreamParams): Map<string, string> {
  const first = request.messages[0];
  const text = typeof first?.content === 'string' ? first.content : '';
  return new Map(
    text
      .split('\n')
      .slice(1)
      .map((line) => JSON.parse(line) as { id: string; artist: string })
      .map((item) => [item.artist, item.id]),
  );
}

test('the request: the rules first and cached, the tracks last, strict verdicts, no prefill', async () => {
  const { client, requests } = fakeClient([
    message('tool_use', [
      submit([
        { id: 't1', action: 'move', bucket: 'Pop', reason: 'a pop song', confidence: 'high' },
      ]),
    ]),
  ]);
  const reviewer = new AiReviewer(openDb(':memory:'), client, settings, vocabulary);
  const verdicts = await reviewer.review([draftOf('R1', 'Rock')], listener);
  assert.deepEqual(verdicts.get(idOf('R1', 'song')), {
    bucket: 'Pop',
    action: 'move',
    reason: 'a pop song',
    confidence: 'high',
    // The answer gave no fit.
    fit: null,
    cached: false,
  });
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.model, 'claude-opus-5-5');
  assert.deepEqual(request.output_config, { effort: 'medium' });
  assert.deepEqual(request.tool_choice, { type: 'auto' });
  assert.equal('thinking' in request, false);
  assert.equal('temperature' in request, false);
  const system = request.system as Anthropic.TextBlockParam[];
  assert.deepEqual(system[0]?.cache_control, { type: 'ephemeral' });
  assert.match(system[0]?.text ?? '', /Discover: Alternative": Rock/);
  assert.match(system[0]?.text ?? '', /first released before 1990/);
  const tools = request.tools as unknown as Array<Record<string, unknown>>;
  assert.deepEqual(tools[0], { type: 'web_search_20260318', name: 'web_search', max_uses: 20 });
  assert.equal(tools[1]?.name, 'submit_verdicts');
  assert.equal(tools[1]?.strict, true);
  assert.equal(request.messages.length, 1);
  assert.equal(request.messages[0]?.role, 'user');
  // Only track metadata: these keys and nothing else.
  const line = JSON.parse(String(request.messages[0]?.content).split('\n')[1] ?? '{}');
  assert.deepEqual(Object.keys(line).sort(), [
    'album',
    'artist',
    'id',
    'playlist',
    'rules',
    'seconds',
    'tags',
    'title',
    'year',
    'year_is',
  ]);
});

test('a reviewed recording is not sent again; a change of rules asks again', async () => {
  const db = openDb(':memory:');
  const answer = () =>
    message('tool_use', [
      submit([{ id: 't1', action: 'drop', bucket: '', reason: 'not rock', confidence: 'medium' }]),
    ]);
  const first = fakeClient([answer()]);
  await new AiReviewer(db, first.client, settings, vocabulary).review(
    [draftOf('R1', 'Rock')],
    listener,
  );
  const again = fakeClient([]);
  const verdicts = await new AiReviewer(db, again.client, settings, vocabulary).review(
    [draftOf('R1', 'Rock')],
    listener,
  );
  assert.equal(again.requests.length, 0);
  assert.equal(verdicts.get(idOf('R1', 'song'))?.cached, true);
  assert.equal(verdicts.get(idOf('R1', 'song'))?.action, 'drop');
  // A playlist renamed changes what the request describes, so the verdict is asked again.
  const renamed = fakeClient([answer()]);
  await new AiReviewer(db, renamed.client, settings, vocabulary).review(
    [draftOf('R1', 'Rock')],
    [{ name: 'Discover: Rock', genres: ['Rock'] }, listener[1] ?? listener[0]!],
  );
  assert.equal(renamed.requests.length, 1);
  // So does another model.
  const other = fakeClient([answer()]);
  await new AiReviewer(
    db,
    other.client,
    { ...settings, model: 'claude-sonnet-5-5' },
    vocabulary,
  ).review([draftOf('R1', 'Rock')], listener);
  assert.equal(other.requests.length, 1);
});

test('a paused turn is sent back unchanged with its container, up to the cap', async () => {
  const paused = [
    { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'R1' } },
  ];
  const { client, requests } = fakeClient([
    message('pause_turn', paused, 'container_1'),
    message('tool_use', [
      submit([{ id: 't1', action: 'keep', bucket: '', reason: 'rock', confidence: 'high' }]),
    ]),
  ]);
  const verdicts = await new AiReviewer(openDb(':memory:'), client, settings, vocabulary).review(
    [draftOf('R1', 'Rock')],
    listener,
  );
  assert.equal(verdicts.get(idOf('R1', 'song'))?.action, 'keep');
  assert.equal(requests.length, 2);
  const resumed = requests[1];
  assert.equal(resumed?.messages.length, 2);
  assert.deepEqual(resumed?.messages[1], { role: 'assistant', content: paused });
  assert.equal(resumed?.container, 'container_1');

  // Still paused after the cap: nothing applied, no error.
  const stuck = fakeClient(
    Array.from({ length: MAX_RESUMES + 1 }, () => message('pause_turn', paused)),
  );
  const reviewer = new AiReviewer(openDb(':memory:'), stuck.client, settings, vocabulary);
  assert.equal((await reviewer.review([draftOf('R1', 'Rock')], listener)).size, 0);
  assert.equal(stuck.requests.length, MAX_RESUMES + 1);
  assert.match(reviewer.stats.problem ?? '', /still paused/);
});

test('a refusal, a cut-off answer, an API error or no credential leave the rules result', async () => {
  const apiError = Object.assign(new Error('overloaded'), { name: 'OverloadedError', status: 529 });
  const noKey = Object.assign(new Error('no key'), { name: 'CredentialsError' });
  for (const [answer, problem] of [
    [message('refusal', []), /declined/],
    [message('max_tokens', []), /cut off/],
    [message('end_turn', [{ type: 'text', text: 'done' }]), /no submit_verdicts/],
    [apiError, /529/],
    [noKey, /no Anthropic credential/],
  ] as const) {
    const { client } = fakeClient([answer]);
    const reviewer = new AiReviewer(openDb(':memory:'), client, settings, vocabulary);
    const verdicts = await reviewer.review([draftOf('R1', 'Rock')], listener);
    assert.equal(verdicts.size, 0);
    assert.match(reviewer.stats.problem ?? '', problem);
  }
});

test('malformed verdicts are skipped and the rest applied', async () => {
  const drafts = [draftOf('R1', 'Rock'), draftOf('R2', 'Rock'), draftOf('R3', 'Rock')];
  const { client } = fakeClient([]);
  // The answer is built once the request's ids are known.
  const answering: ReviewClient = {
    messages: {
      stream(params) {
        const ids = idsByArtist(params);
        return {
          finalMessage: async () =>
            message('tool_use', [
              submit([
                {
                  id: ids.get('R1'),
                  action: 'MOVE',
                  bucket: 'pop',
                  reason: 'pop',
                  confidence: 'High',
                },
                {
                  id: ids.get('R2'),
                  action: 'move',
                  bucket: '',
                  reason: 'where?',
                  confidence: 'low',
                },
                { id: 'nope', action: 'drop', bucket: '', reason: 'unknown id', confidence: 'low' },
                { id: ids.get('R3'), action: 'keep', bucket: 'Rock' },
              ]),
            ]),
        };
      },
    },
  };
  void client;
  const reviewer = new AiReviewer(openDb(':memory:'), answering, settings, vocabulary);
  const verdicts = await reviewer.review(drafts, listener);
  // Case is forgiven; a move with no genre, an unknown id and a missing field are not.
  assert.deepEqual([...verdicts.keys()], [idOf('R1', 'song')]);
  assert.equal(verdicts.get(idOf('R1', 'song'))?.bucket, 'Pop');
  assert.match(reviewer.stats.problem ?? '', /2 of 3 tracks had no usable verdict/);
});

// Both together, in a refresh.

test('a refresh applies the review when on and never asks when off', async () => {
  const world = await startFakeWorld({ owned: [], heard: [] });
  const dataDir = mkdtempSync(path.join(tmpdir(), 'sd-ai-'));
  try {
    const off = fakeClient([]);
    const plain = createApp(loadConfig(worldEnv(world, dataDir)), {
      background: false,
      walkOptions: { pauseMs: 0, failurePauseMs: 0 },
      reviewClient: off.client,
    });
    const before = await plain.refresh.start('off');
    assert.equal(off.requests.length, 0);
    assert.equal(before.aiReview, undefined);
    await plain.close();
    plain.db.close();

    // On: the review drops the first track it is shown.
    let dropped = '';
    const on: ReviewClient = {
      messages: {
        stream(params) {
          const [artist, id] = [...idsByArtist(params)][0] ?? ['', ''];
          dropped = artist;
          return {
            finalMessage: async () =>
              message('tool_use', [
                submit([{ id, action: 'drop', bucket: '', reason: 'test', confidence: 'high' }]),
              ]),
          };
        },
      },
    };
    const app = createApp(loadConfig(worldEnv(world, dataDir, { SD_AI_REVIEW: 'on' })), {
      background: false,
      walkOptions: { pauseMs: 0, failurePauseMs: 0 },
      reviewClient: on,
    });
    const stats = await app.refresh.start('on');
    assert.equal(stats.aiReview?.dropped, 1);
    assert.equal(stats.aiReview?.verdicts[0]?.artist, dropped);
    const genreLists = app.catalog.playlists.filter(
      (entry) => entry.id.startsWith('pl-discover-') && entry.id !== 'pl-discover-weekly',
    );
    assert.ok(genreLists.length > 0);
    // The dropped track is in none of the genre playlists.
    assert.equal(stats.aiReview?.verdicts[0]?.to, null);
    await app.close();
    app.db.close();
  } finally {
    await world.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a track moved into a full playlist never takes an era below its share', async () => {
  // Pop, four places: two for 2020 on, two for 1990-2009. The older songs rank last, and two
  // rock songs from 2022 are moved to Pop by the review.
  const dated = (artist: string, genre: string, year: number): Candidate => ({
    ...candidate(artist, 'song', genre),
    year,
    firstReleaseYear: year,
  });
  const popSpec: GenrePlaylistSpec = {
    ...(playlist('Pop', 4) as Extract<GenrePlaylistSpec, { kind: 'genre' }>),
    eras: [
      { from: 2020, to: null, share: 0.5, max: null },
      { from: 1990, to: 2009, share: 0.5, max: null },
    ],
  };
  const { lists, result } = await build(
    [
      dated('R1', 'rock', 2022),
      dated('R2', 'rock', 2022),
      dated('N1', 'pop', 2022),
      dated('N2', 'pop', 2022),
      dated('N3', 'pop', 2022),
      dated('O1', 'pop', 2001),
      dated('O2', 'pop', 2003),
    ],
    [playlist('Rock'), popSpec],
    {
      review: reviewFrom({
        [idOf('R1', 'song')]: { action: 'move', bucket: 'Pop' },
        [idOf('R2', 'song')]: { action: 'move', bucket: 'Pop' },
      }),
    },
  );
  const popList = lists.get('pl-discover-pop') ?? [];
  assert.equal(popList.length, 4);
  assert.ok(popList.includes(idOf('O1', 'song')) && popList.includes(idOf('O2', 'song')));
  assert.deepEqual(result.eraShort, {});
  assert.equal(result.review?.moved, 2);
});
