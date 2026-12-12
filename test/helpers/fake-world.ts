/**
 * Local stand-ins for ListenBrainz (API and labs), MusicBrainz, the iTunes Search API, Apple's
 * preview and artwork hosts, and the user's own Subsonic library server, all on one HTTP
 * server. The data is a small synthetic world, generated deterministically:
 *
 *   artists 1..40, six recordings each ("Track <a>-<r>"), genres cycling through
 *   indie rock, jazz, techno, hip hop. Recording 5 of every artist has no preview.
 *   Even-numbered recordings carry an Apple Music link (exact lookup); odd ones need search.
 *
 * Tests never touch the network.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import sharp from 'sharp';

export const ARTISTS = 40;
export const RECORDINGS = 6;
const GENRES = ['indie rock', 'jazz', 'techno', 'hip hop'];
export const AUDIO_BYTES = 48_000;

export function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

export const artistMbid = (a: number) => uuid(100_000 + a);
export const recordingMbid = (a: number, r: number) => uuid(a * 10 + r);
export const trackId = (a: number, r: number) => 100_000 + a * 10 + r;
export const artistName = (a: number) => `Artist ${a}`;
export const trackTitle = (a: number, r: number) => `Track ${a}-${r}`;
export const genreOf = (a: number) => GENRES[a % GENRES.length] as string;

function parseRecording(mbid: string): { a: number; r: number } | null {
  const n = Number.parseInt(mbid.slice(-12), 16);
  if (!Number.isFinite(n) || n >= 100_000) {
    return null;
  }
  return { a: Math.floor(n / 10), r: n % 10 };
}

function parseArtist(mbid: string): number | null {
  const n = Number.parseInt(mbid.slice(-12), 16) - 100_000;
  return n >= 1 && n <= ARTISTS ? n : null;
}

export interface WorldOptions {
  /** Recordings the user owns, as [artist, recording]. */
  owned?: Array<[number, number]>;
  /** Recordings in the user's listen history. */
  heard?: Array<[number, number]>;
  /** When true the library answers only the quoted `""` query. */
  libraryNeedsQuotes?: boolean;
}

export interface FakeWorld {
  url: string;
  server: Server;
  /** Paths requested, for assertions. */
  requests: string[];
  /** Upstream audio requests that were aborted by the client side. */
  abortedAudio: number;
  /** Bodies received by `/hook`, `/wishlist/api/want` and `/wishlist/api/unwant`. */
  hookBodies: Array<{ path: string; body: string; headers: IncomingMessage['headers'] }>;
  /** Status the wishlist receiver answers with next (then 201). */
  wishlistStatus: number[];
  /** While true, every ListenBrainz and MusicBrainz path answers 404. */
  listenbrainzDown: boolean;
  /** Paths answered 404, as if that one endpoint were down; null for none. */
  notFound: RegExp | null;
  /**
   * How many ListenBrainz and MusicBrainz requests (matching `htmlMatch`) are answered with a
   * 200 HTML bot-check page instead of JSON; Infinity for all of them.
   */
  htmlPages: number;
  htmlMatch: RegExp;
  /** HTML pages served so far. */
  htmlServed: number;
  /**
   * The largest artwork the art host has. Like Apple, a request for more is answered at this
   * size; smaller requests get the size asked for.
   */
  artMaxPixels: number;
  /** Songs added to the user's library after start, as when the user buys a track. */
  librarySongs: Array<{ artist: string; title: string }>;
  /** Playlists on the library server (`getPlaylists`, `getPlaylist`). */
  libraryPlaylists: Array<{
    name: string;
    songs: Array<{ artist: string; title: string; musicBrainzId?: string }>;
  }>;
  /** Requests whose path matches `slowMatch` are answered after `slowMs` milliseconds. */
  slowMs: number;
  slowMatch: RegExp;
  /**
   * The user's fresh releases. A release's MBID is `releaseMbid(a)`; its one track is
   * recording (a, 1), first released on the release date. For an artist from 1 to 10 no
   * other lane offers that recording.
   */
  freshReleases: Array<{ artist: number; date: string }>;
  /**
   * Artists the user has played lately: each has `RECENT_PLAYS` listens in the hours before
   * the world started, newer than every listen in `heard`, matched to the artist's MBID.
   */
  recentPlays: number[];
  close(): Promise<void>;
}

/** Listens of each artist in `recentPlays`. */
export const RECENT_PLAYS = 5;

/** The MBID of artist `a`'s new release in `freshReleases`. */
export const releaseMbid = (a: number) => uuid(900_000 + a);

const json = (res: ServerResponse, value: unknown, status = 200) => {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
};

