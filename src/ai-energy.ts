/**
 * The optional energy order (SD_AI_ENERGY_ORDER, off by default): after the playlists are
 * chosen, the tracks of each one rebuilt are ordered from the most exciting to the calmest.
 * Which tracks are in a playlist does not change; only their order within it.
 *
 * Energy is Claude's estimate per song, a whole number from 1 (calmest) to 10 (most exciting),
 * asked for in one request per refresh for the songs not rated before, with no web search and
 * low effort; ratings are kept in `ai_energy` by recording (MBID, else artist and title),
 * model and prompt version, for good. Measured before choosing this, on 60 tracks of real
 * playlists: Deezer gives a BPM for under half (29) and it misreads ballads (a soft ballad at
 * 150.9), its gain follows a record's mastering era more than its energy, and the runtime
 * image has no audio decoder to analyse the previews.
 *
 * A track without a rating keeps its place; the rated tracks are sorted into the places rated
 * tracks held. A playlist where fewer than half the tracks are rated keeps its order. Nothing
 * here fails a refresh: any failure logs a warning and the playlists keep the order they were
 * built in.
 */
import type Anthropic from '@anthropic-ai/sdk';

import type { ReviewClient } from './ai-review.ts';
import type { Track } from './catalog/types.ts';
import type { Db } from './db.ts';
import { logger } from './log.ts';

const log = logger('ai-energy');

/** Changing the instructions below changes this, so earlier ratings are not reused. */
export const PROMPT_VERSION = 1;
const MAX_RESUMES = 3;
const MAX_TOKENS = 32_000;
/** Songs rated per refresh at most; the rest keep their place until a later refresh. */
export const MAX_TRACKS = 400;
/** The share of a playlist's tracks that must be rated for it to be reordered. */
export const MIN_RATED_SHARE = 0.5;

export interface AiEnergySettings {
  model: string;
}

const INSTRUCTIONS = `You rate songs for sequencing playlists from the most exciting at the start to the calmest at the end.

For each song give its energy as a whole number from 1 to 10: 10 is the most exciting (fast, loud, driving, intense), 1 the calmest (slow, quiet, soft, sparse). Rate the recording named, as it sounds, not the artist's reputation. If you do not know the song, estimate from the artist's usual style and the title.

Finish by calling submit_energies exactly once, with one entry for every song id.`;

/** The cache key of a track: its recording, else its dedupe key. */
function energyKey(track: Track): string {
  return track.recordingMbid ?? `key:${track.matchKey}`;
}

export function energyTool(): Anthropic.Tool {
  return {
    name: 'submit_energies',
    description:
      'Submit the energies. Call it once, at the end, with one entry for every song id. "energy" is a whole number from 1 to 10.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        energies: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              energy: { type: 'integer' },
            },
            required: ['id', 'energy'],
            additionalProperties: false,
          },
        },
      },
      required: ['energies'],
      additionalProperties: false,
    },
  };
}

/** The well-formed energies in a `submit_energies` input, held to 1..10, by request id. */
export function readEnergies(input: unknown, ids: Set<string>): Map<string, number> {
  const list = (input as { energies?: unknown } | null)?.energies;
  const out = new Map<string, number>();
  if (!Array.isArray(list)) {
    return out;
  }
  for (const item of list) {
    const record = (item ?? {}) as Record<string, unknown>;
    const energy = Number(record.energy);
    if (typeof record.id === 'string' && ids.has(record.id) && Number.isFinite(energy)) {
      out.set(record.id, Math.min(10, Math.max(1, Math.round(energy))));
    }
  }
  return out;
}

/**
 * A playlist's track ids ordered by energy, highest first: the rated tracks are sorted into
 * the places rated tracks held (ties keep their order) and an unrated track keeps its place.
 * Unchanged when fewer than `MIN_RATED_SHARE` of them are rated.
 */
export function orderByEnergy(
  trackIds: string[],
  energyOf: (id: string) => number | undefined,
): string[] {
  const rated = trackIds
    .map((id, index) => ({ id, index, energy: energyOf(id) }))
    .filter(
      (entry): entry is { id: string; index: number; energy: number } => entry.energy !== undefined,
    );
  if (trackIds.length === 0 || rated.length < trackIds.length * MIN_RATED_SHARE) {
    return trackIds;
  }
  const sorted = [...rated].sort((a, b) => b.energy - a.energy || a.index - b.index);
  let next = 0;
  return trackIds.map((id) => (energyOf(id) === undefined ? id : (sorted[next++]?.id as string)));
}

export class AiEnergy {
  private readonly db: Db;
  private readonly client: ReviewClient;
  private readonly settings: AiEnergySettings;
  stats = { sent: 0, cached: 0, received: 0, problem: null as string | null };

