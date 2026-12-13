/**
 * End to end against local fakes: a refresh, then the API walked the way Symfonium walks it
 * on first sync, then stream, scrobble and star (with a hook delivery), then a second refresh.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import sharp from 'sharp';

import { createApp, type App } from '../src/app.ts';
import { playlistChangedAt } from '../src/owned-sweep.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { setLogSink } from '../src/log.ts';
import {
  AUDIO_BYTES,
  artistName,
  startFakeWorld,
  trackTitle,
  worldEnv,
  type FakeWorld,
} from './helpers/fake-world.ts';
import { find, parseXml } from './helpers/xml.ts';

setLogSink(() => undefined);

// Responses are walked loosely; the assertions are what check their shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let world: FakeWorld;
let app: App;
let base = '';
let dataDir = '';
let appConfig: Config;

const auth = 'u=alice&p=sesame&v=1.16.1&c=test';

async function api(method: string, query = '', format: 'json' | 'xml' = 'json'): Promise<Json> {
  const response = await fetch(
    `${base}/rest/${method}.view?${auth}&f=${format}${query ? `&${query}` : ''}`,
  );
  assert.equal(response.status, 200, `${method} answered ${response.status}`);
  if (format === 'xml') {
    return { xml: parseXml(await response.text()) };
  }
  const body = (await response.json()) as Json;
  const envelope = body['subsonic-response'];
  assert.equal(envelope.status, 'ok', `${method} failed: ${JSON.stringify(envelope.error)}`);
  return envelope;
}

before(async () => {
  world = await startFakeWorld({
    // Artist 2's Weekly Jams track is owned; artist 3's is heard.
    owned: [[2, 0]],
    heard: [
      [3, 0],
      [4, 0],
      [5, 0],
    ],
  });
  dataDir = mkdtempSync(path.join(tmpdir(), 'sd-int-'));
  writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      users: [{ username: 'bob', password: 'builder', apiKey: 'bob-key' }],
      hooks: [
        { name: 'wishlist', preset: 'navidrome-wishlist', url: `${world.url}/wishlist` },
        {
          name: 'everything',
          events: ['track.starred', 'track.played', 'refresh.completed'],
          url: `${world.url}/hook`,
        },
      ],
    }),
  );
  const config = loadConfig(
    worldEnv(world, dataDir, {
      SD_LIBRARY_URL: `${world.url}/library`,
      SD_LIBRARY_USER: 'me',
      SD_LIBRARY_PASSWORD: 'library-pass',
      SD_PLAYLIST_SIZE: '12',
      SD_GENRE_PLAYLISTS: '2',
      SD_GENRE_MIN_TRACKS: '4',
      SD_GENRE_PLAYLIST_SIZE: '6',
      SD_EARLIER_PICKS: '5',
    }),
  );
  appConfig = config;
  app = createApp(config, { background: false, walkOptions: { pauseMs: 0, failurePauseMs: 0 } });
  const port = await app.listen();
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await app.close();
  app.db.close();
  await world.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('before the first refresh the API answers with an empty catalog', async () => {
  const health = (await (await fetch(`${base}/healthz`)).json()) as Json;
  assert.equal(health.status, 'ok');
  const search = await api('search3', 'query=&songCount=500');
  assert.deepEqual(search.searchResult3, { artist: [], album: [], song: [] });
  const playlists = await api('getPlaylists');
  assert.deepEqual(playlists.playlists, { playlist: [] });
});

test('a refresh builds Discover Weekly, genre playlists and the tail', async () => {
  const stats = await app.refresh.start('test');
  assert.equal(stats.playlists['Discover Weekly'], 12);
  const genres = Object.keys(stats.playlists).filter((name) => name.startsWith('Discover: '));
  assert.equal(genres.length, 2, `genre playlists: ${JSON.stringify(stats.playlists)}`);
  for (const name of genres) {
    assert.ok((stats.playlists[name] ?? 0) >= 4);
  }
  assert.ok('Weekly Exploration' in stats.playlists);
  // An empty playlist is never stored or listed.
  assert.equal(stats.playlists['Earlier picks'], undefined);
  const listed = await api('getPlaylists');
  for (const playlist of listed.playlists.playlist) {
    assert.ok(playlist.songCount > 0, `${playlist.name} is listed with no songs`);
  }
  assert.equal(stats.libraryTracks, 1);
  assert.ok(stats.previews.resolved > 0);
  // The library answered the empty query, so the quoted form was never needed.
  assert.ok(
    world.requests.some(
      (entry) => entry.startsWith('/library/rest/search3') && entry.includes('query=&'),
    ),
  );
});

test('owned, heard and preview-less tracks are never in the catalog', async () => {
  const search = await api('search3', 'query=&songCount=1000');
  const keys = new Set(
    search.searchResult3.song.map((song: Json) => `${song.artist}|${song.title}`),
  );
  assert.ok(!keys.has(`${artistName(2)}|${trackTitle(2, 0)}`), 'owned track offered');
  assert.ok(!keys.has(`${artistName(3)}|${trackTitle(3, 0)}`), 'heard track offered');
  for (const song of search.searchResult3.song) {
    assert.ok(!song.title.endsWith('-5'), `track without a preview offered: ${song.title}`);
    assert.ok(!/karaoke/i.test(`${song.title} ${song.artist}`), 'karaoke version offered');
    // Holiday music: Apple genre "Holiday" (recording 4) or a Christmas tag (recording 2 of
    // even artists) is left out.
    assert.ok(!song.title.endsWith('-4'), `holiday-genre track offered: ${song.title}`);
    const [, artistNo, recordingNo] = /Track (\d+)-(\d+)/.exec(song.title) ?? [];
    assert.ok(
      !(recordingNo === '2' && Number(artistNo) % 2 === 0),
      `Christmas-tagged track offered: ${song.title}`,
    );
  }
});

test('a client can tell this server apart: its extension, type and version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  const extensions = await api('getOpenSubsonicExtensions');
  assert.deepEqual(
    extensions.openSubsonicExtensions.find((entry: Json) => entry.name === 'subsonicDiscover'),
    { name: 'subsonicDiscover', versions: [1] },
  );
  for (const response of [await api('ping'), extensions]) {
    assert.equal(response.openSubsonic, true);
    assert.equal(response.type, 'subsonic-discover');
    assert.equal(response.serverVersion, pkg.version);
  }
});

test('Symfonium first sync walk', async () => {
  await api('ping');
  const extensions = await api('getOpenSubsonicExtensions');
  assert.ok(extensions.openSubsonicExtensions.some((entry: Json) => entry.name === 'formPost'));
  const folders = await api('getMusicFolders');
  assert.equal(folders.musicFolders.musicFolder[0].id, 1);
  const genres = await api('getGenres');
  assert.ok(genres.genres.genre.length >= 2);

  // Paged search3 with an empty query, as a client reads a whole library.
  const all: Json[] = [];
  for (let offset = 0; ; offset += 7) {
    const pageResult = await api(
      'search3',
      `query=&songCount=7&songOffset=${offset}&artistCount=0&albumCount=0`,
    );
    const songs = pageResult.searchResult3.song;
    all.push(...songs);
    if (songs.length < 7) {
      break;
    }
  }
  assert.equal(all.length, app.catalog.songCount);
  assert.equal(new Set(all.map((song) => song.id)).size, all.length, 'paging repeated a song');

  // Symfonium's change probe: offset count - 1 returns exactly one song.
  const probe = await api(
    'search3',
    `query=&songCount=2&songOffset=${all.length - 1}&artistCount=0&albumCount=0`,
  );
  assert.equal(probe.searchResult3.song.length, 1);
  assert.equal(probe.searchResult3.song[0].id, all[all.length - 1].id);

  const song = all[0];
  assert.equal(song.duration, 30);
  assert.equal(song.suffix, 'm4a');
  assert.equal(song.contentType, 'audio/mp4');
  assert.equal(song.bitRate, 256);
  assert.equal(song.isDir, false);
  assert.equal(song.type, 'music');
  assert.match(song.id, /^tr-\d+$/);
  assert.match(song.albumId, /^al-\d+$/);
  assert.match(song.artistId, /^ar-\d+$/);
  assert.ok(song.created);

  const playlists = await api('getPlaylists');
  const list = playlists.playlists.playlist;
  assert.equal(list[0].name, 'Discover Weekly');
  assert.equal(list[0].id, 'pl-discover-weekly');
  // The first week has no Earlier picks, and an empty playlist is not listed.
  assert.ok(!list.some((entry: Json) => entry.name === 'Earlier picks'));
  const weekly = await api('getPlaylist', 'id=pl-discover-weekly');
  assert.equal(weekly.playlist.entry.length, 12);
  assert.equal(weekly.playlist.songCount, 12);
  assert.equal(weekly.playlist.readonly, true);

  const starred = await api('getStarred2');
  assert.deepEqual(starred.starred2, { artist: [], album: [], song: [] });
  assert.deepEqual((await api('getBookmarks')).bookmarks, {});
  assert.ok((await api('getArtistInfo2', `id=${song.artistId}`)).artistInfo2);
  assert.ok((await api('getAlbumInfo2', `id=${song.albumId}`)).albumInfo);

  const album = await api('getAlbum', `id=${song.albumId}`);
  assert.ok(album.album.song.some((entry: Json) => entry.id === song.id));
  const artist = await api('getArtist', `id=${song.artistId}`);
  assert.ok(artist.artist.album.length >= 1);
  const list2 = await api('getAlbumList2', 'type=alphabeticalByName&size=500');
  assert.equal(list2.albumList2.album.length, app.catalog.albums.length);
});

test('the main endpoints are well-formed XML too', async () => {
  for (const [method, query] of [
    ['ping', ''],
    ['getPlaylists', ''],
    ['getPlaylist', 'id=pl-discover-weekly'],
    ['search3', 'query=&songCount=50'],
    ['getGenres', ''],
    ['getArtists', ''],
    ['getIndexes', ''],
    ['getAlbumList2', 'type=newest'],
    ['getStarred2', ''],
    ['getUser', 'username=alice'],
    ['getOpenSubsonicExtensions', ''],
  ] as const) {
    const { xml } = await api(method, query, 'xml');
    assert.equal(xml.name, 'subsonic-response');
    assert.equal(xml.attrs.status, 'ok', `${method} XML status`);
  }
  const { xml } = await api('getPlaylist', 'id=pl-discover-weekly', 'xml');
  const entries = find(find(xml, 'playlist')[0]!, 'entry');
  assert.equal(entries.length, 12);
  assert.equal(entries[0]?.attrs.duration, '30');
});

test('auth: token auth and the api key from the config file work; wrong passwords are code 40', async () => {
  const token = (await (await fetch(`${base}/rest/ping?u=bob&apiKey=x&f=json`)).json()) as Json;
  assert.equal(token['subsonic-response'].error.code, 43);
  const key = (await (await fetch(`${base}/rest/ping?apiKey=bob-key&f=json`)).json()) as Json;
  assert.equal(key['subsonic-response'].status, 'ok');
  const wrong = (await (await fetch(`${base}/rest/ping?u=alice&p=nope&f=json`)).json()) as Json;
  assert.equal(wrong['subsonic-response'].error.code, 40);
  // POST form bodies are accepted.
  const posted = await fetch(`${base}/rest/ping`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `${auth}&f=json`,
  });
  assert.equal(((await posted.json()) as Json)['subsonic-response'].status, 'ok');
});

test('getOpenSubsonicExtensions answers without a login; every other method still needs one', async () => {
  const get = async (query: string) =>
    ((await (await fetch(`${base}/rest/${query}`)).json()) as Json)['subsonic-response'];
  // The OpenSubsonic spec: it "must be publicly accessible", so a client can read the
  // extensions before it logs in. Credentials, right or wrong, change nothing.
  for (const query of [
    'getOpenSubsonicExtensions.view?f=json',
    'getOpenSubsonicExtensions?u=alice&p=nope&f=json',
    `getOpenSubsonicExtensions?${auth}&f=json`,
  ]) {
    const response = await get(query);
    assert.equal(response.status, 'ok', query);
    assert.ok(
      response.openSubsonicExtensions.some((entry: Json) => entry.name === 'subsonicDiscover'),
    );
  }
  const posted = await fetch(`${base}/rest/getOpenSubsonicExtensions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'f=json',
  });
  assert.equal(((await posted.json()) as Json)['subsonic-response'].status, 'ok');
  // Every other method keeps its login.
  for (const method of ['ping', 'getPlaylists']) {
    const response = await get(`${method}.view?f=json`);
    assert.equal(response.status, 'failed', method);
    assert.equal(response.error.code, 10, method);
    assert.equal((await get(`${method}?u=alice&p=nope&f=json`)).error.code, 40, method);
  }
});

test('errors: missing parameter, not found, read-only playlists, unknown method, download', async () => {
  const call = async (query: string) =>
    ((await (await fetch(`${base}/rest/${query}&${auth}&f=json`)).json()) as Json)[
      'subsonic-response'
    ];
  assert.equal((await call('getPlaylist?x=1')).error.code, 10);
  assert.equal((await call('getSong?id=tr-0')).error.code, 70);
  assert.equal((await call('createPlaylist?name=x')).error.code, 50);
  assert.equal((await call('deletePlaylist?id=pl-discover-weekly')).error.code, 50);
  assert.equal((await call('frobnicate?x=1')).error.code, 70);
  const song = app.catalog.songs[0];
  assert.equal((await call(`download?id=${song?.id}`)).error.code, 50);
});

test('stream relays the preview with ranges; cover art is a badged JPEG', async () => {
  const song = app.catalog.songs[0];
  assert.ok(song);
  const full = await fetch(`${base}/rest/stream?id=${song.id}&${auth}`);
  assert.equal(full.status, 200);
  assert.equal((await full.arrayBuffer()).byteLength, AUDIO_BYTES);
  assert.equal(full.headers.get('cache-control'), 'no-store');
  const partial = await fetch(`${base}/rest/stream?id=${song.id}&${auth}`, {
    headers: { Range: 'bytes=100-199' },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 100-199/${AUDIO_BYTES}`);
  assert.equal((await partial.arrayBuffer()).byteLength, 100);

  for (const id of [song.id, song.albumId, song.artistId, 'pl-discover-weekly']) {
    const cover = await fetch(`${base}/rest/getCoverArt?id=${id}&size=300&${auth}`);
    assert.equal(cover.status, 200, `cover for ${id}`);
    assert.equal(cover.headers.get('content-type'), 'image/jpeg');
    const bytes = Buffer.from(await cover.arrayBuffer());
    assert.equal(bytes[0], 0xff);
    assert.equal(bytes[1], 0xd8);
  }
});

test('scrobble: submission=false is now playing, a submission is a play and counts as heard', async () => {
  const song = app.catalog.songs[1];
  assert.ok(song);
  world.hookBodies.length = 0;
  await api('scrobble', `id=${song.id}&submission=false`);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM plays').get()?.n, 0);
  await api('scrobble', `id=${song.id}&time=${Date.now()}`);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM plays').get()?.n, 1);
  await app.hooks.runDue();
  const played = world.hookBodies
    .filter((entry) => entry.path === '/hook')
    .map((entry) => JSON.parse(entry.body))
    .filter((body) => body.event !== 'refresh.completed');
  assert.equal(
    played.length,
    1,
    'now playing must not be delivered to a hook that only wants plays',
  );
  assert.equal(played[0].event, 'track.played');
  assert.equal(played[0].track.id, song.id);
  const frequent = await api('getAlbumList2', 'type=frequent');
  assert.equal(frequent.albumList2.album[0].id, song.albumId);
});

test('star stores the star, answers at once, and delivers the wishlist hook', async () => {
  const song = app.catalog.songs[2];
  assert.ok(song);
  world.hookBodies.length = 0;
  await api('star', `id=${song.id}`);
  const starred = await api('getStarred2');
  assert.equal(starred.starred2.song.length, 1);
  assert.equal(starred.starred2.song[0].id, song.id);
  assert.ok(starred.starred2.song[0].starred);
  await app.hooks.runDue();
  const wishlist = world.hookBodies.find((entry) => entry.path === '/wishlist/api/want');
  assert.ok(wishlist, 'no wishlist delivery');
  const body = JSON.parse(wishlist.body);
  assert.deepEqual(Object.keys(body).sort(), ['artist', 'heard_at', 'title']);
  assert.equal(body.artist, song.artist);
  assert.equal(body.title, song.title);
  assert.equal(typeof body.heard_at, 'number');
  const generic = world.hookBodies.find((entry) => entry.path === '/hook');
  assert.equal(JSON.parse(generic?.body ?? '{}').track.playlist !== undefined, true);
});

/** Every `coverArt` value in a response, at any depth. */
function coverIds(value: Json, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      coverIds(item, out);
    }
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'coverArt' && typeof item === 'string') {
        out.add(item);
      } else {
        coverIds(item, out);
      }
    }
  }
  return out;
}

