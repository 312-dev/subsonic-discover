/**
 * The optional AI review of the genre playlists (SD_AI_REVIEW): after the rules have drafted
 * them, Claude checks every drafted track once per refresh and says whether it belongs where
 * it was drafted, in another genre, or in none of the listener's playlists. The build then
 * applies the verdicts (`applyReview` in discovery/build.ts).
 *
 * One request per refresh. Tracks reviewed in an earlier refresh are not sent again: verdicts
 * are cached in `ai_verdicts` by recording, by a hash of the genre rules and playlists the
 * request described, and by model, so a change to either asks again. Only track metadata is
 * sent: artist, title, year, genre tags and the rules' decision, never the user's name,
 * listening or library.
 *
 * The verdicts come back through a strict client tool, `submit_verdicts`, rather than JSON
 * output (`output_config.format`): web search results always carry citations, and the API
 * refuses citations together with JSON output. The tool's input is checked here as well.
 *
 * Nothing here fails a refresh: an API error, a refusal, a cut-off or malformed answer, or a
 * turn still paused after the resume cap logs a warning, and the tracks without a verdict keep
 * the rules' placement.
 */
import { createHash } from 'node:crypto';

import type Anthropic from '@anthropic-ai/sdk';

import type { Db } from './db.ts';
import type { ReviewDraft, ReviewVerdict } from './discovery/build.ts';
import { decideBucket, type Tag, type TagScopes } from './discovery/genre.ts';
import type { Vocabulary } from './discovery/vocabulary.ts';
import { logger } from './log.ts';

const log = logger('ai-review');

/** Changing the instructions below changes this, so earlier verdicts are not reused. */
const PROMPT_VERSION = 1;
/** Resumes of a paused server-tool turn before the review gives up. */
export const MAX_RESUMES = 5;
const MAX_TOKENS = 64_000;
/** Curated tags sent per level (recording, release group, artist), strongest first. */
const TAGS_PER_SCOPE = 6;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AiReviewSettings {
  model: string;
  webSearch: boolean;
  maxSearches: number;
  effort: Effort;
}

/** The part of the SDK client the review uses; a test passes a fake. */
export interface ReviewClient {
  messages: {
    stream(
      params: Anthropic.MessageStreamParams,
      options?: { maxRetries?: number; timeout?: number },
    ): { finalMessage(): Promise<Anthropic.Message> };
  };
}

/** A genre playlist the listener has, as the request describes it. */
export interface ListenerPlaylist {
  name: string;
  genres: string[];
}

const INSTRUCTIONS = `You check a listener's genre playlists before they are published. Each is a weekly playlist of 30 second previews of songs the listener has not heard. A rules engine drafted them from crowd-sourced genre tags (MusicBrainz, through ListenBrainz). The goal: every playlist should feel right to a listener who knows the genre.

For each track decide one of:
- keep: it belongs in the playlist it was drafted into.
- move: it belongs in another genre from the list below; name that genre in "bucket".
- drop: it fits none of the listener's playlists, or it is clearly not the recording it claims to be (karaoke, a cover or tribute passed off as the original), or it is holiday music.

The tags are noisy evidence: counts are small and anyone can add them. What you know about the artist and the song outranks a thin tag count. The era rules below are the listener's own definitions; apply them using the year the song first came out. Search the web only for a track you are still unsure about after considering what you know; most tracks need no search.

Finish by calling submit_verdicts exactly once, with one verdict for every track id. Give each a reason of one short sentence a listener would accept, and your confidence.`;

