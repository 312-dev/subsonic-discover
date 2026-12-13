/**
 * The AI artist proposer (SD_AI_PROPOSE, off by default): the candidate bank's last-resort lane
 * (see bank/replenish.ts). When the other lanes cannot fill a bucket (a genre playlist's era),
 * Claude is asked for artists that fit it: the playlist's genres, the era, its brief, the
 * listener's taste profile (the same one the AI scout sends, ai-scout.ts) and the artists
 * already banked, which it must not repeat.
 *
 * A proposal is only a name. Nothing proposed is served as it is: the replenisher looks each
 * name up on Deezer (an exact name match), takes the artist's top tracks and passes them
 * through the same checks as every lane (an ISRC matched to a MusicBrainz recording of that
 * artist for genre and year, the heard and offered checks, a preview), so an invented artist
 * or track finds nothing and is never banked. The replenisher reports how many proposals it
 * could verify.
 *
 * One request per bucket the lanes left short, at most once in `LANE_DAYS` (replenish.ts).
 * The model, effort, web search and its budget are the genre review's settings. The names come
 * back through a strict client tool, `submit_artists`, as in the review and the scout.
 *
 * Nothing here fails a run: an API error, a refusal, a cut-off or malformed answer logs a
 * warning and proposes nothing.
 */
import type Anthropic from '@anthropic-ai/sdk';

import type { Effort, ReviewClient } from './ai-review.ts';
import { describeTaste, type TasteProfile } from './ai-scout.ts';
import type { Db } from './db.ts';
import { logger } from './log.ts';

const log = logger('ai-propose');

/** Changing the instructions below changes this. */
export const PROMPT_VERSION = 2;
const MAX_RESUMES = 5;
const MAX_TOKENS = 16_000;

export interface AiProposeSettings {
  model: string;
  webSearch: boolean;
  maxSearches: number;
  effort: Effort;
  /** Artists asked for. */
  count: number;
}

/** The bucket to propose for. */
export interface ProposeBucket {
  playlist: string;
  genres: string[];
  /** The era's years ("1970-1984", "2020+"), or null for the whole playlist. */
  era: string | null;
  brief: string | null;
  taste: TasteProfile;
  /** Artists already banked or known: not to be proposed again. */
  exclude: string[];
}

const INSTRUCTIONS = `You propose artists for a listener's weekly genre playlist of 30 second previews of songs they have not heard. The playlist's other sources have run short for one era of it. Propose real, released artists that fit the playlist's genres and era and its brief, and that suit the listener's taste below; prefer artists they are unlikely to know over the genre's most famous names. Never propose an artist from the exclusion list. Every name is checked against music catalogues before anything is used, so an artist you are not sure exists is worse than none: propose only artists you know have released music in that era. Search the web only when you need to confirm an artist; most need no search.

Finish by calling submit_artists exactly once, with the artist names as a catalogue would credit them and one short reason each.`;

/** The tool Claude submits its proposals with; strict, so its input follows the schema. */
export function proposeTool(): Anthropic.Tool {
  return {
    name: 'submit_artists',
    description: 'Submit the proposed artists. Call it once, at the end.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        artists: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, reason: { type: 'string' } },
            required: ['name', 'reason'],
            additionalProperties: false,
          },
        },
      },
      required: ['artists'],
      additionalProperties: false,
    },
  };
}

/** The well-formed, distinct names in a `submit_artists` input, excluded ones left out. */
export function readArtists(input: unknown, exclude: string[], limit: number): string[] {
  const list = (input as { artists?: unknown } | null)?.artists;
  if (!Array.isArray(list)) {
    return [];
  }
  const skip = new Set(exclude.map((name) => name.trim().toLowerCase()));
  const out: string[] = [];
  for (const item of list) {
    const name = (item as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !name.trim()) {
      continue;
    }
    const key = name.trim().toLowerCase();
    if (!skip.has(key)) {
      skip.add(key);
      out.push(name.trim());
    }
  }
  return out.slice(0, limit);
}

/** The request's one user message: the bucket, as plain text. */
export function describeBucket(bucket: ProposeBucket, count: number): string {
  return [
    `Playlist: "${bucket.playlist}" (genres: ${bucket.genres.join(', ')})`,
    `Era: ${bucket.era ? `first released ${bucket.era}` : 'any year the playlist allows'}`,
    bucket.brief ? `Brief: ${bucket.brief}` : '',
    `Artists wanted: ${count}`,
    `Exclusion list: ${bucket.exclude.length > 0 ? bucket.exclude.join('; ') : '(none)'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Artist names Claude proposes for a bucket, at most `settings.count`; empty on any failure.
 * `db` is not written: the replenisher remembers which buckets it asked about.
 */
export async function proposeArtists(
  db: Db,
  client: ReviewClient,
  settings: AiProposeSettings,
  bucket: ProposeBucket,
): Promise<string[]> {
  void db;
  const { model, webSearch, maxSearches, effort, count } = settings;
  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: describeBucket(bucket, count) },
  ];
  const tools: Anthropic.Messages.ToolUnion[] = [
    ...(webSearch && maxSearches > 0
      ? [
          {
            type: 'web_search_20260318' as const,
            name: 'web_search' as const,
            max_uses: maxSearches,
          },
        ]
      : []),
    proposeTool(),
  ];
  let container: string | null = null;
  try {
    for (let resumes = 0; ; resumes += 1) {
      const response = await client.messages
        .stream(
          {
            model,
            max_tokens: MAX_TOKENS,
            system: [
              {
                type: 'text',
                text: `${INSTRUCTIONS}\n\nThe listener's taste:\n${describeTaste(bucket.taste)}`,
                cache_control: { type: 'ephemeral' },
              },
            ],
            tools,
            tool_choice: { type: 'auto' },
            output_config: { effort },
            messages,
            ...(container ? { container } : {}),
          },
          { maxRetries: 3, timeout: 15 * 60_000 },
        )
        .finalMessage();
      container = response.container?.id ?? container;
      log.info('AI propose response', {
        stop: response.stop_reason,
        input: response.usage.input_tokens,
        cacheRead: response.usage.cache_read_input_tokens ?? 0,
        cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
        output: response.usage.output_tokens,
        searches: response.usage.server_tool_use?.web_search_requests ?? 0,
      });
      if (response.stop_reason === 'pause_turn') {
        if (resumes >= MAX_RESUMES) {
          log.warn(`AI propose: the turn was still paused after ${MAX_RESUMES} resumes`);
          return [];
        }
        messages.push({ role: 'assistant', content: response.content });
        continue;
      }
      if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
        log.warn(`AI propose: the answer ended with ${response.stop_reason}`);
        return [];
      }
      const call = response.content.find(
        (block): block is Anthropic.ToolUseBlock =>
          block.type === 'tool_use' && block.name === 'submit_artists',
      );
      if (!call) {
        log.warn('AI propose: the answer had no submit_artists call');
        return [];
      }
      return readArtists(call.input, bucket.exclude, count);
    }
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    log.warn('AI propose: the request failed; nothing proposed', {
      status: status ?? null,
      name: (error as { name?: string } | null)?.name ?? 'error',
    });
    return [];
  }
}