async function coverStatus(id: string, size = ''): Promise<string> {
  const response = await fetch(
    `${base}/rest/getCoverArt?id=${encodeURIComponent(id)}${size ? `&size=${size}` : ''}&${auth}`,
  );
  const type = response.headers.get('content-type') ?? '';
  await response.arrayBuffer();
  return `${response.status} ${type}`;
}

/** coverArt ids the first catalog handed out, checked again after the next refresh. */
let firstWalkCovers: string[] = [];

test('every coverArt id the API emits resolves to an image', async () => {
  const ids = new Set<string>();
  const add = async (method: string, query = '') => coverIds(await api(method, query), ids);
  await add('getIndexes');
  await add('getArtists');
  for (const type of ['newest', 'random', 'alphabeticalByName', 'recent', 'frequent', 'starred']) {
    await add('getAlbumList2', `type=${type}&size=500`);
    await add('getAlbumList', `type=${type}&size=500`);
  }
  await add('getPlaylists');
  for (const playlist of app.catalog.playlists) {
    await add('getPlaylist', `id=${playlist.id}`);
  }
  await add('search3', 'query=&songCount=500&albumCount=500&artistCount=500');
  await add('getRandomSongs', 'size=500');
  await add('getStarred2');
  await add('getStarred');
  for (const artist of app.catalog.artists) {
    await add('getArtist', `id=${artist.id}`);
    await add('getMusicDirectory', `id=${artist.id}`);
    await add('getArtistInfo2', `id=${artist.id}`);
    await add('getTopSongs', `artist=${encodeURIComponent(artist.name)}`);
  }
  for (const album of app.catalog.albums) {
    await add('getAlbum', `id=${album.id}`);
    await add('getAlbumInfo2', `id=${album.id}`);
  }
  for (const song of app.catalog.songs) {
    await add('getSong', `id=${song.id}`);
    await add('getSimilarSongs2', `id=${song.id}`);
  }
  assert.ok(
    [...ids].some((id) => id.startsWith('al-')),
    'album covers were emitted',
  );
  assert.ok(
    [...ids].some((id) => id.startsWith('ar-')),
    'artist covers were emitted',
  );
  for (const id of ids) {
    assert.equal(await coverStatus(id), '200 image/jpeg', `getCoverArt id=${id}`);
  }
  firstWalkCovers = [...ids];
});