function recordingMetadata(a: number, r: number, base: string) {
  const rels =
    r % 2 === 0
      ? [{ type: 'streaming', url: `https://music.apple.com/us/song/${trackId(a, r)}` }]
      : [];
  void base;
  return {
    artist: { name: artistName(a), artists: [{ artist_mbid: artistMbid(a), name: artistName(a) }] },
    recording: { name: trackTitle(a, r), length: 200_000, isrcs: [`XX${a}${r}`], url_rels: rels },
    release: {
      name: `Album ${a}`,
      mbid: uuid(500_000 + a),
      release_group_mbid: uuid(600_000 + a),
      year: 2020,
    },
    tag: {
      // Recording 2 of even artists is tagged as Christmas music.
      recording: [
        { tag: genreOf(a), count: 5, genre_mbid: uuid(900_000) },
        ...(r === 2 && a % 2 === 0
          ? [{ tag: 'christmas music', count: 2, genre_mbid: uuid(900_001) }]
          : []),
      ],
      artist: [{ tag: genreOf(a), count: 3, genre_mbid: uuid(900_000) }],
    },
  };
}

function itunesTrack(a: number, r: number, base: string) {
  return {
    wrapperType: 'track',
    kind: 'song',
    trackId: trackId(a, r),
    collectionId: 5000 + a,
    artistId: 7000 + a,
    trackName: trackTitle(a, r),
    artistName: artistName(a),
    collectionName: `Album ${a}`,
    previewUrl: r === 5 ? undefined : `${base}/audio/${trackId(a, r)}.m4a`,
    artworkUrl100: `${base}/art/${5000 + a}/100x100bb.jpg`,
    trackViewUrl: `https://music.apple.com/us/album/x/${5000 + a}?i=${trackId(a, r)}&uo=4`,
    releaseDate: '2020-01-01T00:00:00Z',
    // Recording 4 is filed under Apple's holiday genre.
    primaryGenreName: r === 4 ? 'Holiday' : 'Alternative',
    trackNumber: r + 1,
    discNumber: 1,
  };
}

const audio = Buffer.alloc(AUDIO_BYTES, 7);

