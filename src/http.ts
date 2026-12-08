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
  return (
    error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}