/** Playlist id to emitted coverArt id, from getPlaylists on a server. */
async function playlistCovers(server = base): Promise<Map<string, string>> {
  const response = await fetch(`${server}/rest/getPlaylists?${auth}&f=json`);
  const body = (await response.json()) as Json;
  const list = body['subsonic-response'].playlists.playlist as Array<{
    id: string;
    coverArt: string;
  }>;
  return new Map(list.map((playlist) => [playlist.id, playlist.coverArt]));
}

/** Another server on the same data, as after a restart, optionally with other settings. */
async function sameData(change: Partial<Config> = {}): Promise<{ app: App; base: string }> {
  const other = createApp({ ...appConfig, ...change }, { background: false });
  const port = await other.listen();
  return { app: other, base: `http://127.0.0.1:${port}` };
}

let firstPlaylistCovers = new Map<string, string>();

test('playlist coverArt ids carry a version; any suffix, a stale one or none resolves', async () => {
  const covers = await playlistCovers();
  assert.ok(covers.size > 0);
  for (const [id, coverArt] of covers) {
    assert.match(id, /^pl-[a-z0-9-]+$/, 'the playlist id itself has no suffix');
    assert.match(coverArt, new RegExp(`^${id}_[0-9a-f]{8}$`));
    for (const asked of [coverArt, id, `${id}_00000000`, `${id}_old`]) {
      assert.equal(await coverStatus(asked, '126'), '200 image/jpeg', `getCoverArt id=${asked}`);
    }
  }
  // The same picture after a restart keeps the same id.
  const restarted = await sameData();
  try {
    assert.deepEqual(await playlistCovers(restarted.base), covers);
  } finally {
    await restarted.app.close();
  }
  // Another template draws another picture, so every playlist gets a new id.
  const sleeve = await sameData({ covers: { ...appConfig.covers, template: 'sleeve' } });
  try {
    const changed = await playlistCovers(sleeve.base);
    for (const [id, coverArt] of covers) {
      assert.notEqual(changed.get(id), coverArt, `${id} after a template change`);
    }
  } finally {
    await sleeve.app.close();
  }
  firstPlaylistCovers = covers;
});