export async function startFakeWorld(options: WorldOptions = {}): Promise<FakeWorld> {
  const owned = options.owned ?? [];
  const heard = options.heard ?? [];
  const startedTs = Math.floor(Date.now() / 1000);
  const art = await sharp({
    create: { width: 100, height: 100, channels: 3, background: '#3366aa' },
  })
    .jpeg()
    .toBuffer();
  const world: FakeWorld = {
    url: '',
    server: undefined as unknown as Server,
    requests: [],
    freshReleases: [],
    recentPlays: [],
    abortedAudio: 0,
    hookBodies: [],
    wishlistStatus: [],
    listenbrainzDown: false,
    notFound: null,
    htmlPages: 0,
    htmlMatch: /^\/(1|ws\/2)\/|\/json$/,
    htmlServed: 0,
    artMaxPixels: 3000,
    librarySongs: [],
    libraryPlaylists: [],
    slowMs: 0,
    slowMatch: /\/listens$/,
    close: () => new Promise((resolve) => world.server.close(() => resolve())),
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', world.url);
    const p = url.pathname;
    const q = url.searchParams;
    world.requests.push(`${p}${url.search}`);
    const base = world.url;
    if (
      world.listenbrainzDown &&
      (p.startsWith('/1/') || p.startsWith('/ws/2/') || p.endsWith('/json'))
    ) {
      return json(res, { error: 'down' }, 404);
    }
    if (world.notFound?.test(p)) {
      return json(res, { error: 'down' }, 404);
    }
    if (world.slowMs > 0 && world.slowMatch.test(p)) {
      await new Promise((resolve) => setTimeout(resolve, world.slowMs));
    }
    if (world.htmlPages > 0 && world.htmlMatch.test(p)) {
      world.htmlPages -= 1;
      world.htmlServed += 1;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!DOCTYPE html><html><head><title>Verifying your browser</title></head><body></body></html>',
      );
      return;
    }

    // Hook receivers.
    if (p === '/hook' || p === '/wishlist/api/want' || p === '/wishlist/api/unwant') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      world.hookBodies.push({
        path: p,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: req.headers,
      });
      // The wishlist answers a want with 201 (200 when already listed) and an unwant with 200,
      // whether or not the song was on the list.
      const ok = p === '/wishlist/api/want' ? 201 : 200;
      const status = p === '/hook' ? 200 : (world.wishlistStatus.shift() ?? ok);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(
        p === '/wishlist/api/unwant' ? JSON.stringify({ removed: true, status: 'queued' }) : '',
      );
      return;
    }

    // ListenBrainz API.
    if (p === '/1/user/tester/listen-count') {
      return json(res, {
        payload: { count: world.recentPlays.length * RECENT_PLAYS + heard.length },
      });
    }
    if (p === '/1/user/tester/listens') {
      const maxTs = q.get('max_ts') ? Number(q.get('max_ts')) : Number.POSITIVE_INFINITY;
      const recent = world.recentPlays.flatMap((a, i) =>
        Array.from({ length: RECENT_PLAYS }, (_, k) => ({
          listened_at: startedTs - (i * RECENT_PLAYS + k + 1) * 600,
          track_metadata: {
            artist_name: artistName(a),
            track_name: `Interlude ${a}-${k}`,
            mbid_mapping: { artist_mbids: [artistMbid(a)] },
          },
        })),
      );
      const older = heard.map(([a, r], index) => ({
        listened_at: 1_700_000_000 + (heard.length - index) * 100,
        track_metadata: {
          artist_name: artistName(a),
          track_name: trackTitle(a, r),
          mbid_mapping: { recording_mbid: recordingMbid(a, r) },
        },
      }));
      const listens = [...recent, ...older]
        .filter((listen) => listen.listened_at < maxTs)
        .slice(0, 2);
      return json(res, { payload: { listens } });
    }
    if (p === '/1/user/tester/playlists/createdfor') {
      return json(res, {
        playlists: [
          {
            playlist: {
              title: 'Weekly Jams for tester, week of 2026-12-07 Mon',
              identifier: `https://listenbrainz.org/playlist/${uuid(800_001)}`,
            },
          },
          {
            playlist: {
              title: 'Weekly Exploration for tester, week of 2026-12-07 Mon',
              identifier: `https://listenbrainz.org/playlist/${uuid(800_002)}`,
            },
          },
        ],
      });
    }
    if (p.startsWith('/1/playlist/')) {
      const which = p.endsWith(uuid(800_001)) ? 0 : 1;
      const track = Array.from({ length: 10 }, (_, index) => {
        const a = which === 0 ? index + 1 : index + 11;
        const r = which;
        return {
          creator: artistName(a),
          title: trackTitle(a, r),
          album: `Album ${a}`,
          identifier: [`https://musicbrainz.org/recording/${recordingMbid(a, r)}`],
        };
      });
      return json(res, { playlist: { track } });
    }
    if (p === '/1/cf/recommendation/user/tester/recording') {
      return json(res, {
        payload: {
          mbids: Array.from({ length: 20 }, (_, index) => ({
            recording_mbid: recordingMbid(21 + index, 2),
            score: 1,
          })),
        },
      });
    }
    if (p === '/1/stats/user/tester/artists') {
      const count = Number(q.get('count') ?? 20);
      const n = q.get('range') === 'month' ? 5 : Math.min(count, 20);
      return json(res, {
        payload: {
          artists: Array.from({ length: n }, (_, index) => ({
            artist_mbid: artistMbid(index + 1),
            artist_name: artistName(index + 1),
            listen_count: 100 - index,
          })),
        },
      });
    }
    if (p === '/1/stats/user/tester/recordings') {
      return json(res, {
        payload: {
          recordings: [1, 2, 3].map((a) => ({
            artist_name: artistName(a),
            track_name: trackTitle(a, 0),
            recording_mbid: recordingMbid(a, 0),
            release_name: `Album ${a}`,
            release_mbid: null,
            caa_id: null,
            caa_release_mbid: null,
            listen_count: 10,
          })),
        },
      });
    }
    if (p === '/1/stats/user/peer/recordings') {
      return json(res, {
        payload: {
          recordings: [30, 31, 32, 33].map((a) => ({
            artist_name: artistName(a),
            track_name: trackTitle(a, 3),
            recording_mbid: recordingMbid(a, 3),
            release_name: `Album ${a}`,
            release_mbid: null,
            caa_id: null,
            caa_release_mbid: null,
            listen_count: 5,
          })),
        },
      });
    }
    if (p === '/1/user/tester/similar-users') {
      return json(res, { payload: [{ user_name: 'peer', similarity: 0.2 }] });
    }
    if (p === '/1/user/tester/fresh_releases') {
      return json(res, {
        payload: {
          releases: world.freshReleases.map(({ artist, date }) => ({
            artist_credit_name: artistName(artist),
            artist_mbids: [artistMbid(artist)],
            caa_id: null,
            caa_release_mbid: null,
            confidence: 50,
            release_date: date,
            release_group_mbid: uuid(950_000 + artist),
            release_group_primary_type: 'Single',
            release_group_secondary_type: null,
            release_mbid: releaseMbid(artist),
            release_name: trackTitle(artist, 1),
          })),
        },
      });
    }
    if (p === '/1/metadata/recording/') {
      const out: Record<string, unknown> = {};
      for (const mbid of (q.get('recording_mbids') ?? '').split(',')) {
        const parsed = parseRecording(mbid);
        if (parsed && parsed.a >= 1 && parsed.a <= ARTISTS) {
          out[mbid] = recordingMetadata(parsed.a, parsed.r, base);
        }
      }
      return json(res, out);
    }
    if (p === '/1/metadata/artist/') {
      return json(
        res,
        (q.get('artist_mbids') ?? '')
          .split(',')
          .map((mbid) => parseArtist(mbid))
          .filter((a): a is number => a !== null)
          .map((a) => ({
            artist_mbid: artistMbid(a),
            name: artistName(a),
            tag: { artist: [{ tag: genreOf(a), count: 4, genre_mbid: uuid(900_000) }] },
          })),
      );
    }
    if (p.startsWith('/1/popularity/top-recordings-for-artist/')) {
      const a = parseArtist(p.split('/').pop() ?? '');
      if (a === null) {
        return json(res, []);
      }
      return json(
        res,
        Array.from({ length: 5 }, (_, r) => ({
          artist_name: artistName(a),
          artist_mbids: [artistMbid(a)],
          recording_mbid: recordingMbid(a, r),
          recording_name: trackTitle(a, r),
          release_name: `Album ${a}`,
          total_listen_count: 100 - r,
          tags: [{ tag: genreOf(a), count: 5, genre_mbid: uuid(900_000) }],
        })),
      );
    }
    if (p === '/1/lb-radio/tags') {
      const tag = q.get('tag') ?? '';
      const artists = Array.from({ length: ARTISTS }, (_, index) => index + 1).filter(
        (a) => genreOf(a) === tag,
      );
      return json(
        res,
        artists.flatMap((a) =>
          [4].map((r) => ({
            recording_mbid: recordingMbid(a, r),
            percent: 10,
            tag_count: 3,
            source: 'recording',
          })),
        ),
      );
    }

    // ListenBrainz labs.
    if (p === '/similar-artists/json') {
      const seeds = q.getAll('artist_mbids');
      return json(
        res,
        seeds.flatMap((seed) => {
          const a = parseArtist(seed) ?? 1;
          return [20, 24, 28, 32, 36].map((offset, index) => {
            const other = ((a + offset - 1) % ARTISTS) + 1;
            return {
              artist_mbid: artistMbid(other),
              name: artistName(other),
              comment: null,
              reference_mbid: seed,
              score: 100 - index,
              type: 'Group',
              gender: null,
            };
          });
        }),
      );
    }
    if (p === '/similar-recordings/json') {
      return json(res, []);
    }

    // MusicBrainz.
    if (p.startsWith('/ws/2/artist/')) {
      return json(res, { relations: [] });
    }
    if (p.startsWith('/ws/2/release/')) {
      const release = world.freshReleases.find(({ artist }) =>
        p.startsWith(`/ws/2/release/${releaseMbid(artist)}`),
      );
      return json(res, {
        media: release
          ? [
              {
                tracks: [
                  {
                    position: 1,
                    title: trackTitle(release.artist, 1),
                    recording: {
                      id: recordingMbid(release.artist, 1),
                      'first-release-date': release.date,
                    },
                  },
                ],
              },
            ]
          : [],
      });
    }

    // iTunes Search API.
    if (p === '/lookup') {
      const ids = (q.get('id') ?? '').split(',').map(Number);
      const results = ids
        .map((id) => {
          const n = id - 100_000;
          return { a: Math.floor(n / 10), r: n % 10 };
        })
        .filter(({ a }) => a >= 1 && a <= ARTISTS)
        .map(({ a, r }) => itunesTrack(a, r, base));
      return json(res, { resultCount: results.length, results });
    }
    if (p === '/search') {
      const term = q.get('term') ?? '';
      const match = /Artist (\d+) Track (\d+)-(\d+)/.exec(term);
      const results = match ? [itunesTrack(Number(match[2]), Number(match[3]), base)] : [];
      // A karaoke version first, which the matcher must reject.
      if (match) {
        results.unshift({
          ...itunesTrack(Number(match[2]), Number(match[3]), base),
          trackId: 999_000 + Number(match[2]),
          artistName: 'Karaoke Hits Band',
          trackName: `${trackTitle(Number(match[2]), Number(match[3]))} (Karaoke Version)`,
        });
      }
      return json(res, { resultCount: results.length, results });
    }
    if (p.startsWith('/audio/')) {
      const range = req.headers.range;
      req.on('close', () => {
        if (!res.writableFinished) {
          world.abortedAudio += 1;
        }
      });
      const send = (status: number, start: number, end: number, extra: Record<string, string>) => {
        res.writeHead(status, {
          'Content-Type': 'audio/mp4',
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes',
          ...extra,
        });
        // Sent in slow chunks so a test can abort mid-stream.
        let offset = start;
        const tick = () => {
          if (res.destroyed) {
            return;
          }
          const next = Math.min(end + 1, offset + 8192);
          res.write(audio.subarray(offset, next));
          offset = next;
          if (offset > end) {
            res.end();
          } else {
            setTimeout(tick, 5);
          }
        };
        tick();
      };
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(m?.[1] ?? 0);
        const end = m?.[2] ? Number(m[2]) : AUDIO_BYTES - 1;
        return send(206, start, end, { 'Content-Range': `bytes ${start}-${end}/${AUDIO_BYTES}` });
      }
      return send(200, 0, AUDIO_BYTES - 1, {});
    }
    if (p.startsWith('/art/')) {
      const asked = Number(/\/(\d+)x\d+bb\.jpg$/.exec(p)?.[1] ?? 100);
      const pixels = Math.min(asked, world.artMaxPixels);
      const image = await sharp(art).resize(pixels, pixels).jpeg().toBuffer();
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': image.length });
      res.end(image);
      return;
    }

    // The user's library (a Subsonic server).
    if (p === '/library/rest/getPlaylists' || p === '/library/rest/getPlaylists.view') {
      return json(res, {
        'subsonic-response': {
          status: 'ok',
          version: '1.16.1',
          playlists: {
            playlist: world.libraryPlaylists.map((playlist, index) => ({
              id: `pl-${index}`,
              name: playlist.name,
            })),
          },
        },
      });
    }
    if (p === '/library/rest/getPlaylist' || p === '/library/rest/getPlaylist.view') {
      const playlist = world.libraryPlaylists[Number((q.get('id') ?? '').replace('pl-', ''))];
      return json(res, {
        'subsonic-response': playlist
          ? {
              status: 'ok',
              version: '1.16.1',
              playlist: {
                id: q.get('id'),
                name: playlist.name,
                entry: playlist.songs.map((song, index) => ({ id: `pls-${index}`, ...song })),
              },
            }
          : { status: 'failed', version: '1.16.1', error: { code: 70, message: 'not found' } },
      });
    }
    if (p === '/library/rest/search3' || p === '/library/rest/search3.view') {
      const query = q.get('query') ?? '';
      const answers = options.libraryNeedsQuotes ? query === '""' : query === '' || query === '""';
      const offset = Number(q.get('songOffset') ?? 0);
      const count = Number(q.get('songCount') ?? 20);
      const songs = answers
        ? [
            ...owned.map(([a, r], index) => ({
              id: `lib-${index}`,
              title: trackTitle(a, r),
              artist: artistName(a),
              album: `Album ${a}`,
              genre: genreOf(a),
              playCount: 0,
            })),
            ...world.librarySongs.map((song, index) => ({
              id: `bought-${index}`,
              title: song.title,
              artist: song.artist,
              album: 'Bought',
              playCount: 0,
            })),
          ]
        : [];
      return json(res, {
        'subsonic-response': {
          status: 'ok',
          version: '1.16.1',
          searchResult3: { song: songs.slice(offset, offset + count) },
        },
      });
    }

    json(res, { error: `fake world has no route for ${p}` }, 404);
  };

  world.server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => world.server.listen(0, '127.0.0.1', () => resolve()));
  world.url = `http://127.0.0.1:${(world.server.address() as AddressInfo).port}`;
  return world;
}

/** Environment that points every upstream at the fake world. */
export function worldEnv(
  world: FakeWorld,
  dataDir: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    SD_DATA_DIR: dataDir,
    SD_PORT: '0',
    SD_HOST: '127.0.0.1',
    SD_LOG_LEVEL: 'error',
    SD_USER: 'alice',
    SD_PASSWORD: 'sesame',
    SD_LISTENBRAINZ_USER: 'tester',
    SD_LISTENBRAINZ_API: world.url,
    SD_LISTENBRAINZ_LABS_API: world.url,
    SD_MUSICBRAINZ_API: world.url,
    SD_ITUNES_API: world.url,
    SD_DEEZER_API: world.url,
    SD_ITUNES_RATE: '600',
    SD_REFRESH_ON_START: 'false',
    ...extra,
  };
}
