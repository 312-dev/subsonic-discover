/**
 * Hook delivery: events become rows in a SQLite outbox, and a worker posts them.
 *
 * `emit` only writes the outbox and returns, so a Subsonic `star` answers immediately whether
 * or not the receiving server is up. The worker sends due deliveries, retries failures with
 * exponential backoff (30 s doubling, capped at one hour) up to `SD_HOOK_MAX_ATTEMPTS`, and
 * marks permanent failures (most 4xx answers, and 422 from the wishlist preset) as failed
 * without retrying. Header values are expanded from the environment at send time, so secrets
 * are never written to the outbox.
 */
import { createHmac } from 'node:crypto';

import { expandEnv, type HookConfig, type HookEvent } from '../config.ts';
import type { Db } from '../db.ts';
import { request } from '../http.ts';
import { logger } from '../log.ts';
import { renderTemplate, type TemplateVars } from './template.ts';

const log = logger('hooks');

const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
/** Failed deliveries kept for inspection. */
const MAX_FAILED = 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const POLL_MS = 5000;

export interface TrackInfo {
  id: string;
  artist: string;
  title: string;
  album: string | null;
  isrc: string | null;
  musicbrainz_id: string | null;
  apple_url: string | null;
  apple_track_id: string | null;
  genre: string | null;
  playlist: string | null;
}

export interface HookEventData {
  event: HookEvent;
  /** Epoch seconds. */
  timestamp: number;
  user: string | null;
  track?: TrackInfo;
  rating?: number;
  refresh?: { songCount: number; playlists: Array<{ name: string; count: number }> };
}

