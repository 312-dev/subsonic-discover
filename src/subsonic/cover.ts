/**
 * `getCoverArt`: store artwork at the requested size with the PREVIEW badge composited in a
 * corner, and playlist covers drawn from a cover template (see `src/covers/` and
 * docs/COVERS.md), or a plain 2x2 mosaic when templates are off or fail.
 *
 * Apple serves artwork at any square size by rewriting the `100x100bb` path segment, so the
 * image is fetched at the size the client asked for. Composited covers are cached as JPEG files
 * under `<data dir>/cache/covers`, oldest removed first once the cache passes its size cap.
 * Artwork is not the restricted audio; the audio itself is never stored.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp, { type OverlayOptions, type Sharp } from 'sharp';

import type { Catalog } from '../catalog/store.ts';
import type { Playlist, Track } from '../catalog/types.ts';
import type { BadgePosition, CoverConfig } from '../config.ts';
import { renderTemplate } from '../covers/render.ts';
import { playlistSubject } from '../covers/subject.ts';
import type { Template } from '../covers/template.ts';
import type { TemplateStore } from '../covers/templates.ts';
import { logger } from '../log.ts';
import { artworkAtSize } from '../preview/itunes.ts';
import { fetchAllowed, type HostAllowlist } from '../upstream.ts';
import { USER_AGENT } from '../version.ts';

/** Separates a playlist id from the version in its `coverArt` id. Playlist ids never contain it. */
const VERSION_SEPARATOR = '_';

/** The id a `coverArt` value names: a playlist id loses its version suffix, others are kept. */
export function baseCoverId(id: string): string {
  const cut = id.indexOf(VERSION_SEPARATOR);
  return id.startsWith('pl-') && cut > 0 ? id.slice(0, cut) : id;
}

const log = logger('cover');

const DEFAULT_SIZE = 600;
const MIN_SIZE = 32;
const MAX_SIZE = 1500;
/** Badge width as a share of the cover width, and its margin from the edges. */
const BADGE_WIDTH = 0.36;
const BADGE_MARGIN = 0.04;

function findBadge(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.join(here, '..', '..', 'assets'),
    path.join(here, '..', 'assets'),
  ]) {
    const file = path.join(candidate, 'preview-badge.svg');
    if (existsSync(file)) {
      return file;
    }
  }
  throw new Error('assets/preview-badge.svg not found');
}

export interface CoverOptions {
  cacheDir: string;
  cacheMb: number;
  badge: boolean;
  badgePosition: BadgePosition;
  /** Hosts artwork may be fetched from, redirects included. */
  hosts: HostAllowlist;
  /** Playlist cover templates; without it playlists get a plain mosaic. */
  covers?: CoverConfig;
  templates?: TemplateStore;
}

/**
 * A cached cover, or null. Eviction can delete a file at any moment, so a failed read is a
 * cache miss and the cover is rendered again.
 */