test('track, album and artist coverArt ids carry the badge version; their ids do not', async () => {
  const first = app.catalog.songs[0];
  assert.ok(first);
  const song = (await api('getSong', `id=${first.id}`)).song as Json;
  const album = (await api('getAlbum', `id=${first.albumId}`)).album as Json;
  const artist = (await api('getArtist', `id=${first.artistId}`)).artist as Json;
  assert.deepEqual(
    [song.id, song.albumId, song.artistId, album.id, artist.id],
    [first.id, first.albumId, first.artistId, first.albumId, first.artistId],
    'entity ids are unchanged',
  );
  const versions = new Set<string>();
  for (const [id, coverArt] of [
    [song.id, song.coverArt],
    [album.id, album.coverArt],
    [artist.id, artist.coverArt],
  ] as Array<[string, string]>) {
    const match = new RegExp(`^${id}_([0-9a-f]{8})$`).exec(coverArt);
    assert.ok(match, `coverArt ${coverArt} for ${id}`);
    versions.add(match[1] as string);
    for (const asked of [coverArt, id, `${id}_00000000`]) {
      assert.equal(await coverStatus(asked, '126'), '200 image/jpeg', `getCoverArt id=${asked}`);
    }
  }
  assert.equal(versions.size, 1, 'one badge version for every kind');
  const songCover = song.coverArt as string;

  // A restart with the same badge keeps the ids; another badge position changes them.
  const restarted = await sameData();
  const moved = await sameData({ badgePosition: 'top-right' });
  try {
    const coverOf = async (server: string) => {
      const response = await fetch(`${server}/rest/getSong?id=${first.id}&${auth}&f=json`);
      return ((await response.json()) as Json)['subsonic-response'].song.coverArt as string;
    };
    assert.equal(await coverOf(restarted.base), songCover);
    assert.notEqual(await coverOf(moved.base), songCover);
  } finally {
    await restarted.app.close();
    await moved.app.close();
  }

  // Playback, stars and scrobbles use the plain id the API hands out.
  const stream = await fetch(`${base}/rest/stream?id=${song.id}&${auth}`);
  assert.equal(stream.status, 200);
  await stream.arrayBuffer();
  await api('star', `id=${song.id}`);
  await api('unstar', `id=${song.id}`);
  await api('scrobble', `id=${song.id}&submission=false`);
});

