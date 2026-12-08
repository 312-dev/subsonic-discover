/**
 * The `stream` relay: a preview is fetched from the store and passed to the client as it
 * arrives. Nothing is written to disk and nothing is transcoded.
 *
 * The client's Range header is forwarded and the upstream status (200 or 206) and
 * Content-Type (AAC types normalised to `audio/mp4`), Content-Length, Content-Range and
 * Accept-Ranges are passed back. `pipeline`
 * applies backpressure (a slow client slows the upstream read) and tears both sides down when
 * either ends; a client that disconnects also aborts the upstream request.
 *
 * A preview URL that has expired or vanished (403, 404, 410) is re-resolved once by store
 * track id and the request retried.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import type { Track } from '../catalog/types.ts';
import { USER_AGENT } from '../version.ts';
import { logger } from '../log.ts';

const log = logger('stream');

const PASSED_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges'];

/**
 * Apple serves AAC previews as `audio/x-m4a` or `audio/x-m4p`; both are reported as
 * `audio/mp4` so the header matches the song's `contentType`. Other types (Deezer's MP3) pass
 * through unchanged.
 */
const MP4_TYPES = new Set(['audio/x-m4a', 'audio/x-m4p', 'audio/m4a', 'audio/aac']);
const GONE = new Set([403, 404, 410]);

export interface StreamDeps {
  /** A fresh preview URL for a track whose stored one failed, or null. */
  refreshUrl: (track: Track) => Promise<string | null>;
  /** Persists a re-resolved preview URL. */
  saveUrl: (track: Track, url: string) => void;
  /** Called with the size of each chunk relayed to the client. */
  onBytes?: (bytes: number) => void;
}

function upstreamRequest(
  url: string,
  req: IncomingMessage,
  signal: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
  const range = req.headers.range;
  if (typeof range === 'string') {
    headers.Range = range;
  }
  return fetch(url, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, signal });
}

export async function relayStream(
  track: Track,
  req: IncomingMessage,
  res: ServerResponse,
  deps: StreamDeps,
): Promise<{ status: number; bytes: number }> {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  };
  res.on('close', onClose);

  try {
    let upstream = await upstreamRequest(track.previewUrl, req, controller.signal);
    if (GONE.has(upstream.status)) {
      await upstream.body?.cancel();
      const fresh = await deps.refreshUrl(track).catch(() => null);
      if (fresh && fresh !== track.previewUrl) {
        log.info('preview URL re-resolved', { track: track.id });
        deps.saveUrl(track, fresh);
        track.previewUrl = fresh;
        upstream = await upstreamRequest(fresh, req, controller.signal);
      }
    }
    if (!upstream.ok) {
      await upstream.body?.cancel();
      const status = upstream.status === 416 ? 416 : 502;
      res.writeHead(status, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
      res.end();
      log.warn('upstream refused the preview', { track: track.id, upstream: upstream.status });
      return { status, bytes: 0 };
    }
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    for (const name of PASSED_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) {
        headers[name] = value;
      }
    }
    const type = headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (!type || MP4_TYPES.has(type)) {
      headers['content-type'] = 'audio/mp4';
    }
    res.writeHead(upstream.status, headers);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return { status: upstream.status, bytes: 0 };
    }
    let bytes = 0;
    const source = Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>);
    source.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      deps.onBytes?.(chunk.length);
    });
    try {
      await pipeline(source, res);
    } catch (error) {
      // A client that stops listening (seek, skip, prefetch cancelled) is normal.
      log.debug('stream ended early', { track: track.id, bytes, error });
    }
    log.debug('relayed', { track: track.id, status: upstream.status, bytes });
    return { status: upstream.status, bytes };
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
      res.end();
    } else {
      res.destroy();
    }
    if (!controller.signal.aborted) {
      log.warn('stream relay failed', { track: track.id, error });
    }
    return { status: 502, bytes: 0 };
  } finally {
    res.off('close', onClose);
  }
}