/** The genre definitions, era rules and the listener's playlists, as plain text. */
export function describeRules(vocabulary: Vocabulary, playlists: ListenerPlaylist[]): string {
  const lines = ['Genres (a record belongs to the first that takes one of its tags):'];
  for (const definition of vocabulary.definitions) {
    const tags = definition.tags.slice(0, 12).join(', ');
    const except = definition.except?.length ? `; not ${definition.except.join(', ')}` : '';
    const parent = definition.parent ? `; a kind of ${definition.parent}` : '';
    lines.push(`- ${definition.name}: ${tags}${except}${parent}`);
  }
  const eras = vocabulary.definitions.flatMap((definition) =>
    (definition.claims ?? []).map((claim) => {
      const when = [
        claim.yearBefore !== undefined ? `first released before ${claim.yearBefore}` : '',
        claim.yearFrom !== undefined ? `first released in ${claim.yearFrom} or later` : '',
      ]
        .filter(Boolean)
        .join(' and ');
      const tagged =
        claim.whenTagged === 'self'
          ? ` and also tagged as ${definition.name} (its own ${definition.name} tags weigh at least ${Math.round((claim.minShare ?? 0) * 100)}% of the ${claim.from} tags)`
          : '';
      return `- A ${claim.from} record ${when}${tagged} is ${definition.name}.`;
    }),
  );
  if (eras.length > 0) {
    lines.push('', 'Era rules:', ...eras);
  }
  const sorted = [...playlists].sort((a, b) => a.name.localeCompare(b.name));
  lines.push('', "The listener's genre playlists (a genre not listed here has no playlist):");
  for (const playlist of sorted) {
    lines.push(`- "${playlist.name}": ${playlist.genres.join(', ')}`);
  }
  return lines.join('\n');
}

/** The cache's rules key: the instructions' version and everything the request describes. */
export function rulesHash(rules: string): string {
  return createHash('sha256').update(`${PROMPT_VERSION}\n${rules}`).digest('hex').slice(0, 16);
}

/** The cache key of a drafted track: its recording, else its dedupe key. */
function trackKey(draft: ReviewDraft): string {
  return draft.track.recordingMbid ?? `key:${draft.track.matchKey}`;
}

function tagText(tags: TagScopes | undefined): string {
  const scopes: Array<[keyof TagScopes, string]> = [
    ['recording', 'recording'],
    ['release_group', 'release group'],
    ['artist', 'artist'],
  ];
  return scopes
    .map(([scope, label]) => {
      const curated = (tags?.[scope] ?? [])
        .filter((tag: Tag) => tag.genre_mbid)
        .sort((a: Tag, b: Tag) => b.count - a.count)
        .slice(0, TAGS_PER_SCOPE)
        .map((tag: Tag) => `${tag.tag} ${tag.count}`);
      return curated.length > 0 ? `${label}: ${curated.join(', ')}` : '';
    })
    .filter(Boolean)
    .join('; ');
}

/** One track of the request, as a line of JSON. */
export function describeDraft(id: string, draft: ReviewDraft, vocabulary: Vocabulary): string {
  const { years } = draft;
  const year = years.confirmed ?? years.bound;
  const decision = decideBucket(
    draft.candidate?.tags,
    draft.candidate?.genre ?? draft.track.genre,
    years,
    vocabulary,
  );
  const votes = [...decision.votes]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 3)
    .map(([bucket, vote]) => `${bucket} ${vote.score}`)
    .join(', ');
  const why = [
    votes ? `votes ${votes}` : '',
    decision.claimedBy ? `${decision.claimedBy} takes it from ${decision.leader} by era` : '',
    decision.fromStoreGenre ? 'no genre tags; decided by the store genre' : '',
  ]
    .filter(Boolean)
    .join('; ');
  return JSON.stringify({
    id,
    artist: draft.track.artist,
    title: draft.track.title,
    year: year ?? null,
    year_is:
      years.confirmed !== null ? 'first release' : year ? 'at most (may be a reissue)' : null,
    tags: tagText(draft.candidate?.tags) || null,
    rules: { genre: draft.bucket, why },
    playlist: draft.playlist.name,
  });
}

/** The tool Claude submits its verdicts with; strict, so its input follows the schema. */
export function verdictTool(genres: string[]): Anthropic.Tool {
  return {
    name: 'submit_verdicts',
    description:
      'Submit the verdicts. Call it once, at the end, with one verdict for every track id. "bucket" is the genre for a move and an empty string otherwise.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        verdicts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              action: { type: 'string', enum: ['keep', 'move', 'drop'] },
              bucket: { type: 'string', enum: ['', ...genres] },
              reason: { type: 'string' },
              confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            },
            required: ['id', 'action', 'bucket', 'reason', 'confidence'],
            additionalProperties: false,
          },
        },
      },
      required: ['verdicts'],
      additionalProperties: false,
    },
  };
}

interface RawVerdict {
  id: string;
  action: ReviewVerdict['action'];
  bucket: string;
  reason: string;
  confidence: ReviewVerdict['confidence'];
}

