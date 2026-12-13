/**
 * The optional AI artist scout (SD_AI_SCOUT, off by default): before the playlists are built,
 * Claude researches the artists among the discovery candidates that are new to the listener
 * (no listen in their whole history, none owned) and scores how much they are likely to enjoy
 * each against a taste profile. The best new artists move up among the new artists' places in the
 * candidate order and poor fits are left out (`applyScores`).
 *
 * The taste profile is built from this app's own data, nothing else, and names no account and
 * no single listen or time: the artists played most in the last 90 days and 365 days with
 * their counts (the history walk's `artist_listens`, playlists left out of taste aside), the
 * most played artists of all time with counts (ListenBrainz's all-time artist statistics, the
 * only all-time count the app holds: computed by ListenBrainz on its own schedule, the top
 * 1,000 artists, and not filtered by SD_TASTE_EXCLUDE_PLAYLISTS), their top genres when the
 * genre ranking ran, and artists they played heavily and have dropped (all-time top artists with
 * fewer than `DROPPED_BELOW` listens in the last year). Each new artist is sent with a few of
 * its candidate tracks, its genre tags, the lanes that found it and, for the Deezer lanes, the
 * listener's artist that led to it.
 *
 * One request per refresh, for at most `maxArtists` artists not scored in the last
 * `CACHE_WEEKS` weeks; scores are cached in `ai_artist_scores` by artist (MBID, else
 * normalized name), model and prompt version. Web search follows the genre review's settings
 * (SD_AI_WEB_SEARCH, SD_AI_MAX_SEARCHES), as do the model and effort. The scores come back
 * through a strict client tool, `submit_scores`, as in the genre review (ai-review.ts).
 *
 * Nothing here fails a refresh: an API error, a refusal, a cut-off or malformed answer logs a
 * warning, and an artist without a score keeps its place in the rules' order.
 */
import type Anthropic from '@anthropic-ai/sdk';

import type { Effort, ReviewClient } from './ai-review.ts';
import type { Db } from './db.ts';
import type { Candidate } from './discovery/candidates.ts';
import type { TagScopes } from './discovery/genre.ts';
import { artistVariants, normalizeName } from './discovery/normalize.ts';
import { logger } from './log.ts';

const log = logger('ai-scout');

/** Changing the instructions below changes this, so earlier scores are not reused. */
export const PROMPT_VERSION = 3;
/** Weeks a score is reused before the artist is researched again. */
export const CACHE_WEEKS = 8;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RESUMES = 5;
const MAX_TOKENS = 32_000;
/** Scores run from 1 to 10; an artist scored below this is left out. */
export const MIN_SCORE = 4;
/** The place an unscored new artist takes among scored ones: the middle of the scale. */
const UNSCORED = 5.5;
/** All-time top artists with fewer listens than this in the last year count as dropped. */
export const DROPPED_BELOW = 5;
const TRACKS_PER_ARTIST = 3;
const TAGS_PER_ARTIST = 6;

export interface AiScoutSettings {
  model: string;
  webSearch: boolean;
  maxSearches: number;
  effort: Effort;
  /** New artists researched per refresh at most; the rest wait for a later refresh. */
  maxArtists: number;
}

export interface ArtistCount {
  name: string;
  listens: number;
}

export interface TasteProfile {
  last90Days: ArtistCount[];
  last365Days: ArtistCount[];
  allTime: ArtistCount[];
  genres: string[];
  dropped: ArtistCount[];
}

/** A new artist among the candidates, as the request describes it. */
export interface ScoutArtist {
  /** The cache key: `m:` and the artist MBID, else `n:` and the normalized name. */
  key: string;
  name: string;
  tracks: string[];
  lanes: string[];
  /** The listener's artists that led to it (the Deezer lanes' seeds). */
  via: string[];
  tags: string[];
}

export interface ArtistScore {
  score: number;
  reason: string;
  confidence: 'high' | 'medium' | 'low';
  cached: boolean;
}

