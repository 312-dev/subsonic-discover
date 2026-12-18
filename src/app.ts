/**
 * The HTTP server: Subsonic API under `/rest`, operations under `/healthz` and `/admin`, and
 * the background pieces (refresh scheduler, hook worker) wired together.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';

import { Catalog, getTrackById, getTrackForCover, latestCycle } from './catalog/store.ts';
import type { Config } from './config.ts';
import { openDb, type Db } from './db.ts';
import { HookDispatcher } from './hooks/dispatcher.ts';
import { logger, redactUrl } from './log.ts';
import {
  createServices,
  heldLock,
  isRetryable,
  lastScheduleRun,
  RefreshBusyError,
  RefreshJob,
  type Services,
} from './refresh.ts';
import {
  Backoff,
  formatSchedule,
  nextRun,
  previousRun,
  REFRESH_RETRY_MS,
  Scheduler,
  ScheduleSet,
  scheduleKey,
  WALK_RETRY_MS,
} from './scheduler.ts';
import type { ReviewClient } from './ai-review.ts';
import { scheduleGroups, scheduleOfPlaylist, type RefreshScope } from './discovery/schedules.ts';
import { removeOwned } from './owned-sweep.ts';
import { buildLibraryIndex } from './sources/library.ts';
import { readListenState } from './sources/listen-index.ts';
import { SubsonicClient } from './sources/subsonic-client.ts';
import {
  handlers,
  openSubsonicExtensions,
  PREVIEW_SECONDS,
  type ApiContext,
} from './subsonic/api.ts';
import { authenticate, safeEqual } from './subsonic/auth.ts';
import { TemplateStore } from './covers/templates.ts';
import { CoverService } from './subsonic/cover.ts';
import { Params } from './subsonic/params.ts';
import {
  ErrorCode,
  errorBody,
  formatOf,
  okBody,
  SubsonicApiError,
  type Format,
} from './subsonic/response.ts';
import { relayStream } from './subsonic/stream.ts';
import { upstreamHosts } from './upstream.ts';
import { bankStock, runReplenish } from './bank/replenish.ts';
import { VERSION } from './version.ts';
import type { WalkOptions } from './sources/listen-index.ts';

const log = logger('http');

/** Form-encoded Subsonic parameters are small; anything larger is refused with 413. */
const MAX_BODY_BYTES = 64 * 1024;
/** How long after another process's lock expires a blocked refresh tries again. */
const LOCK_GRACE_MS = 1000;

class BodyTooLargeError extends Error {}

export interface App {
  server: Server;
  db: Db;
  catalog: Catalog;
  hooks: HookDispatcher;
  refresh: RefreshJob;
  services: Services;
  scheduler: ScheduleSet;
  /** Starts a refresh; a failure from an outage schedules a retry. Settles when it ends. */
  startRefresh(reason: string): Promise<void>;
  /** Reads the library now and removes bought tracks from the playlists; returns their ids. */
  sweepOwned(): Promise<string[]>;
  /** The body of /admin/status. */
  status(): ReturnType<typeof statusOf>;
  listen(): Promise<number>;
  close(): Promise<void>;
}

export interface AppOptions {
  /** Starts the scheduler and the first-run refresh. Tests turn this off. */
  background?: boolean;
  walkOptions?: WalkOptions;
  db?: Db;
  /** Delays between refresh retries after an outage (default `REFRESH_RETRY_MS`). */
  retryDelaysMs?: number[];
  /** Delays before resuming a failed history walk (default `WALK_RETRY_MS`). */
  walkRetryDelaysMs?: number[];
  /** The clock for play timing; tests replace it. */
  now?: () => number;
  /** The AI review's client; the Anthropic SDK's when not given. Tests pass a fake. */
  reviewClient?: ReviewClient;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Stop collecting; the caller answers 413 and closes the connection.
        req.off('data', onData);
        reject(new BodyTooLargeError('request body too large'));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
): void {
  res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value, null, 2));
}

const iso = (at: number): string | null => (at > 0 ? new Date(at).toISOString() : null);

/** A playlist's next reset on its schedule. */
function nextReset(id: string, config: Config): string {
  const schedule = scheduleOfPlaylist(id, config);
  return nextRun(new Date(), schedule.day, schedule.hour).toISOString();
}