/** Playlist id to `changed`, from getPlaylists on a server. */
async function playlistChanged(server = base): Promise<Map<string, string>> {
  const response = await fetch(`${server}/rest/getPlaylists?${auth}&f=json`);
  const body = (await response.json()) as Json;
  const list = body['subsonic-response'].playlists.playlist as Array<{
    id: string;
    changed: string;
  }>;
  return new Map(list.map((playlist) => [playlist.id, playlist.changed]));
}

test('a playlist counts as changed when its covers change, so clients refetch its entries', async () => {
  // Clients keep a playlist's entries, with their coverArt ids, until `changed` moves.
  // Earlier tests ran servers with other settings on this data, so the baseline comes from a
  // fresh server with the suite's own settings.
  const first = await sameData();
  let before: Map<string, string>;
  try {
    before = await playlistChanged(first.base);
    assert.ok(before.size > 0);
    assert.deepEqual(await playlistChanged(first.base), before, 'stable between requests');
  } finally {
    await first.app.close();
  }
  const restarted = await sameData();
  try {
    assert.deepEqual(await playlistChanged(restarted.base), before, 'stable across a restart');
  } finally {
    await restarted.app.close();
  }
  const moved = await sameData({ badgePosition: 'top-right' });
  try {
    const after = await playlistChanged(moved.base);
    for (const [id, changed] of before) {
      assert.ok(
        Date.parse(after.get(id) ?? '') > Date.parse(changed),
        `${id}: ${changed} -> ${after.get(id)}`,
      );
    }
  } finally {
    await moved.app.close();
  }
});