const INSTRUCTIONS = `You scout new artists for one listener. A weekly discovery service found the artists below through their listening; they have never played any of them. Judge, for each, how much they are likely to enjoy them, so the most promising come first in their playlists and poor fits are left out.

Their taste profile follows: their most played artists lately and over all time with play counts, their top genres, and artists they played a lot and have dropped. Weigh what they play now above what they dropped.

Use what you know about each artist. Do not guess at an artist you cannot place: if your confidence in a score would be low, search the web first (what they sound like, who they resemble, anything new about them), then score. Well-known artists need no search.

Score each artist from 1 (they will not like it) to 10 (a near certain favourite), and give a reason of one short sentence a listener would find interesting: what they sound like, which of their artists they resemble, or why now. Give your confidence.

Finish by calling submit_scores exactly once, with one entry for every artist id.`;

/** The taste profile as plain text, for the cached system prompt. */
export function describeTaste(profile: TasteProfile): string {
  const list = (entries: ArtistCount[]) =>
    entries.map((entry) => `${entry.name} (${entry.listens})`).join(', ') || 'none';
  const lines = [
    `Most played, last 90 days: ${list(profile.last90Days)}`,
    `Most played, last 365 days: ${list(profile.last365Days)}`,
    `Most played, all time: ${list(profile.allTime)}`,
  ];
  if (profile.genres.length > 0) {
    lines.push(`Top genres: ${profile.genres.join(', ')}`);
  }
  lines.push(
    `Played a lot once, now fewer than ${DROPPED_BELOW} plays a year (all-time plays): ${list(profile.dropped)}`,
  );
  return lines.join('\n');
}

/** The cache key of an artist: its MBID, else its normalized name. */
export function artistKey(name: string, mbid: string | null | undefined): string {
  return mbid ? `m:${mbid}` : `n:${normalizeName(name)}`;
}

/** The lead artist's normalized name, which the candidate order and the scores share. */
export function leadArtist(name: string): string {
  const variants = artistVariants(name);
  return variants[variants.length - 1] ?? '';
}

function tagNames(tags: TagScopes | undefined): string[] {
  return [...(tags?.artist ?? []), ...(tags?.release_group ?? []), ...(tags?.recording ?? [])]
    .filter((tag) => tag.genre_mbid)
    .sort((a, b) => b.count - a.count)
    .map((tag) => tag.tag);
}

/**
 * The new artists among the candidates, in candidate order: those whose name in no credit
 * form is known to the listener (`isKnown`). Each with a few of its tracks, its tags, lanes
 * and seeds.
 */
export function newArtists(
  candidates: Candidate[],
  isKnown: (name: string) => boolean,
): ScoutArtist[] {
  const byLead = new Map<string, ScoutArtist & { tagSet: Set<string> }>();
  for (const candidate of candidates) {
    const lead = leadArtist(candidate.artist);
    if (!lead || isKnown(candidate.artist)) {
      continue;
    }
    let entry = byLead.get(lead);
    if (!entry) {
      entry = {
        key: artistKey(candidate.artist, candidate.artistMbid),
        name: candidate.artist,
        tracks: [],
        lanes: [],
        via: [],
        tags: [],
        tagSet: new Set(),
      };
      byLead.set(lead, entry);
    }
    if (entry.tracks.length < TRACKS_PER_ARTIST) {
      entry.tracks.push(candidate.title);
    }
    if (!entry.lanes.includes(candidate.source)) {
      entry.lanes.push(candidate.source);
    }
    if (candidate.via && !entry.via.includes(candidate.via)) {
      entry.via.push(candidate.via);
    }
    for (const tag of tagNames(candidate.tags)) {
      if (entry.tagSet.size < TAGS_PER_ARTIST) {
        entry.tagSet.add(tag);
      }
    }
  }
  return [...byLead.values()].map(({ tagSet, ...entry }) => ({ ...entry, tags: [...tagSet] }));
}

