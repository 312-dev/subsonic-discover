/**
 * `getCoverArt`: store artwork with the preview badge (`src/covers/badge.ts`) composited in a
 * corner, and playlist covers drawn from a cover template (see `src/covers/` and
 * docs/COVERS.md), or a plain 2x2 mosaic when templates are off or fail.
 *
 * Apple serves artwork at any square size up to the original by rewriting the `100x100bb`
 * path segment, so the image is fetched at the size the client asked for (1200 when it gives
 * none). Art smaller than that is returned at its own size, never upscaled; the badge is drawn
 * at the output size. Composited covers are cached as JPEG files under
 * `<data dir>/cache/covers`, oldest removed first once the cache passes its size cap. Artwork
 * is not the restricted audio; the audio itself is never stored.
 *
 * Clients cache covers by `coverArt` id, so every emitted id carries a version of what draws
 * the picture (`versionCoverIds`), and `getCoverArt` accepts any version or none.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import sharp, { type OverlayOptions, type Sharp } from 'sharp';

import type { Catalog } from '../catalog/store.ts';
import type { Playlist, Track } from '../catalog/types.ts';
import type { BadgePosition, CoverConfig } from '../config.ts';
import { getMeta, setMeta, type Db } from '../db.ts';
import { BADGE_VERSION, badgeFor } from '../covers/badge.ts';
import { renderTemplate } from '../covers/render.ts';
import { playlistSubject } from '../covers/subject.ts';
import type { Template } from '../covers/template.ts';
import type { TemplateStore } from '../covers/templates.ts';
import { logger } from '../log.ts';
import { artworkAtSize } from '../preview/itunes.ts';
import { fetchAllowed, type HostAllowlist } from '../upstream.ts';
import { USER_AGENT } from '../version.ts';

/** Separates an id from the version in its `coverArt` id. No catalog id contains it. */
const VERSION_SEPARATOR = '_';

/** The id a `coverArt` value names, without its version suffix. */
export function baseCoverId(id: string): string {
  const cut = id.indexOf(VERSION_SEPARATOR);
  return cut > 0 ? id.slice(0, cut) : id;
}

const shortHash = (parts: unknown[]) =>
  createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 8);

const log = logger('cover');

/** The size when the client gives none: a 1080 px wide phone screen is not upscaling it. */
const DEFAULT_SIZE = 1200;
const MIN_SIZE = 32;
const MAX_SIZE = 1500;

export interface CoverOptions {
  cacheDir: string;
  cacheMb: number;
  badge: boolean;
  badgePosition: BadgePosition;
  /** The preview length the badge shows, in seconds. */
  previewSeconds: number;
  /** Hosts artwork may be fetched from, redirects included. */
  hosts: HostAllowlist;
  /**
   * Where the time the covers last changed is kept (see `coversChangedAt`); without it a
   * playlist's `changed` is its refresh time alone.
   */
  db?: Db;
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
  /** The version suffix of track, album and artist covers: only the badge changes them. */
  private readonly badgeVersion: string;
  private cacheBytes = 0;
  private readonly pending = new Map<string, Promise<Buffer>>();

  constructor(options: CoverOptions) {
    this.options = options;
    this.badgeVersion = shortHash([
      'badge',
      BADGE_VERSION,
      options.badge,
      options.badgePosition,
      options.previewSeconds,
    ]);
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
      : [sources, this.badgeVersion];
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
    const parts = [...this.pictureParts(playlist), catalog.cycle?.id ?? 0];
    return `${playlist.id}${VERSION_SEPARATOR}${shortHash(parts)}`;
  }

  /** What draws a playlist's cover, apart from the refresh that filled it. */
  private pictureParts(playlist: Pick<Playlist, 'id'>): unknown[] {
    const choice = this.templateFor(playlist);
    return choice
      ? [
          'template',
          choice.template.id,
          choice.template.version,
          choice.template.hash,
          choice.color ?? '',
        ]
      : ['mosaic', this.badgeVersion];
  }