test('getCoverArt without a size is 1200 px, and never larger than the source art', async () => {
  const [one, two] = app.catalog.songs.slice(5, 7);
  assert.ok(one && two);
  const response = await fetch(`${base}/rest/getCoverArt?id=${one.id}&${auth}`);
  const plain = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
  assert.deepEqual([plain.width, plain.height], [1200, 1200]);
  // A size no earlier test asked for, so the cover is drawn now, from 700 px art.
  world.artMaxPixels = 700;
  try {
    const small = await fetch(`${base}/rest/getCoverArt?id=${two.id}&size=1100&${auth}`);
    const meta = await sharp(Buffer.from(await small.arrayBuffer())).metadata();
    assert.deepEqual([meta.width, meta.height], [700, 700], 'source art is not upscaled');
  } finally {
    world.artMaxPixels = 3000;
  }
});

test('rating 1 blocks the song; a second refresh never repeats and changes the song count', async () => {
  const before = app.catalog.songCount;
  const firstIds = new Set(
    app.catalog.playlists
      .filter((playlist) => playlist.id !== 'pl-earlier-picks')
      .flatMap((playlist) => playlist.trackIds),
  );
  const blocked = app.catalog.playlist('pl-discover-weekly')?.trackIds[3];
  assert.ok(blocked);
  await api('setRating', `id=${blocked}&rating=1`);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM blocklist').get()?.n, 1);
  const starredId = app.catalog.songs[2]?.id;
  const playedId = app.catalog.songs[1]?.id;
  // Album and artist stars are stored too but are not songs; the count must ignore them.
  const albumOwner = app.catalog.songs[4];
  assert.ok(albumOwner);
  await api('star', `albumId=${albumOwner.albumId}&artistId=${albumOwner.artistId}`);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM stars').get()?.n, 3);

  // A week later: the first week's offers are now outside SD_OFFER_WINDOW_DAYS.
  app.db.prepare('UPDATE offered SET offered_at = offered_at - ?').run(7 * 86_400_000);
  const stats = await app.refresh.start('test-2');
  // A new cycle draws new playlist covers (lead art and date), so their ids change.
  const covers = await playlistCovers();
  assert.ok(firstPlaylistCovers.size > 0);
  for (const [id, coverArt] of firstPlaylistCovers) {
    if (covers.has(id)) {
      assert.notEqual(covers.get(id), coverArt, `${id} after a refresh`);
    }
  }
  assert.notEqual(stats.songCount, before);
  assert.equal(app.catalog.songCount, stats.songCount);

  const newPicks = app.catalog.playlists
    .filter((playlist) => playlist.id !== 'pl-earlier-picks')
    .flatMap((playlist) => playlist.trackIds);
  for (const id of newPicks) {
    assert.ok(!firstIds.has(id), `track ${id} was offered again`);
  }
  const earlier = app.catalog.playlist('pl-earlier-picks')?.trackIds ?? [];
  assert.ok(earlier.length > 0);
  assert.ok(!earlier.includes(blocked), 'the one-star track came back');
  assert.ok(!earlier.includes(playedId as string), 'a track played here came back');
  // The starred track stays in the catalog after it leaves the playlists.
  assert.ok(app.catalog.song(starredId as string));
  // Stable ids: the same playlist ids and names as the first cycle.
  assert.equal(app.catalog.playlists[0]?.id, 'pl-discover-weekly');
  const refreshHook = world.hookBodies
    .filter((entry) => entry.path === '/hook')
    .map((entry) => JSON.parse(entry.body));
  await app.hooks.runDue();
  const after = world.hookBodies
    .filter((entry) => entry.path === '/hook')
    .map((entry) => JSON.parse(entry.body));
  assert.ok(after.length > refreshHook.length);
  assert.ok(after.some((body) => body.event === 'refresh.completed'));
});

