/**
 * The energy order: each rebuilt playlist runs from the most exciting track to the calmest by
 * Claude's rating, cached by recording; unrated tracks keep their places, a mostly unrated
 * playlist keeps its order, and a playlist definition can opt out.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { AiEnergy, orderByEnergy } from '../src/ai-energy.ts';
import type { ReviewClient } from '../src/ai-review.ts';
import type { Track } from '../src/catalog/types.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { parsePlaylists } from '../src/discovery/playlist-specs.ts';
import { defaultVocabulary } from '../src/discovery/vocabulary.ts';
import { energyOrderWanted } from '../src/refresh.ts';

test('tracks run from the highest energy to the lowest; unrated ones keep their places', () => {
  const energy = new Map([
    ['a', 3],
    ['b', 9],
    ['d', 9],
    ['e', 1],
  ]);
  assert.deepEqual(
    orderByEnergy(['a', 'b', 'c', 'd', 'e'], (id) => energy.get(id)),
    // c is unrated and stays third; b and d tie, b was first.
    ['b', 'd', 'c', 'a', 'e'],
  );
  // Fewer than half rated: the built order stays.
  assert.deepEqual(
    orderByEnergy(['a', 'x', 'y', 'z'], (id) => energy.get(id)),
    ['a', 'x', 'y', 'z'],
  );
});

const track = (id: string, artist: string, title: string, mbid: string | null = null): Track =>
  ({
    id,
    artist,
    title,
    recordingMbid: mbid,
    matchKey: `${artist}|${title}`,
    genre: 'Rock',
  }) as Track;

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

const answer = (energies: unknown[]): Anthropic.Message =>
  ({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'tool_use', id: 't', name: 'submit_energies', input: { energies } }],
    stop_reason: 'tool_use',
    stop_sequence: null,
    container: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }) as unknown as Anthropic.Message;

test('one request for the songs not rated before; a song in two playlists is asked about once', async () => {
  const db = openDb(':memory:');
  const tracks = [
    track('t1', 'Metallica', 'Battery', 'rec-1'),
    track('t2', 'Bon Iver', 'Re: Stacks'),
    track('t3', 'Metallica', 'Battery', 'rec-1'),
  ];
  const first = fakeClient([
    answer([
      { id: 's1', energy: 14 },
      { id: 's2', energy: 2 },
    ]),
  ]);
  const energies = await new AiEnergy(db, first.client, { model: 'm' }).energies(tracks);
  assert.equal(first.requests.length, 1);
  const lines = String(first.requests[0]?.messages[0]?.content).split('\n').slice(1);
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.fromEntries(energies), { t1: 10, t2: 2, t3: 10 });

  const again = fakeClient([]);
  const cached = new AiEnergy(db, again.client, { model: 'm' });
  assert.equal((await cached.energies(tracks)).get('t2'), 2);
  assert.equal(again.requests.length, 0, 'every song is cached');

  const failing = new AiEnergy(db, fakeClient([new Error('down')]).client, { model: 'other' });
  assert.equal((await failing.energies(tracks)).size, 0);
  assert.match(failing.stats.problem ?? '', /request failed/);
});

test('a playlist definition can opt out of the energy order; the setting is off by default', () => {
  const vocabulary = defaultVocabulary();
  const specs = parsePlaylists(
    [
      { genre: 'Rock', energyOrder: false },
      { genre: 'Folk' },
      { auto: 'topGenres', count: 2, energyOrder: false },
      { newReleases: {} },
    ],
    { size: 20, minTracks: 5 },
    vocabulary,
  );
  const config = { genrePlaylists: specs } as Parameters<typeof energyOrderWanted>[0];
  assert.equal(energyOrderWanted(config, 'pl-discover-rock'), false);
  assert.equal(energyOrderWanted(config, 'pl-discover-folk'), true);
  assert.equal(energyOrderWanted(config, 'pl-discover-hip-hop'), false, 'made by the auto entry');
  assert.equal(energyOrderWanted(config, 'pl-discover-weekly'), true);
  assert.equal(energyOrderWanted(config, 'pl-new-releases'), true);
  assert.throws(
    () =>
      parsePlaylists(
        [{ genre: 'Rock', energyOrder: 'no' }],
        { size: 20, minTracks: 5 },
        vocabulary,
      ),
    /"energyOrder" must be true or false/,
  );
  assert.equal(loadConfig({ SD_LISTENBRAINZ_USER: 'u' }).aiEnergyOrder, false);
});
