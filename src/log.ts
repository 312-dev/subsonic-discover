/**
 * A small leveled logger that writes one line per event to stdout.
 *
 * Lines are human readable (`2026-12-08T05:00:01Z INFO refresh: message key=value`) rather than
 * JSON, because the expected reader is someone running `docker logs`. Structured fields are
 * appended as `key=value` pairs so they can still be grepped.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold = LEVELS.info;
let sink: (line: string) => void = (line) => process.stdout.write(line + '\n');

export function setLogLevel(level: LogLevel): void {
  threshold = LEVELS[level];
}

/** Replaces where log lines go. Tests use this to capture or silence output. */
export function setLogSink(next: (line: string) => void): void {
  sink = next;
}

export function isLogLevel(value: string): value is LogLevel {
  return value in LEVELS;
}

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
  error(message: string, fields?: Fields): void;
}

function formatValue(value: unknown): string {
  if (value instanceof Error) {
    return JSON.stringify(value.message);
  }
  if (typeof value === 'string') {
    return /[\s"=]/.test(value) || value === '' ? JSON.stringify(value) : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) {
    return String(value);
  }
  return JSON.stringify(value);
}

function write(level: LogLevel, scope: string, message: string, fields?: Fields): void {
  if (LEVELS[level] < threshold) {
    return;
  }
  const parts = [new Date().toISOString(), level.toUpperCase().padEnd(5), `${scope}:`, message];
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        parts.push(`${key}=${formatValue(value)}`);
      }
    }
  }
  sink(parts.join(' '));
}

export function logger(scope: string): Logger {
  return {
    debug: (message, fields) => write('debug', scope, message, fields),
    info: (message, fields) => write('info', scope, message, fields),
    warn: (message, fields) => write('warn', scope, message, fields),
    error: (message, fields) => write('error', scope, message, fields),
  };
}

/** Query parameters whose values are credentials and must never reach a log line. */
const SECRET_PARAMS = new Set(['u', 'p', 't', 's', 'apikey', 'api_key', 'token', 'password']);

/**
 * A request path with every credential-bearing query value replaced by `***`.
 *
 * The username is redacted too: it is not a secret on its own, but combined with a salt and a
 * token it is half of a replayable login, and nothing in a log needs it.
 */
export function redactUrl(pathAndQuery: string): string {
  const index = pathAndQuery.indexOf('?');
  if (index === -1) {
    return pathAndQuery;
  }
  const params = new URLSearchParams(pathAndQuery.slice(index + 1));
  for (const key of [...params.keys()]) {
    if (SECRET_PARAMS.has(key.toLowerCase())) {
      params.set(key, '***');
    }
  }
  return `${pathAndQuery.slice(0, index)}?${params.toString().replace(/%2A/g, '*')}`;
}