function statusOf(parts: {
  db: Db;
  config: Config;
  catalog: Catalog;
  refresh: RefreshJob;
  scheduler: ScheduleSet;
  hooks: HookDispatcher;
  retry: Backoff;
  walkRetry: Backoff;
}) {
  const { db, config, catalog, refresh, scheduler, hooks, retry, walkRetry } = parts;
  const cycle = catalog.cycle;
  const listen = config.listenbrainzUser ? readListenState(db, config.listenbrainzUser) : null;
  const lastFailed = db
    .prepare(
      "SELECT finished_at, error FROM cycles WHERE status = 'failed' ORDER BY id DESC LIMIT 1",
    )
    .get() as { finished_at: number; error: string } | undefined;
  const pending = (backoff: Backoff) =>
    backoff.at
      ? { at: backoff.at.toISOString(), attempt: backoff.attempt, lastError: backoff.lastError }
      : null;
  return {
    version: VERSION,
    songCount: catalog.songCount,
    refresh: {
      running: refresh.running,
      phase: refresh.phase,
      nextScheduled: scheduler.next?.toISOString() ?? null,
      /** Each schedule in use, its playlists' next reset and when it last ran. */
      schedules: scheduler.schedules.map((schedule) => ({
        schedule: formatSchedule(schedule),
        key: scheduleKey(schedule),
        next: nextRun(new Date(), schedule.day, schedule.hour).toISOString(),
        lastRun: iso(lastScheduleRun(db, scheduleKey(schedule))),
      })),
      lastCommitted: cycle ? new Date(cycle.finishedAt).toISOString() : null,
      lastFailure: lastFailed
        ? { at: new Date(lastFailed.finished_at).toISOString(), error: lastFailed.error }
        : null,
      /** A retry waiting after a refresh that failed because its sources failed. */
      retry: pending(retry),
      /** A history walk waiting to resume after it failed during a refresh. */
      walkResume: pending(walkRetry),
    },
    playlists: catalog.playlists.map((playlist) => ({
      id: playlist.id,
      name: playlist.name,
      songs: playlist.trackIds.length,
      /** When it was last rebuilt and when it next resets, on its own schedule. */
      lastReset: iso(playlist.builtAt ?? cycle?.finishedAt ?? 0),
      nextReset: nextReset(playlist.id, config),
      /** Where its tracks came from: pool, personal, tag radio, new releases. */
      from: cycle?.stats?.provenance?.[playlist.name] ?? null,
      /** Distinct artists it was filled from, per era, against its target (genre playlists). */
      stock: cycle?.stats?.depth?.[playlist.name] ?? null,
    })),
    lastRefresh: cycle?.stats ?? null,
    /** The candidate bank per bucket: artists in stock, the target and weeks of cover. */
    bank: config.bank.enabled ? bankStock(db, config) : null,
    history: listen,
    hooks: { configured: hooks.configured, deliveries: hooks.counts() },
  };
}

/**
 * Extra fields on a request's log line: which cover a client asked for and how large, so
 * missing covers can be traced, and which song a scrobble names and whether it is a play
 * (`submission=true`) or a now-playing report, so play reports can be timed.
 */
function detailOf(
  method: string,
  get: (name: string) => string | undefined,
): Record<string, string | undefined> {
  if (method === 'getCoverArt') {
    return { id: get('id'), size: get('size') ?? 'default' };
  }
  if (method === 'scrobble') {
    return { id: get('id'), submission: get('submission') ?? 'true' };
  }
  return {};
}