function readCached(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

export class CoverService {
  private readonly options: CoverOptions;
  private readonly badgeSvg: string;
  private cacheBytes = 0;
  private readonly pending = new Map<string, Promise<Buffer>>();

  constructor(options: CoverOptions) {
    this.options = options;
    this.badgeSvg = readFileSync(findBadge(), 'utf8');
    mkdirSync(options.cacheDir, { recursive: true });
    for (const name of readdirSync(options.cacheDir)) {
      this.cacheBytes += statSync(path.join(options.cacheDir, name)).size;
    }
  }

  /**
   * The badged cover for a song, album, artist or playlist id, as JPEG bytes. `lookup` finds
   * a stored track for ids that are no longer in the catalog (see `getTrackForCover`).
   */
  async cover(
    catalog: Catalog,
    requestedId: string,
    requestedSize: number | undefined,
    lookup: (id: string) => Track | null,
  ): Promise<Buffer | null> {
    const size = Math.min(MAX_SIZE, Math.max(MIN_SIZE, requestedSize ?? DEFAULT_SIZE));
    const id = baseCoverId(requestedId);
    const sources = this.sourcesFor(catalog, id, lookup);
    if (sources === null) {
      return null;
    }
    const playlist = catalog.playlist(id);
    const choice = playlist ? this.templateFor(playlist) : null;
    // A template cover is keyed by the template's version and content hash, the playlist and
    // the refresh that built it, so a new refresh or an edited template draws a new cover.
    const parts = choice
      ? [
          'template',
          choice.template.id,
          choice.template.version,
          choice.template.hash,
          id,
          catalog.cycle?.id ?? 0,
          choice.color ?? '',
          sources,
        ]
      : [sources, this.options.badge, this.options.badgePosition];
    const signature = createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
    const file = path.join(this.options.cacheDir, `${signature}-${size}.jpg`);
    const cached = readCached(file);
    if (cached) {
      return cached;
    }
    const key = file;
    const existing = this.pending.get(key);
    if (existing) {
      return existing;
    }
    const render =
      choice && playlist
        ? this.renderPlaylist(
            choice,
            playlist,
            catalog.cycle?.finishedAt ?? Date.now(),
            sources,
            size,
          )
        : this.compose(sources, size);
    const work = render
      .then((image) => {
        this.store(file, image);
        return image;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  /**
   * The `coverArt` id for a playlist: its id, `_`, and a short hash of everything that draws
   * its picture (the refresh cycle, the template's name, version and content hash, the colour
   * override, and for the plain mosaic the badge settings). Clients cache covers by this id,
   * so a new week or an edited template gives them a new id to fetch. Any suffix resolves to
   * the current cover (see `baseCoverId`).
   */
  playlistCoverId(catalog: Catalog, playlist: Pick<Playlist, 'id'>): string {
    const choice = this.templateFor(playlist);
    const parts = choice
      ? [
          'template',
          choice.template.id,
          choice.template.version,
          choice.template.hash,
          choice.color ?? '',
          catalog.cycle?.id ?? 0,
        ]
      : ['mosaic', this.options.badge, this.options.badgePosition, catalog.cycle?.id ?? 0];
    const version = createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 8);
    return `${playlist.id}${VERSION_SEPARATOR}${version}`;
  }

  /** The template and colour override for a playlist, or null for a plain mosaic. */
  private templateFor(
    playlist: Pick<Playlist, 'id'>,
  ): { template: Template; color?: string } | null {
    const { covers, templates } = this.options;
    if (!covers || !templates) {
      return null;
    }
    const override = covers.playlists[playlist.id.replace(/^pl-/, '')];
    const template = templates.resolve(override?.template ?? covers.template);
    return template ? { template, ...(override?.color ? { color: override.color } : {}) } : null;
  }

  /** A template cover; any failure falls back to the plain mosaic so getCoverArt still works. */
  private async renderPlaylist(
    choice: { template: Template; color?: string },
    playlist: Playlist,
    builtAt: number,
    sources: string[],
    size: number,
  ): Promise<Buffer> {
    const { template } = choice;
    try {
      const artPixels = Math.min(MAX_SIZE, Math.ceil((template.art.size * size) / template.size));
      const fetched = await Promise.all(
        sources.slice(0, template.art.count).map((url) => this.fetchImage(url, artPixels)),
      );
      const art = fetched.filter((image): image is Buffer => image !== null);
      return await renderTemplate(
        template,
        playlistSubject(playlist, builtAt, choice.color),
        art,
        size,
      );
    } catch (error) {
      log.error(`cover template "${template.id}" failed to render; drawing a plain mosaic`, {
        error,
      });
      return this.compose(sources, size);
    }
  }

  /** Artwork URLs for an id: one for a song, album or artist, up to four for a playlist. */
  private sourcesFor(
    catalog: Catalog,
    id: string,
    lookup: (id: string) => Track | null,
  ): string[] | null {
    const art = (track: Track | null | undefined) => track?.artworkUrl ?? null;
    const playlist = catalog.playlist(id);
    if (playlist) {
      const urls: string[] = [];
      for (const trackId of playlist.trackIds) {
        const url = art(catalog.song(trackId));
        if (url && !urls.includes(url)) {
          urls.push(url);
        }
        if (urls.length === 4) {
          break;
        }
      }
      return urls;
    }
    const song = catalog.song(id);
    if (song) {
      return [art(song)].filter((url): url is string => Boolean(url));
    }
    const album = catalog.album(id);
    if (album) {
      return [art(album.songs[0])].filter((url): url is string => Boolean(url));
    }
    const artist = catalog.artist(id);
    if (artist) {
      return [art(artist.albums[0]?.songs[0])].filter((url): url is string => Boolean(url));
    }
    // An id from an earlier week's catalog: a song, or an album or artist of a stored track.
    const stored = lookup(id);
    return stored ? [art(stored)].filter((url): url is string => Boolean(url)) : null;
  }

  private async fetchImage(url: string, size: number): Promise<Buffer | null> {
    try {
      const response = await fetchAllowed(
        artworkAtSize(url, size),
        { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15_000) },
        this.options.hosts,
      );
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      log.debug('artwork fetch failed', { error });
      return null;
    }
  }

  private async compose(sources: string[], size: number): Promise<Buffer> {
    let base: Sharp;
    if (sources.length >= 4) {
      const half = Math.ceil(size / 2);
      const tiles = await Promise.all(sources.slice(0, 4).map((url) => this.fetchImage(url, half)));
      const resized = await Promise.all(
        tiles.map((tile) =>
          tile
            ? sharp(tile).resize(half, half, { fit: 'cover' }).toBuffer()
            : sharp({ create: { width: half, height: half, channels: 3, background: '#2a2a33' } })
                .png()
                .toBuffer(),
        ),
      );
      base = sharp({
        create: { width: half * 2, height: half * 2, channels: 3, background: '#2a2a33' },
      }).composite(
        resized.map((input, index) => ({
          input,
          left: (index % 2) * half,
          top: Math.floor(index / 2) * half,
        })),
      );
      base = sharp(await base.png().toBuffer()).resize(size, size);
    } else {
      const image = sources[0] ? await this.fetchImage(sources[0], size) : null;
      base = image
        ? sharp(image).resize(size, size, { fit: 'cover' })
        : sharp({ create: { width: size, height: size, channels: 3, background: '#2a2a33' } });
    }
    if (!this.options.badge) {
      return base.jpeg({ quality: 88 }).toBuffer();
    }
    const flattened = await base.png().toBuffer();
    return sharp(flattened)
      .composite([this.badgeOverlay(size)])
      .jpeg({ quality: 88 })
      .toBuffer();
  }

  private badgeOverlay(size: number): OverlayOptions {
    const width = Math.max(24, Math.round(size * BADGE_WIDTH));
    const height = Math.round((width * 72) / 264);
    const margin = Math.round(size * BADGE_MARGIN);
    const svg = this.badgeSvg.replace(
      /<svg([^>]*?)width="\d+" height="\d+"/,
      `<svg$1width="${width}" height="${height}"`,
    );
    const [vertical, horizontal] = this.options.badgePosition.split('-') as [
      'top' | 'bottom',
      'left' | 'right',
    ];
    return {
      input: Buffer.from(svg),
      left: horizontal === 'left' ? margin : size - width - margin,
      top: vertical === 'top' ? margin : size - height - margin,
    };
  }

  private store(file: string, image: Buffer): void {
    const cap = this.options.cacheMb * 1024 * 1024;
    if (cap === 0) {
      return;
    }
    try {
      writeFileSync(file, image);
      this.cacheBytes += image.length;
      if (this.cacheBytes > cap) {
        this.evict(cap * 0.9);
      }
    } catch (error) {
      log.warn('could not write cover cache', { error });
    }
  }

  private evict(target: number): void {
    const files = readdirSync(this.options.cacheDir)
      .flatMap((name) => {
        const full = path.join(this.options.cacheDir, name);
        // A file removed since the listing (another eviction) is skipped.
        const stat = statSync(full, { throwIfNoEntry: false });
        return stat ? [{ full, size: stat.size, time: stat.mtimeMs }] : [];
      })
      .sort((a, b) => a.time - b.time);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files) {
      if (total <= target) {
        break;
      }
      try {
        unlinkSync(file.full);
        total -= file.size;
      } catch {
        // Already gone.
      }
    }
    this.cacheBytes = total;
  }
}