test('coverArt ids from last week still resolve after a refresh (a client mid-sync)', async () => {
  assert.ok(firstWalkCovers.length > 0);
  const playlists = new Set(app.catalog.playlists.map((playlist) => playlist.id));
  for (const id of firstWalkCovers) {
    if (id.startsWith('pl-') && !playlists.has(id)) {
      continue;
    }
    assert.equal(await coverStatus(id, '126'), '200 image/jpeg', `getCoverArt id=${id}`);
  }
});

test('unstarring takes the song back off the wishlist, retrying through the outbox', async () => {
  const song = app.catalog.songs[3];
  assert.ok(song);
  world.hookBodies.length = 0;
  await api('star', `id=${song.id}`);
  await app.hooks.runDue();
  world.wishlistStatus.push(503);
  await api('unstar', `id=${song.id}`);
  await app.hooks.runDue();
  const unwants = () => world.hookBodies.filter((entry) => entry.path === '/wishlist/api/unwant');
  assert.equal(unwants().length, 1, 'the unwant was not sent');
  assert.deepEqual(JSON.parse(unwants()[0]?.body ?? '{}'), {
    artist: song.artist,
    title: song.title,
  });
  // The receiver answered 503; the delivery waits in the outbox and goes again.
  app.db.prepare("UPDATE deliveries SET next_attempt_at = 0 WHERE status = 'pending'").run();
  await app.hooks.runDue();
  assert.equal(unwants().length, 2, 'the failed unwant was not retried');
  const statuses = app.db
    .prepare("SELECT status FROM deliveries WHERE event = 'track.unstarred' AND body = ?")
    .all(JSON.stringify({ artist: song.artist, title: song.title }))
    .map((row) => row.status);
  assert.deepEqual(statuses, ['delivered']);
});

test("star and rate work on last week's tracks that left the catalog", async () => {
  const gone = app.db
    .prepare(
      'SELECT t.id FROM tracks t WHERE t.id NOT IN (SELECT track_id FROM stars) ORDER BY t.id',
    )
    .all()
    .map((row) => String(row.id))
    .find((id) => !app.catalog.song(id));
  assert.ok(gone, 'no track outside the current catalog');
  world.hookBodies.length = 0;
  await api('star', `id=${gone}`);
  await app.hooks.runDue();
  const wishlist = world.hookBodies.filter((entry) => entry.path === '/wishlist/api/want');
  assert.equal(wishlist.length, 1, 'starring an older track fired no hook');

  // Starring it again changes nothing and fires nothing.
  world.hookBodies.length = 0;
  await api('star', `id=${gone}`);
  await app.hooks.runDue();
  assert.equal(world.hookBodies.filter((entry) => entry.path === '/wishlist/api/want').length, 0);

  await api('setRating', `id=${gone}&rating=1`);
  const blocked = app.db.prepare('SELECT track_id FROM blocklist WHERE track_id = ?').get(gone);
  assert.ok(blocked, 'a one-star rating on an older track did not block it');
});

