/**
 * Outbound HTTP helpers: every request carries the project User-Agent and a deadline.
 *
 * `fetch` has no timeout of its own, and a throttled service can accept a request and never
 * answer, so every call here is bounded.
 */
import { USER_AGENT } from './version.ts';

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class HttpError extends Error {
  override name = 'HttpError';
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string) {
    super(`HTTP ${status} from ${new URL(url).host}${new URL(url).pathname}`);
    this.status = status;
    this.url = url;
  }
}

/**
 * A 2xx answer whose body is an HTML page rather than JSON: a bot check ("Verifying your
 * browser") or a maintenance page put in front of the API. These clear by themselves, so
 * callers wait and retry (`retryTimings.pageBackoffMs`); nothing here tries to get past one.
 */
export class UpstreamPageError extends Error {
  override name = 'UpstreamPageError';
  readonly url: string;

  constructor(url: string, status: number, contentType: string) {
    const where = new URL(url);
    super(
      `${where.host}${where.pathname} returned an HTML page instead of JSON (HTTP ${status}, ${contentType || 'no content type'}), likely a temporary bot check or maintenance page`,
    );
    this.url = url;
  }
}

/**
 * Parses a JSON body, or throws `UpstreamPageError` when the upstream sent a page instead. An
 * HTML or XML content type is refused before the body is read (the body is cancelled); a body
 * under another type that starts with `<` is refused after reading. Some APIs label JSON as
 * `text/javascript` (iTunes), so the type alone is not required to say JSON.
 */
export async function readJson<T>(response: Response, url: string): Promise<T> {
  const contentType = response.headers.get('content-type') ?? '';
  if (/html|xml/i.test(contentType)) {
    await response.body?.cancel();
    throw new UpstreamPageError(url, response.status, contentType);
  }
  const text = await response.text();
  if (text.trimStart().startsWith('<')) {
    throw new UpstreamPageError(url, response.status, contentType);
  }
  return JSON.parse(text) as T;
}

/** The wait before retry number `attempt` (0-based) after a page, or null when spent. */
export function pageBackoff(attempt: number): number | null {
  return retryTimings.pageBackoffMs[attempt] ?? null;
}

/** The wait before retry number `attempt` (0-based) after a 5xx answer, or null when spent. */
export function serverErrorBackoff(attempt: number): number | null {
  return retryTimings.serverErrorBackoffMs[attempt] ?? null;
}

export function withDeadline(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export function request(url: string, options: RequestOptions = {}): Promise<Response> {
  return fetch(url, {
    method: options.method ?? 'GET',
    headers: { 'User-Agent': USER_AGENT, ...options.headers },
    body: options.body,
    signal: withDeadline(options.timeoutMs ?? 20_000, options.signal),
  });
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/** Retry timings for upstream failures, changeable by tests. */
export const retryTimings = {
  /** Waits after an HTML page served in place of JSON (a bot check or maintenance page). */
  pageBackoffMs: [15_000, 30_000, 60_000, 120_000],
  /** Waits after a 5xx answer from a server shedding load, one per retry. */
  serverErrorBackoffMs: [2_000, 5_000, 15_000],
};