export interface Delivery {
  id: number;
  hook: string;
  event: string;
  body: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  next_attempt_at: number;
  last_status: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export type Outcome = 'delivered' | 'retry' | 'permanent';

/**
 * How a response status is treated. The wishlist preset documents 200 and 201 as success
 * (an unwant answers 200 whether or not the song was listed) and 400 and 422 (a body or a
 * song it cannot use) as permanent; 408, 429 and 5xx are worth retrying.
 */
export function classify(status: number, preset: HookConfig['preset']): Outcome {
  if (preset === 'navidrome-wishlist') {
    if (status === 200 || status === 201) {
      return 'delivered';
    }
  } else if (status >= 200 && status < 300) {
    return 'delivered';
  }
  if (status === 408 || status === 429 || status >= 500) {
    return 'retry';
  }
  return 'permanent';
}

export function backoffMs(attempts: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

export function templateVars(data: HookEventData): TemplateVars {
  return {
    event: data.event,
    timestamp: data.timestamp,
    user: data.user,
    rating: data.rating ?? null,
    song_id: data.track?.id ?? null,
    artist: data.track?.artist ?? null,
    title: data.track?.title ?? null,
    album: data.track?.album ?? null,
    isrc: data.track?.isrc ?? null,
    musicbrainz_id: data.track?.musicbrainz_id ?? null,
    apple_url: data.track?.apple_url ?? null,
    apple_track_id: data.track?.apple_track_id ?? null,
    genre: data.track?.genre ?? null,
    playlist: data.track?.playlist ?? null,
  };
}

/** The request body a hook sends for an event. */
export function hookBody(hook: HookConfig, data: HookEventData): unknown {
  if (hook.body !== undefined) {
    return renderTemplate(hook.body, templateVars(data));
  }
  if (hook.preset === 'navidrome-wishlist') {
    const song = { artist: data.track?.artist ?? null, title: data.track?.title ?? null };
    return data.event === 'track.unstarred' ? song : { ...song, heard_at: data.timestamp };
  }
  return data;
}

/**
 * The URL a hook posts to. The wishlist preset takes the server's base URL: a star puts the
 * song on the want list (`/api/want`), an unstar takes it back off (`/api/unwant`).
 */
export function hookUrl(hook: HookConfig, event: string): string {
  if (hook.preset === 'navidrome-wishlist') {
    const route = event === 'track.unstarred' ? 'unwant' : 'want';
    return `${hook.url.replace(/\/+$/, '')}/api/${route}`;
  }
  return hook.url;
}

export function signBody(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

export class HookDispatcher {
  private readonly db: Db;
  private readonly hooks: HookConfig[];
  private readonly maxAttempts: number;
  private readonly env: NodeJS.ProcessEnv;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private inFlight: Promise<unknown> | null = null;
  private readonly retentionMs: number;
  private readonly maxFailed: number;
  private prunedAt = 0;

  constructor(
    db: Db,
    hooks: HookConfig[],
    options: {
      maxAttempts: number;
      env?: NodeJS.ProcessEnv;
      /** Days a delivered row is kept. */
      retentionDays?: number;
      /** Most failed rows kept; the oldest go first. */
      maxFailed?: number;
    },
  ) {
    this.db = db;
    this.hooks = hooks;
    this.maxAttempts = options.maxAttempts;
    this.env = options.env ?? process.env;
    this.retentionMs = (options.retentionDays ?? 30) * 24 * 60 * 60 * 1000;
    this.maxFailed = options.maxFailed ?? MAX_FAILED;
  }

  /**
   * Deletes delivered rows older than the retention period and all but the newest failed
   * rows. Pending rows are never pruned. The worker runs this about once an hour.
   */
  prune(now = Date.now()): void {
    this.prunedAt = now;
    this.db
      .prepare("DELETE FROM deliveries WHERE status = 'delivered' AND updated_at < ?")
      .run(now - this.retentionMs);
    this.db
      .prepare(
        `DELETE FROM deliveries WHERE status = 'failed' AND id NOT IN
           (SELECT id FROM deliveries WHERE status = 'failed' ORDER BY updated_at DESC, id DESC LIMIT ?)`,
      )
      .run(this.maxFailed);
  }

  get configured(): number {
    return this.hooks.length;
  }

  /** Queues a delivery for every hook subscribed to the event. Never throws. */
  emit(data: HookEventData): number {
    let queued = 0;
    for (const hook of this.hooks) {
      if (!hook.events.includes(data.event)) {
        continue;
      }
      if (data.event.startsWith('track.') && !data.track) {
        continue;
      }
      try {
        const body = JSON.stringify(hookBody(hook, data));
        const now = Date.now();
        this.db
          .prepare(
            `INSERT INTO deliveries (hook, event, body, status, attempts, next_attempt_at, created_at, updated_at)
             VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
          )
          .run(hook.name, data.event, body, now, now, now);
        queued += 1;
      } catch (error) {
        log.error('could not queue hook delivery', { hook: hook.name, event: data.event, error });
      }
    }
    if (queued > 0) {
      this.kick();
    }
    return queued;
  }

  /** Starts the background worker. */
  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.inFlight;
  }

  private kick(): void {
    if (!this.stopped && this.timer !== null) {
      this.schedule(0);
    }
  }

  private schedule(ms: number): void {
    if (this.stopped) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (Date.now() - this.prunedAt > PRUNE_EVERY_MS) {
        try {
          this.prune();
        } catch (error) {
          log.warn('could not prune hook deliveries', { error });
        }
      }
      this.inFlight = this.runDue().finally(() => {
        this.inFlight = null;
        this.schedule(POLL_MS);
      });
    }, ms);
    this.timer.unref();
  }

  /** Sends every delivery that is due now. Exposed for tests and the CLI. */
  async runDue(now = Date.now()): Promise<number> {
    if (this.running) {
      return 0;
    }
    this.running = true;
    let sent = 0;
    try {
      const due = this.db
        .prepare(
          "SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT 20",
        )
        .all(now) as unknown as Delivery[];
      for (const delivery of due) {
        await this.deliver(delivery);
        sent += 1;
      }
    } finally {
      this.running = false;
    }
    return sent;
  }

  private update(id: number, fields: Partial<Delivery>): void {
    const keys = Object.keys(fields);
    const sql = `UPDATE deliveries SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`;
    this.db
      .prepare(sql)
      .run(...(Object.values(fields) as Array<string | number | null>), Date.now(), id);
  }

  private async deliver(delivery: Delivery): Promise<void> {
    const hook = this.hooks.find((candidate) => candidate.name === delivery.hook);
    if (!hook) {
      this.update(delivery.id, { status: 'failed', last_error: 'hook is no longer configured' });
      return;
    }
    const attempts = delivery.attempts + 1;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    let status: number | null = null;
    let outcome: Outcome;
    let error: string | null = null;
    try {
      for (const [name, value] of Object.entries(hook.headers)) {
        headers[name] = expandEnv(value, this.env, `hook "${hook.name}" header ${name}`);
      }
      if (hook.secretEnv) {
        const secret = this.env[hook.secretEnv];
        if (secret) {
          headers['X-SD-Signature'] = signBody(secret, delivery.body);
        }
      }
      headers['X-SD-Event'] = delivery.event;
      headers['X-SD-Delivery'] = String(delivery.id);
      const response = await request(hookUrl(hook, delivery.event), {
        method: hook.method,
        headers,
        body: hook.method === 'GET' || hook.method === 'HEAD' ? undefined : delivery.body,
        timeoutMs: hook.timeoutMs,
      });
      status = response.status;
      await response.body?.cancel();
      outcome = classify(response.status, hook.preset);
      if (outcome !== 'delivered') {
        error = `HTTP ${response.status}`;
      }
    } catch (caught) {
      outcome = 'retry';
      error = (caught as Error).message;
    }

    if (outcome === 'delivered') {
      this.update(delivery.id, {
        status: 'delivered',
        attempts,
        last_status: status,
        last_error: null,
      });
      log.info('hook delivered', { hook: hook.name, event: delivery.event, status });
      return;
    }
    if (outcome === 'permanent' || attempts >= this.maxAttempts) {
      this.update(delivery.id, {
        status: 'failed',
        attempts,
        last_status: status,
        last_error: error,
      });
      log.warn('hook delivery failed permanently', {
        hook: hook.name,
        event: delivery.event,
        status,
        error,
        attempts,
      });
      return;
    }
    const next = Date.now() + backoffMs(attempts);
    this.update(delivery.id, {
      attempts,
      next_attempt_at: next,
      last_status: status,
      last_error: error,
    });
    log.warn('hook delivery failed, will retry', {
      hook: hook.name,
      event: delivery.event,
      status,
      error,
      attempts,
      retryInSeconds: Math.round((next - Date.now()) / 1000),
    });
  }

  list(options: { status?: string; limit?: number } = {}): Delivery[] {
    const limit = options.limit ?? 50;
    if (options.status) {
      return this.db
        .prepare('SELECT * FROM deliveries WHERE status = ? ORDER BY id DESC LIMIT ?')
        .all(options.status, limit) as unknown as Delivery[];
    }
    return this.db
      .prepare('SELECT * FROM deliveries ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as Delivery[];
  }

  counts(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status')
      .all() as Array<{
      status: string;
      n: number;
    }>;
    return Object.fromEntries(rows.map((row) => [row.status, row.n]));
  }
}

export function listDeliveries(
  db: Db,
  options: { status?: string; limit?: number } = {},
): Delivery[] {
  return new HookDispatcher(db, [], { maxAttempts: 1 }).list(options);
}