/** The tool Claude submits its scores with; strict, so its input follows the schema. */
export function scoreTool(): Anthropic.Tool {
  return {
    name: 'submit_scores',
    description:
      'Submit the scores. Call it once, at the end, with one entry for every artist id. "score" is a whole number from 1 to 10.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        scores: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              score: { type: 'integer' },
              reason: { type: 'string' },
              confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            },
            required: ['id', 'score', 'reason', 'confidence'],
            additionalProperties: false,
          },
        },
      },
      required: ['scores'],
      additionalProperties: false,
    },
  };
}

interface RawScore {
  id: string;
  score: number;
  reason: string;
  confidence: ArtistScore['confidence'];
}

/** The well-formed scores in a `submit_scores` input that name an artist of the request. */
export function readScores(input: unknown, ids: Set<string>): RawScore[] {
  const list = (input as { scores?: unknown } | null)?.scores;
  if (!Array.isArray(list)) {
    return [];
  }
  const out: RawScore[] = [];
  for (const item of list) {
    const record = (item ?? {}) as Record<string, unknown>;
    const confidence = ['high', 'medium', 'low'].find(
      (value) =>
        typeof record.confidence === 'string' && record.confidence.trim().toLowerCase() === value,
    ) as RawScore['confidence'] | undefined;
    const score = Number(record.score);
    if (
      typeof record.id !== 'string' ||
      !ids.has(record.id) ||
      !Number.isFinite(score) ||
      !confidence ||
      typeof record.reason !== 'string'
    ) {
      continue;
    }
    out.push({
      id: record.id,
      score: Math.min(10, Math.max(1, Math.round(score))),
      reason: record.reason.trim(),
      confidence,
    });
  }
  return out;
}

/**
 * The candidates with the scores applied: an artist scored below `MIN_SCORE` is left out, and
 * the places new artists hold in the order are refilled with them best score first (an
 * unscored one counts as the middle of the scale), so known artists keep their places.
 */
