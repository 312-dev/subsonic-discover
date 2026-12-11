/**
 * The AI artist scout: new artists are found among the candidates, scored in one request with
 * a taste profile and web search, cached by artist with an expiry, and applied by moving the
 * best new artists up among the new artists' places and leaving out poor fits. Any failure
 * leaves the rules' order.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import type { ReviewClient } from '../src/ai-review.ts';
import {
  AiScout,
  applyScores,
  CACHE_WEEKS,
  describeTaste,
  newArtists,
  type ArtistScore,
  type TasteProfile,
} from '../src/ai-scout.ts';
import { openDb } from '../src/db.ts';
import type { Candidate } from '../src/discovery/candidates.ts';

const candidate = (artist: string, title: string, source = 'similar-artists', via?: string) =>
  ({
    artist,
    title,
    album: null,
    recordingMbid: null,
    isrcs: [],
    urlRels: [],
    year: null,
    source,
    ...(via ? { via } : {}),
  }) as Candidate;

const KNOWN = new Set(['breaking benjamin', 'starset']);
const isKnown = (name: string) =>
  name
    .toLowerCase()
    .split(/ feat\. | & /)
    .some((part) => KNOWN.has(part));

const POOL = [
  candidate('Breaking Benjamin', 'Unheard B-Side'),
  candidate('Sleep Theory', 'Stuck in My Head', 'deezer-related', 'Breaking Benjamin'),
  candidate('Ten Years', 'Wasteland', 'deezer-related', 'STARSET'),
  candidate('STARSET', 'Rare'),
  candidate('Bad Omens', 'Just Pretend', 'peer-1'),
  candidate('Sleep Theory', 'Numb'),
  candidate('Starset & Someone', 'Collab'),
];

test('new artists: grouped by lead artist in candidate order, known artists and their credits aside', () => {
  const fresh = newArtists(POOL, isKnown);
  assert.deepEqual(
    fresh.map((artist) => [artist.name, artist.tracks, artist.lanes, artist.via]),
    [
      [
        'Sleep Theory',
        ['Stuck in My Head', 'Numb'],
        ['deezer-related', 'similar-artists'],
        ['Breaking Benjamin'],
      ],
      ['Ten Years', ['Wasteland'], ['deezer-related'], ['STARSET']],
      ['Bad Omens', ['Just Pretend'], ['peer-1'], []],
    ],
  );
  assert.equal(fresh[0]?.key, 'n:sleep theory');
});

const score = (value: number): ArtistScore => ({
  score: value,
  reason: 'r',
  confidence: 'high',
  cached: false,
});

test('scores move the best new artists up among the new artists places and leave out poor fits', () => {
  const scores = new Map([
    ['sleep theory', score(3)],
    ['ten years', score(6)],
    ['bad omens', score(9)],
  ]);
  const { candidates, leftOut } = applyScores(POOL, isKnown, scores);
  assert.equal(leftOut, 2, 'both Sleep Theory tracks scored 3, under the minimum');
  assert.deepEqual(
    candidates.map((c) => c.artist),
    // Known artists keep their places; the new artists' places go to the best first.
    ['Breaking Benjamin', 'Bad Omens', 'STARSET', 'Ten Years', 'Starset & Someone'],
  );
  // Without scores (the request failed) the order is the rules' order.
  assert.deepEqual(applyScores(POOL, isKnown, new Map()).candidates, POOL);
});

const PROFILE: TasteProfile = {
  last90Days: [{ name: 'breaking benjamin', listens: 24 }],
  last365Days: [{ name: 'breaking benjamin', listens: 395 }],
  allTime: [{ name: 'John Mayer', listens: 9812 }],
  genres: ['Rock'],
  dropped: [{ name: 'ZHU', listens: 300 }],
};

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

const answer = (scores: unknown[]): Anthropic.Message =>
  ({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'tool_use', id: 'toolu_1', name: 'submit_scores', input: { scores } }],
    stop_reason: 'tool_use',
    stop_sequence: null,
    container: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }) as unknown as Anthropic.Message;

const settings = {
  model: 'claude-test',
  webSearch: true,
  maxSearches: 4,
  effort: 'low' as const,
  maxArtists: 2,
};

test('one request with the taste profile, at most maxArtists, cached by artist until it expires', async () => {
  const db = openDb(':memory:');
  let now = 1_800_000_000_000;
  const fresh = newArtists(POOL, isKnown);
  const first = fakeClient([
    answer([
      { id: 'a1', score: 12, reason: 'Heavy hooks like Breaking Benjamin.', confidence: 'High' },
      { id: 'a2', score: 6, reason: 'Post-grunge in the STARSET vein.', confidence: 'medium' },
      { id: 'a9', score: 9, reason: 'not asked', confidence: 'high' },
    ]),
  ]);
  const scout = new AiScout(db, first.client, settings, () => now);
  const scores = await scout.scout(fresh, PROFILE);
  assert.equal(first.requests.length, 1);
  const request = first.requests[0] as Anthropic.MessageStreamParams;
  const system = JSON.stringify(request.system);
  assert.match(system, /breaking benjamin \(395\)/);
  assert.match(system, /John Mayer \(9812\)/);
  assert.match(system, /ZHU \(300\)/);
  const user = String(request.messages[0]?.content);
  assert.match(user, /"artist":"Sleep Theory"/);
  assert.match(user, /"led_to_by":\["Breaking Benjamin"\]/);
  assert.doesNotMatch(user, /Bad Omens/, 'over the cap of two artists');
  assert.deepEqual(
    (request.tools ?? []).map((tool) => {
      const { name, max_uses: uses } = tool as { name: string; max_uses?: number };
      return uses === undefined ? name : `${name} ${uses}`;
    }),
    ['web_search 4', 'submit_scores'],
  );
  assert.equal(scores.get('sleep theory')?.score, 10, 'scores are held to 1..10');
  assert.equal(scores.get('ten years')?.confidence, 'medium');
  assert.equal(scout.stats.received, 2);

  // Next week: cached, so only the artist left over is asked about.
  const second = fakeClient([answer([{ id: 'a1', score: 7, reason: 'x', confidence: 'low' }])]);
  const again = await new AiScout(db, second.client, settings, () => now).scout(fresh, PROFILE);
  assert.match(String(second.requests[0]?.messages[0]?.content), /Bad Omens/);
  assert.equal(again.get('sleep theory')?.cached, true);

  // After the expiry every artist is researched again.
  now += (CACHE_WEEKS + 1) * 7 * 24 * 60 * 60 * 1000;
  const third = fakeClient([new Error('offline')]);
  const expired = new AiScout(db, third.client, settings, () => now);
  assert.equal((await expired.scout(fresh, PROFILE)).size, 0, 'a failure leaves no score');
  assert.match(expired.stats.problem ?? '', /request failed/);
});

test('the taste profile text names counts and no account', () => {
  const text = describeTaste(PROFILE);
  assert.match(text, /Most played, last 90 days: breaking benjamin \(24\)/);
  assert.match(text, /Top genres: Rock/);
  assert.match(text, /now fewer than 5 plays a year/);
});