export function createApp(config: Config, options: AppOptions = {}): App {
  const db = options.db ?? openDb(config.dataDir);
  const catalog = new Catalog(db);
  catalog.reload();
  const hooks = new HookDispatcher(db, config.hooks, {
    maxAttempts: config.hookMaxAttempts,
    retentionDays: config.hookRetentionDays,
  });
  const services = createServices(db, config);
  const refresh = new RefreshJob({
    db,
    config,
    catalog,
    hooks,
    services,
    walkOptions: options.walkOptions,
    ...(options.reviewClient ? { reviewClient: options.reviewClient } : {}),
  });
  if (!config.historyWalk && config.genrePlaylists.some((spec) => spec.kind === 'newReleases')) {
    logger('refresh').warn(
      'SD_HISTORY_WALK is off, so the New Releases playlist cannot count recent listens and picks by all-time listens only',
    );
  }
  const hosts = upstreamHosts(config);
  const covers = new CoverService({
    cacheDir: path.join(config.dataDir, 'cache', 'covers'),
    cacheMb: config.coverCacheMb,
    badge: config.badge,
    badgePosition: config.badgePosition,
    previewSeconds: PREVIEW_SECONDS,
    db,
    hosts,
    covers: config.covers,
    templates: new TemplateStore(path.join(config.dataDir, 'templates')),
  });

  const retryTask = () => void startRefresh('retry', retryScope);
  // A retry that would land after the next scheduled run of the playlists that failed is
  // left to that run; a run of another schedule does not rebuild them.
  const retryLimit = (): Date | null => {
    const keys = keysOf(retryScope);
    const nexts = scheduleGroups(config)
      .filter((schedule) => keys.includes(scheduleKey(schedule)))
      .map((schedule) => nextRun(new Date(), schedule.day, schedule.hour).getTime());
    return nexts.length > 0 ? new Date(Math.max(...nexts)) : scheduler.next;
  };
  const retry = new Backoff(options.retryDelaysMs ?? REFRESH_RETRY_MS, retryTask, retryLimit);
  const walkRetry = new Backoff(options.walkRetryDelaysMs ?? WALK_RETRY_MS, () => {
    refresh.resumeWalk().then(
      (done) => {
        if (done) {
          walkRetry.succeeded();
        } else {
          walkRetry.failed('a refresh held the lock');
        }
      },
      (error: unknown) => {
        const at = walkRetry.failed((error as Error).message);
        log.warn(
          `history walk failed again; it resumes ${at ? `at ${at.toISOString()}` : 'with the next refresh'}`,
          { error },
        );
      },
    );
  });

  const afterRun = () => {
    if (!refresh.walkFailed) {
      walkRetry.succeeded();
      return;
    }
    const at = walkRetry.failed('the history walk failed during the refresh');
    if (at) {
      log.info(`history walk resume scheduled for ${at.toISOString()}`);
    }
  };

  /** The scope of the refresh a retry repeats: the last one that failed. */
  let retryScope: RefreshScope = { kind: 'all' };
  const startRefresh = (reason: string, scope: RefreshScope = { kind: 'all' }): Promise<void> =>
    refresh.start(reason, scope).then(
      () => {
        if (retry.attempt > 0) {
          log.info('refresh succeeded after an earlier failure; retries stopped');
        }
        retry.succeeded();
        afterRun();
      },
      (error: unknown) => {
        if (error instanceof RefreshBusyError) {
          const at = waitForLock(reason, error.until, scope);
          log.info(`refresh waits for another process's lock; trying again at ${at.toISOString()}`);
          return;
        }
        afterRun();
        if (!isRetryable(error)) {
          retry.succeeded();
          return;
        }
        retryScope = scope;
        const at = retry.failed((error as Error).message);
        if (at) {
          log.warn(
            `refresh will be retried at ${at.toISOString()} (retry ${retry.attempt}) because the sources failed`,
          );
        } else {
          log.warn(
            `refresh failed; the next scheduled run of these playlists (${retryLimit()?.toISOString()}) will try again`,
          );
        }
      },
    );
  /** The schedule keys a scope rebuilds in full; for named playlists, none. */
  const keysOf = (scope: RefreshScope): string[] =>
    scope.kind === 'all'
      ? scheduleGroups(config).map(scheduleKey)
      : scope.kind === 'schedules'
        ? scope.keys
        : [];
  /**
   * A refresh blocked by another process's lock runs again once that lock expires. A holder
   * that is still working renews its lock, and the attempt then waits again. If the holder
   * rebuilt the same schedules meanwhile, the attempt is dropped.
   */
  let lockTimer: NodeJS.Timeout | null = null;
  const waitForLock = (reason: string, until: number, scope: RefreshScope): Date => {
    const blockedAt = Date.now();
    const at = new Date(Math.max(until, blockedAt) + LOCK_GRACE_MS);
    if (lockTimer) {
      clearTimeout(lockTimer);
    }
    lockTimer = setTimeout(() => {
      lockTimer = null;
      const keys = keysOf(scope);
      const done =
        keys.length > 0
          ? keys.every((key) => lastScheduleRun(db, key) >= blockedAt)
          : (latestCycle(db)?.finishedAt ?? 0) >= blockedAt;
      if (done) {
        log.info('refresh not needed: another process rebuilt the same playlists meanwhile');
        catalog.reload();
        return;
      }
      void startRefresh(reason, scope);
    }, at.getTime() - Date.now());
    lockTimer.unref();
    return at;
  };
  const scheduler = new ScheduleSet(scheduleGroups(config), (schedule) => {
    void startRefresh('schedule', { kind: 'schedules', keys: [scheduleKey(schedule)] });
  });

  /**
   * Decides whether to refresh at start, acts on it, and returns the decision for the log.
   * Each schedule is checked on its own: one whose last run is older than its most recent
   * scheduled time was missed, and only the missed schedules' playlists are rebuilt.
   */
  const startupRefresh = (): string => {
    const next = scheduler.next?.toISOString() ?? 'not scheduled';
    const now = new Date((options.now ?? Date.now)());
    const missed = scheduleGroups(config).filter(
      (schedule) =>
        lastScheduleRun(db, scheduleKey(schedule)) <
        previousRun(now, schedule.day, schedule.hour).getTime(),
    );
    if (catalog.cycle && missed.length === 0) {
      const last = catalog.cycle.finishedAt;
      return `skipped because the catalog is current (last refresh ${new Date(last).toISOString()}; next ${next})`;
    }
    if (!config.refreshOnStart) {
      return `skipped because SD_REFRESH_ON_START is false (next scheduled refresh ${next})`;
    }
    // Without a ListenBrainz user a refresh builds the fixed playlists alone (see refresh.ts).
    if (!config.listenbrainzUser && !config.genrePlaylists.some((spec) => spec.kind === 'fixed')) {
      return 'skipped because SD_LISTENBRAINZ_USER is not set';
    }
    const scope: RefreshScope = catalog.cycle
      ? { kind: 'schedules', keys: missed.map(scheduleKey) }
      : { kind: 'all' };
    const [reason, why] = catalog.cycle
      ? [
          'missed-schedule',
          `the last scheduled refresh was missed for ${missed.map(formatSchedule).join(', ')}`,
        ]
      : ['first-run', 'no discovery data yet; the first history walk takes several minutes'];
    const lock = heldLock(db);
    if (lock) {
      const at = waitForLock(reason, lock.expiresAt, scope);
      return (
        `scheduled for ${at.toISOString()} because another process holds the refresh lock ` +
        `until ${new Date(lock.expiresAt).toISOString()} (${why}; a container removed ` +
        `mid-refresh leaves its lock behind)`
      );
    }
    void startRefresh(reason, scope);
    return `started (${why})`;
  };

  /**
   * Reads the library and removes tracks bought since the refresh from the playlists. Skipped
   * while a refresh runs (in this process or another), which applies the same filter itself.
   */
  const sweepOwned = async (): Promise<string[]> => {
    const { libraryUrl: url, libraryUser: user, libraryPassword: password } = config;
    if (!url || !user || !password || refresh.running || heldLock(db)) {
      return [];
    }
    const library = await buildLibraryIndex(new SubsonicClient({ url, user, password }));
    catalog.refreshIfStale();
    return removeOwned(db, catalog, library);
  };
  let sweepTimer: NodeJS.Timeout | null = null;
  let bankScheduler: Scheduler | null = null;

  const status = () =>
    statusOf({ db, config, catalog, refresh, scheduler, hooks, retry, walkRetry });

  const adminAllowed = (req: IncomingMessage): boolean => {
    if (!config.adminToken) {
      return false;
    }
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    return safeEqual(token, config.adminToken);
  };

  async function handleAdmin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!config.adminToken) {
      sendJson(res, 404, {
        error: 'admin endpoints are disabled; set SD_ADMIN_TOKEN to enable them',
      });
      return;
    }
    if (!adminAllowed(req)) {
      sendJson(res, 401, { error: 'missing or wrong bearer token' });
      return;
    }
    if (url.pathname === '/admin/status' && req.method === 'GET') {
      sendJson(res, 200, status());
      return;
    }
    if (url.pathname === '/admin/refresh' && req.method === 'POST') {
      if (refresh.running) {
        sendJson(res, 409, { error: 'a refresh is already running', phase: refresh.phase });
        return;
      }
      startRefresh('admin');
      sendJson(res, 202, { started: true });
      return;
    }
    if (url.pathname === '/admin/deliveries' && req.method === 'GET') {
      const statusFilter = url.searchParams.get('status') ?? undefined;
      const limit = Math.min(500, Number(url.searchParams.get('limit') ?? 50) || 50);
      sendJson(res, 200, { deliveries: hooks.list({ status: statusFilter, limit }) });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  }

  async function handleRest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const started = Date.now();
    const values = new URLSearchParams(url.search);
    const method = url.pathname.replace(/^\/rest\//, '').replace(/\.view$/, '');
    let format: Format = formatOf(values.get('f') ?? undefined);
    // One info line per Subsonic call. Credentials are never part of it.
    const entry: {
      user?: string;
      code?: number;
      bytes?: number;
      /** Request details worth logging for some methods (see `detailOf`). */
      detail?: Record<string, string | undefined>;
    } = {};
    res.on('close', () => {
      log.info(method, {
        status: res.statusCode,
        ms: Date.now() - started,
        code: entry.code,
        bytes: entry.bytes,
        user: entry.user,
        // Which cover a client asked for, and how large, so missing covers can be traced.
        ...(entry.detail ?? detailOf(method, (name) => values.get(name) ?? undefined)),
      });
    });
    let bodyRead = req.method !== 'POST';
    const fail = (code: number, message: string, httpStatus = 200) => {
      entry.code = code;
      if (!bodyRead) {
        // The body was never read; closing is cheaper than draining it.
        res.setHeader('Connection', 'close');
      }
      const { body, contentType } = errorBody(code, message, format);
      send(res, httpStatus, contentType, body);
    };
    const credentials = (params: Params) => ({
      u: params.get('u'),
      p: params.get('p'),
      t: params.get('t'),
      s: params.get('s'),
      apiKey: params.get('apiKey'),
    });
    // The OpenSubsonic spec: "Unlike all other APIs getOpenSubsonicExtensions must be publicly
    // accessible", so a client can read the extensions before it logs in. Credentials sent
    // with it, right or wrong, are not checked.
    const open = method === 'getOpenSubsonicExtensions';
    try {
      // Credentials in the query are checked before any body is read.
      let user =
        !open && (values.has('u') || values.has('apiKey'))
          ? authenticate(credentials(new Params(values)), config.users)
          : null;
      if (req.method === 'POST') {
        const type = req.headers['content-type'] ?? '';
        let body: string;
        try {
          body = await readBody(req);
          bodyRead = true;
        } catch (error) {
          if (error instanceof BodyTooLargeError) {
            res.setHeader('Connection', 'close');
            send(res, 413, 'text/plain; charset=utf-8', 'request body too large\n');
            return;
          }
          throw error;
        }
        if (type.includes('application/x-www-form-urlencoded') || (body && !type)) {
          for (const [key, value] of new URLSearchParams(body)) {
            values.append(key, value);
          }
        }
      }
      const params = new Params(values);
      format = formatOf(params.get('f'));
      if (open) {
        const { body, contentType } = okBody(openSubsonicExtensions(), format);
        send(res, 200, contentType, body);
        return;
      }
      user ??= authenticate(credentials(params), config.users);
      entry.user = user.username;
      catalog.refreshIfStale();

      if (method === 'stream') {
        const track = catalog.song(params.require('id')) ?? getTrackById(db, params.require('id'));
        if (!track) {
          fail(ErrorCode.NotFound, 'Song not found', 404);
          return;
        }
        await relayStream(track, req, res, {
          hosts,
          refreshUrl: (stale) => services.resolver.refreshPreviewUrl(stale),
          saveUrl: (stale, fresh) =>
            db.prepare('UPDATE tracks SET preview_url = ? WHERE id = ?').run(fresh, stale.id),
          onBytes: (bytes) => {
            entry.bytes = (entry.bytes ?? 0) + bytes;
          },
        });
        return;
      }
      if (method === 'download') {
        fail(ErrorCode.NotAuthorized, 'Previews are stream-only and cannot be downloaded');
        return;
      }
      entry.detail = detailOf(method, (name) => params.get(name));
      if (method === 'getCoverArt') {
        const image = await covers.cover(
          catalog,
          params.require('id'),
          params.optionalInt('size'),
          (id) => getTrackForCover(db, id),
        );
        if (!image) {
          fail(ErrorCode.NotFound, 'Cover art not found', 404);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': image.length,
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(image);
        return;
      }
      const handler = handlers[method];
      if (!handler) {
        fail(ErrorCode.NotFound, `Method not supported: ${method}`);
        return;
      }
      const ctx: ApiContext = {
        db,
        catalog,
        config,
        hooks,
        lb: services.lb,
        user,
        params,
        now: options.now ?? Date.now,
      };
      const { body, contentType } = okBody(covers.versionCoverIds(catalog, handler(ctx)), format);
      send(res, 200, contentType, body);
    } catch (error) {
      if (error instanceof SubsonicApiError) {
        fail(error.code, error.message);
        return;
      }
      log.error('request failed', { method, error });
      if (!res.headersSent) {
        fail(ErrorCode.Generic, 'Internal error');
      }
    }
  }

  const server = createServer((req, res) => {
    const started = Date.now();
    const requestId = randomUUID().slice(0, 8);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      send(res, 400, 'text/plain', 'bad request');
      return;
    }
    res.on('finish', () => {
      log.debug('request', {
        id: requestId,
        method: req.method,
        path: redactUrl(req.url ?? ''),
        status: res.statusCode,
        ms: Date.now() - started,
      });
    });
    const route = async () => {
      if (url.pathname === '/healthz') {
        sendJson(res, 200, { status: 'ok', version: VERSION, songs: catalog.songCount });
        return;
      }
      if (url.pathname.startsWith('/admin/')) {
        await handleAdmin(req, res, url);
        return;
      }
      if (url.pathname.startsWith('/rest/')) {
        await handleRest(req, res, url);
        return;
      }
      send(
        res,
        404,
        'text/plain; charset=utf-8',
        'subsonic-discover: the Subsonic API is under /rest\n',
      );
    };
    route().catch((error: unknown) => {
      log.error('unhandled request error', { error });
      if (!res.headersSent) {
        send(res, 500, 'text/plain', 'internal error');
      } else {
        res.destroy();
      }
    });
  });
  server.keepAliveTimeout = 65_000;

  return {
    server,
    db,
    catalog,
    hooks,
    refresh,
    services,
    scheduler,
    startRefresh,
    sweepOwned,
    status,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          const address = server.address();
          const port = typeof address === 'object' && address ? address.port : config.port;
          if (options.background ?? true) {
            hooks.start();
            scheduler.start();
            if (config.bank.enabled && config.bank.hour !== null) {
              bankScheduler = new Scheduler('daily', config.bank.hour, () => {
                runReplenish({
                  db,
                  config,
                  services,
                  ...(options.reviewClient ? { reviewClient: options.reviewClient } : {}),
                }).catch((error: unknown) =>
                  log.warn('the daily replenish did not run; the next one tries again', { error }),
                );
              });
              bankScheduler.start();
            }
            if (config.ownedSweepMinutes > 0 && config.libraryUrl) {
              sweepTimer = setInterval(() => {
                sweepOwned().catch((error: unknown) =>
                  log.warn('owned sweep failed; the next refresh filters owned tracks', { error }),
                );
              }, config.ownedSweepMinutes * 60_000);
              sweepTimer.unref();
            }
            log.info(`start-up refresh: ${startupRefresh()}`);
          }
          resolve(port);
        });
      }),
    close: async () => {
      scheduler.stop();
      bankScheduler?.stop();
      if (lockTimer) {
        clearTimeout(lockTimer);
      }
      retry.stop();
      walkRetry.stop();
      if (sweepTimer) {
        clearInterval(sweepTimer);
      }
      await hooks.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 5000).unref();
      });
    },
  };
}