export function applyScores(
  candidates: Candidate[],
  isKnown: (name: string) => boolean,
  scores: Map<string, ArtistScore>,
): { candidates: Candidate[]; leftOut: number } {
  const scoreOf = (candidate: Candidate) => scores.get(leadArtist(candidate.artist))?.score;
  const kept = candidates.filter((candidate) => {
    const score = isKnown(candidate.artist) ? undefined : scoreOf(candidate);
    return score === undefined || score >= MIN_SCORE;
  });
  const isNew = (candidate: Candidate) => !isKnown(candidate.artist);
  const fresh = kept
    .filter(isNew)
    .map((candidate, index) => ({ candidate, index, score: scoreOf(candidate) ?? UNSCORED }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.candidate);
  let next = 0;
  return {
    candidates: kept.map((candidate) =>
      isNew(candidate) ? (fresh[next++] as Candidate) : candidate,
    ),
    leftOut: candidates.length - kept.length,
  };
}

interface Answer {
  scores: RawScore[];
  problem: string | null;
}

export class AiScout {
  private readonly db: Db;
  private readonly client: ReviewClient;
  private readonly settings: AiScoutSettings;
  private readonly now: () => number;
  /** Counts for the refresh stats: artists sent, scores reused, and the outcome. */
  stats = { newArtists: 0, sent: 0, cached: 0, received: 0, problem: null as string | null };

  constructor(db: Db, client: ReviewClient, settings: AiScoutSettings, now = () => Date.now()) {
    this.db = db;
    this.client = client;
    this.settings = settings;
    this.now = now;
  }

  /**
   * Scores by lead artist name for the new artists: cached ones, then one request for up to
   * `maxArtists` of the rest, in candidate order. Never throws.
   */
  async scout(artists: ScoutArtist[], profile: TasteProfile): Promise<Map<string, ArtistScore>> {
    this.stats = { newArtists: artists.length, sent: 0, cached: 0, received: 0, problem: null };
    const out = new Map<string, ArtistScore>();
    const toSend: ScoutArtist[] = [];
    for (const artist of artists) {
      const cached = this.cached(artist.key);
      if (cached) {
        out.set(leadArtist(artist.name), { ...cached, cached: true });
        this.stats.cached += 1;
      } else if (toSend.length < this.settings.maxArtists) {
        toSend.push(artist);
      }
    }
    if (toSend.length === 0) {
      return out;
    }
    const ids = new Map(toSend.map((artist, index) => [`a${index + 1}`, artist]));
    this.stats.sent = toSend.length;
    let answer: Answer;
    try {
      answer = await this.ask(describeTaste(profile), ids);
    } catch (error) {
      answer = { scores: [], problem: describeError(error) };
    }
    if (answer.problem) {
      this.stats.problem = answer.problem;
      log.warn(`AI scout: ${answer.problem}; those artists keep their place in the rules' order`);
    }
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO ai_artist_scores (key, model, prompt, score, reason, confidence, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const raw of answer.scores) {
      const artist = ids.get(raw.id);
      if (!artist) {
        continue;
      }
      insert.run(
        artist.key,
        this.settings.model,
        PROMPT_VERSION,
        raw.score,
        raw.reason,
        raw.confidence,
        this.now(),
      );
      out.set(leadArtist(artist.name), {
        score: raw.score,
        reason: raw.reason,
        confidence: raw.confidence,
        cached: false,
      });
      this.stats.received += 1;
    }
    return out;
  }

  private cached(key: string): Omit<ArtistScore, 'cached'> | null {
    const row = this.db
      .prepare(
        `SELECT score, reason, confidence FROM ai_artist_scores
         WHERE key = ? AND model = ? AND prompt = ? AND created_at >= ?`,
      )
      .get(key, this.settings.model, PROMPT_VERSION, this.now() - CACHE_WEEKS * WEEK_MS) as
      { score: number; reason: string; confidence: ArtistScore['confidence'] } | undefined;
    return row ? { score: row.score, reason: row.reason, confidence: row.confidence } : null;
  }

  private async ask(taste: string, ids: Map<string, ScoutArtist>): Promise<Answer> {
    const { model, webSearch, maxSearches, effort } = this.settings;
    const lines = [...ids].map(([id, artist]) =>
      JSON.stringify({
        id,
        artist: artist.name,
        tracks: artist.tracks,
        tags: artist.tags.length > 0 ? artist.tags : null,
        found_by: artist.lanes,
        led_to_by: artist.via.length > 0 ? artist.via : null,
      }),
    );
    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: `Artists to scout, one JSON object per line:\n${lines.join('\n')}` },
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
      scoreTool(),
    ];
    let container: string | null = null;
    for (let resumes = 0; ; resumes += 1) {
      const response = await this.client.messages
        .stream(
          {
            model,
            max_tokens: MAX_TOKENS,
            system: [
              {
                type: 'text',
                text: `${INSTRUCTIONS}\n\nThe listener's taste:\n${taste}`,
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
      log.info('AI scout response', {
        stop: response.stop_reason,
        input: response.usage.input_tokens,
        cacheRead: response.usage.cache_read_input_tokens ?? 0,
        cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
        output: response.usage.output_tokens,
        searches: response.usage.server_tool_use?.web_search_requests ?? 0,
      });
      if (response.stop_reason === 'pause_turn') {
        if (resumes >= MAX_RESUMES) {
          return { scores: [], problem: `the turn was still paused after ${MAX_RESUMES} resumes` };
        }
        messages.push({ role: 'assistant', content: response.content });
        continue;
      }
      if (response.stop_reason === 'refusal') {
        return { scores: [], problem: 'the model declined the request' };
      }
      if (response.stop_reason === 'max_tokens') {
        return { scores: [], problem: 'the answer was cut off at the token limit' };
      }
      const call = response.content.find(
        (block): block is Anthropic.ToolUseBlock =>
          block.type === 'tool_use' && block.name === 'submit_scores',
      );
      if (!call) {
        return { scores: [], problem: 'the answer had no submit_scores call' };
      }
      const scores = readScores(call.input, new Set(ids.keys()));
      const missing = ids.size - scores.length;
      return {
        scores,
        problem:
          scores.length === 0
            ? 'the submitted scores were malformed'
            : missing > 0
              ? `${missing} of ${ids.size} artists had no usable score`
              : null,
      };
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
