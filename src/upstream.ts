/**
 * Which hosts the server may fetch audio and artwork from.
 *
 * Preview and artwork URLs come from store responses and are stored in the database, so they
 * are checked before every request, and redirects are followed by hand, only to allowed hosts.
 */
import type { Config } from './config.ts';

/** Apple's preview and artwork hosts (`audio-ssl.itunes.apple.com`, `is1-ssl.mzstatic.com`). */
const APPLE_HOSTS = ['itunes.apple.com', '*.itunes.apple.com', '*.mzstatic.com'];
/** Deezer's preview and image CDN (`cdnt-preview.dzcdn.net`, `e-cdns-images.dzcdn.net`). */
const DEEZER_HOSTS = ['*.dzcdn.net'];
const MAX_REDIRECTS = 3;

export class HostNotAllowedError extends Error {
  override name = 'HostNotAllowedError';
}

export class HostAllowlist {
  private readonly exact = new Set<string>();
  private readonly suffixes: string[] = [];

  /** Entries are `host`, `host:port` or `*.domain` (any subdomain, not the domain itself). */
  constructor(entries: string[]) {
    for (const entry of entries) {
      const value = entry.toLowerCase();
      if (value.startsWith('*.')) {
        this.suffixes.push(value.slice(1));
      } else {
        this.exact.add(value);
      }
    }
  }

  allows(url: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return (
      this.exact.has(parsed.host.toLowerCase()) ||
      (parsed.port === '' && this.exact.has(hostname)) ||
      this.suffixes.some((suffix) => hostname.endsWith(suffix))
    );
  }
}

/** Apple's hosts, Deezer's when its fallback is on, and the hosts of the API overrides. */
export function upstreamHosts(config: Config): HostAllowlist {
  const entries = [...APPLE_HOSTS, new URL(config.endpoints.itunes).host];
  if (config.previewDeezer) {
    entries.push(...DEEZER_HOSTS, new URL(config.endpoints.deezer).host);
  }
  return new HostAllowlist(entries);
}

/**
 * `fetch` that refuses hosts outside the allowlist and follows up to three redirects itself,
 * checking each target first.
 */
export async function fetchAllowed(
  url: string,
  init: RequestInit,
  hosts: HostAllowlist,
): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    if (!hosts.allows(current)) {
      throw new HostNotAllowedError(`not an allowed upstream host: ${safeHost(current)}`);
    }
    const response = await fetch(current, { ...init, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      return response;
    }
    await response.body?.cancel();
    if (hop >= MAX_REDIRECTS) {
      throw new Error(`too many redirects from ${safeHost(url)}`);
    }
    current = new URL(location, current).toString();
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'an invalid URL';
  }
}