test('a played track never comes back in any later playlist, Earlier picks included', async () => {
  // "Played" is the client's played report (scrobble with submission); a now-playing report
  // or a stream request (which clients also send to prefetch the next track) is not a play.
  const playlists = app.catalog.playlists;
  const firstOf = (id: string) => playlists.find((playlist) => playlist.id === id)?.trackIds[0];
  const genre = playlists.find(
    (playlist) => playlist.id.startsWith('pl-discover-') && playlist.id !== 'pl-discover-weekly',
  );
  const played = [
    firstOf('pl-discover-weekly'),
    genre?.trackIds[0],
    firstOf('pl-weekly-exploration'),
    firstOf('pl-earlier-picks'),
  ].filter((id): id is string => Boolean(id));
  assert.ok(played.length >= 3, `played ${played.join(', ')}`);
  for (const id of played) {
    await api('scrobble', `id=${id}`);
  }
  const nowPlayingOnly = playlists.find((playlist) => playlist.id === 'pl-discover-weekly')
    ?.trackIds[1];
  assert.ok(nowPlayingOnly);
  await api('scrobble', `id=${nowPlayingOnly}&submission=false`);
  const stream = await fetch(`${base}/rest/stream?id=${nowPlayingOnly}&${auth}`);
  await stream.arrayBuffer();
  assert.equal(
    app.db.prepare('SELECT COUNT(*) AS n FROM plays WHERE track_id = ?').get(nowPlayingOnly)?.n,
    0,
    'a now-playing report or a stream is not a play',
  );

  await app.refresh.start('test-3');
  const offered = new Set(app.catalog.playlists.flatMap((playlist) => playlist.trackIds));
  for (const id of played) {
    assert.ok(!offered.has(id), `played track ${id} came back`);
  }
});

test('a bought track leaves the playlists at the next owned sweep, not at the next refresh', async () => {
  const weekly = app.catalog.playlist('pl-discover-weekly');
  const bought = app.catalog.song(weekly?.trackIds[0] ?? '');
  assert.ok(weekly && bought);
  const before = await playlistChanged();
  const songCount = app.catalog.songCount;
  world.librarySongs.push({ artist: bought.artist, title: bought.title });
  try {
    const removed = await app.sweepOwned();
    assert.deepEqual(removed, [bought.id]);
    const after = app.catalog.playlists.flatMap((playlist) => playlist.trackIds);
    assert.ok(!after.includes(bought.id), 'the bought track is still offered');
    assert.equal(app.catalog.songCount, songCount - 1, 'clients see a new song count');
    // The sweep records when the playlist changed, and `changed` reports it. (Comparing with
    // the earlier value would need the clock to have ticked: an earlier test's servers moved
    // the cover signature, so that value can be from this same millisecond.)
    const changed = await playlistChanged();
    const recorded = playlistChangedAt(app.db, 'pl-discover-weekly');
    assert.ok(recorded > 0, 'the sweep recorded no change');
    assert.ok(
      Date.parse(changed.get('pl-discover-weekly') ?? '') >= recorded &&
        Date.parse(changed.get('pl-discover-weekly') ?? '') >=
          Date.parse(before.get('pl-discover-weekly') ?? ''),
      `Discover Weekly counts as changed: ${before.get('pl-discover-weekly')} -> ${changed.get('pl-discover-weekly')}`,
    );
    // A second sweep finds nothing new.
    assert.deepEqual(await app.sweepOwned(), []);
  } finally {
    world.librarySongs.length = 0;
  }
});

test('each playlist says where its tracks came from', () => {
  const status = app.status();
  for (const playlist of status.playlists) {
    assert.ok(playlist.from, `${playlist.name} has no provenance`);
    const total = Object.values(playlist.from).reduce((sum, count) => sum + count, 0);
    // Counted at the refresh; a sweep since may have taken a bought track out.
    assert.equal(total, status.lastRefresh?.playlists[playlist.name], playlist.name);
    for (const where of Object.keys(playlist.from)) {
      assert.ok(['pool', 'personal', 'tag radio', 'new releases'].includes(where), where);
    }
  }
});

test('a refresh that finds nothing keeps the previous playlists', async () => {
  const before = app.catalog.playlists.map((playlist) => [playlist.id, playlist.trackIds]);
  const cycle = app.catalog.cycle?.id;
  world.listenbrainzDown = true;
  try {
    await assert.rejects(app.refresh.start('outage'), /previous playlists/);
  } finally {
    world.listenbrainzDown = false;
  }
  app.catalog.reload();
  assert.equal(app.catalog.cycle?.id, cycle);
  assert.deepEqual(
    app.catalog.playlists.map((playlist) => [playlist.id, playlist.trackIds]),
    before,
  );
});

test('admin endpoints are off without a token', async () => {
  const response = await fetch(`${base}/admin/status`);
  assert.equal(response.status, 404);
});