  constructor(db: Db, client: ReviewClient, settings: AiEnergySettings) {
    this.db = db;
    this.client = client;
    this.settings = settings;
  }

  /** Energies by track id: cached ones, then one request for the rest. Never throws. */
  async energies(tracks: Track[]): Promise<Map<string, number>> {
    this.stats = { sent: 0, cached: 0, received: 0, problem: null };
    const out = new Map<string, number>();
    const toSend = new Map<string, Track>();
    for (const track of tracks) {
      const cached = this.cached(energyKey(track));
      if (cached !== undefined) {
        out.set(track.id, cached);
        this.stats.cached += 1;
      } else if (!toSend.has(energyKey(track)) && toSend.size < MAX_TRACKS) {
        toSend.set(energyKey(track), track);
      }
    }
    if (toSend.size === 0) {
      return out;
    }
    const ids = new Map([...toSend.values()].map((track, index) => [`s${index + 1}`, track]));
    this.stats.sent = ids.size;
    let rated = new Map<string, number>();
    try {
      rated = await this.ask(ids);
    } catch (error) {
      this.stats.problem = describeError(error);
    }
    if (this.stats.problem) {
      log.warn(`energy order: ${this.stats.problem}; unrated tracks keep their place`);
    }
    const insert = this.db.prepare(
      'INSERT OR REPLACE INTO ai_energy (key, model, prompt, energy, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const [id, energy] of rated) {
      const track = ids.get(id) as Track;
      insert.run(energyKey(track), this.settings.model, PROMPT_VERSION, energy, Date.now());
      this.stats.received += 1;
    }
    for (const track of tracks) {
      const id = [...ids].find(([, sent]) => energyKey(sent) === energyKey(track))?.[0];
      const energy = id ? rated.get(id) : undefined;
      if (energy !== undefined) {
        out.set(track.id, energy);
      }
    }
    return out;
  }

  private cached(key: string): number | undefined {
    const row = this.db
      .prepare('SELECT energy FROM ai_energy WHERE key = ? AND model = ? AND prompt = ?')
      .get(key, this.settings.model, PROMPT_VERSION) as { energy: number } | undefined;
    return row?.energy;
  }

  private async ask(ids: Map<string, Track>): Promise<Map<string, number>> {
    const lines = [...ids].map(([id, track]) =>
      JSON.stringify({ id, artist: track.artist, title: track.title, genre: track.genre ?? null }),
    );
    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: `Songs to rate, one JSON object per line:\n${lines.join('\n')}` },
    ];
    for (let resumes = 0; ; resumes += 1) {
      const response = await this.client.messages
        .stream(
          {
            model: this.settings.model,
            max_tokens: MAX_TOKENS,
            system: [{ type: 'text', text: INSTRUCTIONS, cache_control: { type: 'ephemeral' } }],
            tools: [energyTool()],
            tool_choice: { type: 'auto' },
            output_config: { effort: 'low' },
            messages,
          },
          { maxRetries: 3, timeout: 10 * 60_000 },
        )
        .finalMessage();
      log.info('energy order response', {
        stop: response.stop_reason,
        input: response.usage.input_tokens,
        cacheRead: response.usage.cache_read_input_tokens ?? 0,
        cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
        output: response.usage.output_tokens,
      });
      if (response.stop_reason === 'pause_turn' && resumes < MAX_RESUMES) {
        messages.push({ role: 'assistant', content: response.content });
        continue;
      }
      if (response.stop_reason === 'refusal') {
        this.stats.problem = 'the model declined the request';
        return new Map();
      }
      if (response.stop_reason === 'max_tokens') {
        this.stats.problem = 'the answer was cut off at the token limit';
        return new Map();
      }
      const call = response.content.find(
        (block): block is Anthropic.ToolUseBlock =>
          block.type === 'tool_use' && block.name === 'submit_energies',
      );
      if (!call) {
        this.stats.problem = 'the answer had no submit_energies call';
        return new Map();
      }
      const rated = readEnergies(call.input, new Set(ids.keys()));
      if (rated.size < ids.size) {
        this.stats.problem = `${ids.size - rated.size} of ${ids.size} songs had no usable energy`;
      }
      return rated;
    }
  }
}

/** An error in a few words, for the log; never a request or a credential. */
function describeError(error: unknown): string {
  const { name } = (error ?? {}) as { name?: string };
  const status = (error as { status?: number } | null)?.status;
  if (name === 'CredentialsError') {
    return 'no Anthropic credential was found (set ANTHROPIC_API_KEY)';
  }
  return status
    ? `the API answered ${status} (${name ?? 'error'})`
    : `the request failed (${name ?? 'error'})`;
}