/**
 * The verdicts in a `submit_verdicts` input that are well formed and name a track of the
 * request; the rest are skipped. Enum values are compared without case, as the API may change
 * a value's capitals.
 */
export function readVerdicts(input: unknown, ids: Set<string>, genres: string[]): RawVerdict[] {
  const list = (input as { verdicts?: unknown } | null)?.verdicts;
  if (!Array.isArray(list)) {
    return [];
  }
  const one = (value: unknown, allowed: readonly string[]) =>
    typeof value === 'string'
      ? allowed.find((entry) => entry.toLowerCase() === value.trim().toLowerCase())
      : undefined;
  const out: RawVerdict[] = [];
  for (const item of list) {
    const record = (item ?? {}) as Record<string, unknown>;
    const action = one(record.action, ['keep', 'move', 'drop']) as RawVerdict['action'];
    const confidence = one(record.confidence, ['high', 'medium', 'low']) as
      RawVerdict['confidence'] | undefined;
    const bucket = one(record.bucket, ['', ...genres]);
    if (
      typeof record.id !== 'string' ||
      !ids.has(record.id) ||
      !action ||
      !confidence ||
      bucket === undefined ||
      typeof record.reason !== 'string' ||
      (action === 'move' && bucket === '')
    ) {
      continue;
    }
    out.push({ id: record.id, action, bucket, reason: record.reason.trim(), confidence });
  }
  return out;
}

/** What a request's answer settled: verdicts by request id, or why there are none. */
interface Answer {
  verdicts: RawVerdict[];
  problem: string | null;
}

export class AiReviewer {
  private readonly db: Db;
  private readonly client: ReviewClient;
  private readonly settings: AiReviewSettings;
  private readonly vocabulary: Vocabulary;
  /** Counts for the refresh stats: tracks sent, verdicts reused, and the outcome. */
  stats = { sent: 0, cached: 0, received: 0, problem: null as string | null };

  constructor(db: Db, client: ReviewClient, settings: AiReviewSettings, vocabulary: Vocabulary) {
    this.db = db;
    this.client = client;
    this.settings = settings;
    this.vocabulary = vocabulary;
  }

  /**
   * Verdicts by track id for the drafted tracks: cached ones first, then one request for the
   * rest. Never throws; a track left without a verdict keeps the rules' placement.
   */
  async review(
    drafts: ReviewDraft[],
    playlists: ListenerPlaylist[],
  ): Promise<Map<string, ReviewVerdict>> {
    this.stats = { sent: 0, cached: 0, received: 0, problem: null };
    const rules = describeRules(this.vocabulary, playlists);
    const hash = rulesHash(rules);
    const out = new Map<string, ReviewVerdict>();
    const toSend: ReviewDraft[] = [];
    for (const draft of drafts) {
      const cached = this.cached(trackKey(draft), hash);
      if (cached === undefined) {
        toSend.push(draft);
      } else {
        out.set(draft.trackId, { ...relative(cached, draft), cached: true });
        this.stats.cached += 1;
      }
    }
    // A recording drafted twice (a shared playlist) is asked about once.
    const unique = new Map<string, ReviewDraft>();
    for (const draft of toSend) {
      if (!unique.has(trackKey(draft))) {
        unique.set(trackKey(draft), draft);
      }
    }
    if (unique.size === 0) {
      return out;
    }
    const sent = [...unique.values()];
    const ids = new Map(sent.map((draft, index) => [`t${index + 1}`, draft]));
    this.stats.sent = sent.length;
    const genres = this.vocabulary.definitions.map((definition) => definition.name);
    let answer: Answer;
    try {
      answer = await this.ask(rules, ids, genres);
    } catch (error) {
      answer = { verdicts: [], problem: describeError(error) };
    }
    if (answer.problem) {
      this.stats.problem = answer.problem;
      log.warn(`AI review: ${answer.problem}; those tracks keep the rules' placement`);
    }
    const insert = this.db.prepare(
      'INSERT OR REPLACE INTO ai_verdicts (key, rules, model, verdict, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const raw of answer.verdicts) {
      const draft = ids.get(raw.id);
      if (!draft) {
        continue;
      }
      const stored: StoredVerdict = {
        bucket: raw.action === 'drop' ? null : raw.action === 'keep' ? draft.bucket : raw.bucket,
        reason: raw.reason,
        confidence: raw.confidence,
      };
      insert.run(trackKey(draft), hash, this.settings.model, JSON.stringify(stored), Date.now());
      this.stats.received += 1;
      for (const each of toSend.filter((entry) => trackKey(entry) === trackKey(draft))) {
        out.set(each.trackId, { ...relative(stored, each), cached: false });
      }
    }
    return out;
  }

