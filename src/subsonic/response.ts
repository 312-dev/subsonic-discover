/**
 * The `subsonic-response` envelope in JSON and XML.
 *
 * Handlers return plain objects in the JSON shape. XML is derived from the same object with
 * the convention the Subsonic and OpenSubsonic schemas use: scalar properties become
 * attributes, object properties become child elements, arrays become repeated child elements,
 * and a property named `value` becomes the element's text (as in `<genre>Rock</genre>`).
 */
import { VERSION } from '../version.ts';

export const API_VERSION = '1.16.1';
export const SERVER_TYPE = 'subsonic-discover';

export const ErrorCode = {
  Generic: 0,
  MissingParameter: 10,
  ClientTooOld: 20,
  ServerTooOld: 30,
  WrongCredentials: 40,
  TokenAuthNotSupported: 41,
  AuthMechanismNotSupported: 42,
  ConflictingAuth: 43,
  InvalidApiKey: 44,
  NotAuthorized: 50,
  NotFound: 70,
} as const;

export class SubsonicApiError extends Error {
  override name = 'SubsonicApiError';
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export type Format = 'json' | 'xml';

export function formatOf(f: string | undefined): Format {
  return f === 'json' || f === 'jsonp' ? 'json' : 'xml';
}

function envelope(
  status: 'ok' | 'failed',
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    status,
    version: API_VERSION,
    type: SERVER_TYPE,
    serverVersion: VERSION,
    openSubsonic: true,
    ...payload,
  };
}

export function okBody(
  payload: Record<string, unknown>,
  format: Format,
): { body: string; contentType: string } {
  return render(envelope('ok', payload), format);
}

export function errorBody(
  code: number,
  message: string,
  format: Format,
): { body: string; contentType: string } {
  return render(envelope('failed', { error: { code, message } }), format);
}

function render(
  response: Record<string, unknown>,
  format: Format,
): { body: string; contentType: string } {
  if (format === 'json') {
    return {
      body: JSON.stringify({ 'subsonic-response': response }),
      contentType: 'application/json; charset=utf-8',
    };
  }
  return {
    body: `<?xml version="1.0" encoding="UTF-8"?>\n${element('subsonic-response', response, ' xmlns="http://subsonic.org/restapi"')}`,
    contentType: 'text/xml; charset=utf-8',
  };
}

export function escapeXml(value: string): string {
  return (
    value
      // Characters that are not allowed in XML 1.0 at all.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
  );
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function element(name: string, value: unknown, extra = ''): string {
  if (isScalar(value)) {
    return `<${name}>${escapeXml(String(value))}</${name}>`;
  }
  const object = (value ?? {}) as Record<string, unknown>;
  let attributes = extra;
  let children = '';
  let text = '';
  for (const [key, child] of Object.entries(object)) {
    if (child === undefined || child === null) {
      continue;
    }
    if (key === 'value' && isScalar(child)) {
      text = escapeXml(String(child));
    } else if (isScalar(child)) {
      attributes += ` ${key}="${escapeXml(String(child))}"`;
    } else if (Array.isArray(child)) {
      for (const item of child) {
        children += element(key, item);
      }
    } else {
      children += element(key, child);
    }
  }
  if (!children && !text) {
    return `<${name}${attributes}/>`;
  }
  return `<${name}${attributes}>${text}${children}</${name}>`;
}