  private changedSignature = '';
  private changedAt = 0;

  /**
   * When the covers last changed for a reason other than a refresh: the badge, a template or
   * a colour override. A client keeps a playlist's entries, with the `coverArt` ids they had,
   * until the playlist's `changed` moves, so `versionCoverIds` moves it to this time. The
   * time is kept in the database, so it survives restarts and changes only with the covers.
   */
  coversChangedAt(catalog: Catalog): number {
    const db = this.options.db;
    if (!db) {
      return 0;
    }
    const signature = shortHash([
      this.badgeVersion,
      catalog.playlists.map((playlist) => [playlist.id, this.pictureParts(playlist)]),
    ]);
    if (signature !== this.changedSignature) {
      if (getMeta(db, 'cover_signature') !== signature) {
        setMeta(db, 'cover_signature', signature);
        setMeta(db, 'cover_changed_at', String(Date.now()));
      }
      this.changedSignature = signature;
      this.changedAt = Number(getMeta(db, 'cover_changed_at') ?? 0);
    }
    return this.changedAt;
  }

  /** The `coverArt` id for a catalog id: a playlist's as above, any other with the badge version. */
  coverId(catalog: Catalog, id: string): string {
    return id.startsWith('pl-')
      ? this.playlistCoverId(catalog, { id })
      : `${id}${VERSION_SEPARATOR}${this.badgeVersion}`;
  }

  /**
   * Replaces every `coverArt` value in an API response with its versioned id, and moves a
   * playlist's `changed` to `coversChangedAt` when that is later. The handlers emit plain ids
   * and the refresh time; the response passes through here before it is serialised.
   */
  versionCoverIds<T>(catalog: Catalog, payload: T): T {
    let changedAt: number | null = null;
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(visit);
      } else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        for (const [key, item] of Object.entries(record)) {
          if (key === 'coverArt' && typeof item === 'string') {
            record[key] = this.coverId(catalog, baseCoverId(item));
          } else {
            visit(item);
          }
        }
        if (
          typeof record.coverArt === 'string' &&
          record.coverArt.startsWith('pl-') &&
          typeof record.changed === 'string'
        ) {
          changedAt ??= this.coversChangedAt(catalog);
          if (changedAt > Date.parse(record.changed)) {
            record.changed = new Date(changedAt).toISOString();
          }
        }
      }
    };
    visit(payload);
    return payload;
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

  /**
   * A track, album or artist cover, or a playlist's plain mosaic, with the badge. The output
   * is `size` pixels, or smaller when the art is: art is never upscaled.
   */
  private async compose(sources: string[], requested: number): Promise<Buffer> {
    let base: Sharp;
    let size = requested;
    if (sources.length >= 4) {
      let half = Math.ceil(size / 2);
      const tiles = await Promise.all(sources.slice(0, 4).map((url) => this.fetchImage(url, half)));
      const smallest = await smallestSide(tiles);
      if (smallest !== null && smallest < half) {
        half = smallest;
      }
      size = half * 2;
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
      base = sharp(await base.png().toBuffer());
    } else {
      const image = sources[0] ? await this.fetchImage(sources[0], size) : null;
      size = Math.min(size, (await smallestSide([image])) ?? size);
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
    const badge = badgeFor(size, this.options.badgePosition, this.options.previewSeconds);
    return { input: Buffer.from(badge.svg), left: badge.left, top: badge.top };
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

/** The shortest side among the images that loaded, or null when none did. */
async function smallestSide(images: Array<Buffer | null>): Promise<number | null> {
  let smallest: number | null = null;
  for (const image of images) {
    if (!image) {
      continue;
    }
    const meta = await sharp(image).metadata();
    const side = Math.min(meta.width, meta.height);
    smallest = smallest === null ? side : Math.min(smallest, side);
  }
  return smallest;
}