  private cached(key: string, hash: string): StoredVerdict | undefined {
    const row = this.db
      .prepare('SELECT verdict FROM ai_verdicts WHERE key = ? AND rules = ? AND model = ?')
      .get(key, hash, this.settings.model) as { verdict: string } | undefined;
    return row ? (JSON.parse(row.verdict) as StoredVerdict) : undefined;
  }

  /** Sends the request, resuming a paused turn, and reads the submitted verdicts. */
  private async ask(
    rules: string,
    ids: Map<string, ReviewDraft>,
    genres: string[],
  ): Promise<Answer> {
    const { model, webSearch, maxSearches, effort } = this.settings;
    const tracks = [...ids].map(([id, draft]) => describeDraft(id, draft, this.vocabulary));
    const messages: Anthropic.MessageParam[] = [
      {
        role: 'user',
        content: `Tracks to check, one JSON object per line:\n${tracks.join('\n')}`,
      },
    ];
    const tools: Anthropic.Messages.ToolUnion[] = [
      ...(webSearch
        ? [
            {
              type: 'web_search_20260318' as const,
              name: 'web_search' as const,
              max_uses: maxSearches,
            },
          ]
        : []),
      verdictTool(genres),
    ];
    let container: string | null = null;
    for (let resumes = 0; ; resumes += 1) {
      const response = await this.client.messages
        .stream(
          {
            model,
            max_tokens: MAX_TOKENS,
            // The stable part first, cached: instructions, then the genre rules.
            system: [
              {
                type: 'text',
                text: `${INSTRUCTIONS}\n\n${rules}`,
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
      log.info('AI review response', {
        stop: response.stop_reason,
        input: response.usage.input_tokens,
        cacheRead: response.usage.cache_read_input_tokens ?? 0,
        cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
        output: response.usage.output_tokens,
        searches: response.usage.server_tool_use?.web_search_requests ?? 0,
      });
      if (response.stop_reason === 'pause_turn') {
        if (resumes >= MAX_RESUMES) {
          return {
            verdicts: [],
            problem: `the turn was still paused after ${MAX_RESUMES} resumes`,
          };
        }
        // Sent back unchanged; the server resumes where it paused.
        messages.push({ role: 'assistant', content: response.content });
        continue;
      }
      if (response.stop_reason === 'refusal') {
        return { verdicts: [], problem: 'the model declined the request' };
      }
      if (response.stop_reason === 'max_tokens') {
        return { verdicts: [], problem: 'the answer was cut off at the token limit' };
      }
      const call = response.content.find(
        (block): block is Anthropic.ToolUseBlock =>
          block.type === 'tool_use' && block.name === 'submit_verdicts',
      );
      if (!call) {
        return { verdicts: [], problem: 'the answer had no submit_verdicts call' };
      }
      const verdicts = readVerdicts(call.input, new Set(ids.keys()), genres);
      const missing = ids.size - verdicts.length;
      return {
        verdicts,
        problem:
          verdicts.length === 0
            ? 'the submitted verdicts were malformed'
            : missing > 0
              ? `${missing} of ${ids.size} tracks had no usable verdict`
              : null,
      };
    }
  }
}

/** A cached verdict: the genre the recording belongs in (null: none), why, how sure. */
interface StoredVerdict {
  bucket: string | null;
  reason: string;
  confidence: ReviewVerdict['confidence'];
}

/** A stored verdict as an action on the playlist a track is drafted into now. */
function relative(stored: StoredVerdict, draft: ReviewDraft): Omit<ReviewVerdict, 'cached'> {
  const action =
    stored.bucket === null
      ? 'drop'
      : draft.playlist.genres.includes(stored.bucket)
        ? 'keep'
        : 'move';
  return { bucket: stored.bucket, action, reason: stored.reason, confidence: stored.confidence };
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
