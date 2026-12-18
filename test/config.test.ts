import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ConfigError, ENV_VARS, loadConfig } from '../src/config.ts';
import { checkDataDir, openDb, tryLock } from '../src/db.ts';
import { lockHolderDead, lockOwner, processIdentity, renewLock } from '../src/refresh.ts';
import { USER_AGENT, VERSION } from '../src/version.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'sd-config-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const base = { SD_DATA_DIR: dir, SD_USER: 'alice', SD_PASSWORD: 'sesame' };

function error(env: Record<string, string>): string {
  try {
    loadConfig({ ...base, ...env });
  } catch (caught) {
    assert.ok(caught instanceof ConfigError, String(caught));
    return caught.message;
  }
  return '';
}

test('defaults load from the minimum environment', () => {
  const config = loadConfig(base);
  assert.equal(config.port, 4534);
  assert.equal(config.playlistSize, 30);
  assert.equal(config.maxPerArtist, 2);
  assert.equal(config.refreshDay, 1);
  assert.equal(config.refreshHour, 5);
  assert.equal(config.genreMode, 'auto');
  assert.equal(config.previewDeezer, false);
  assert.equal(config.excludeHoliday, true);
  assert.equal(loadConfig({ ...base, SD_EXCLUDE_HOLIDAY: 'false' }).excludeHoliday, false);
  assert.deepEqual(
    config.users.map((user) => user.username),
    ['alice'],
  );
});

test('bad values name the variable', () => {
  assert.match(error({ SD_PORT: 'eighty' }), /SD_PORT/);
  assert.match(error({ SD_PLAYLIST_SIZE: '0' }), /SD_PLAYLIST_SIZE/);
  assert.match(error({ SD_REFRESH_DAY: 'someday' }), /SD_REFRESH_DAY/);
  assert.match(error({ SD_BADGE: 'maybe' }), /SD_BADGE/);
  assert.match(error({ SD_BADGE_POSITION: 'middle' }), /SD_BADGE_POSITION/);
  assert.match(error({ SD_LIBRARY_URL: 'not a url' }), /SD_LIBRARY_URL/);
  assert.match(error({ SD_LIBRARY_URL: 'http://nd.local' }), /SD_LIBRARY_USER/);
  assert.match(error({ SD_ITUNES_COUNTRY: 'usa' }), /SD_ITUNES_COUNTRY/);
  assert.match(error({ SD_LISTENBRAINZ_LOVE_ON_STAR: 'true' }), /SD_LISTENBRAINZ_TOKEN/);
  assert.match(error({ SD_PLAYLST_SIZE: '30' }), /SD_PLAYLST_SIZE/);
});

test('config file errors name the key', () => {
  const file = path.join(dir, 'bad.json');
  const check = (content: unknown, pattern: RegExp) => {
    writeFileSync(file, JSON.stringify(content));
    assert.match(error({ SD_CONFIG_FILE: file }), pattern);
  };
  check({ hooks: [{ url: 'http://x.local' }] }, /events/);
  check({ hooks: [{ url: 'http://x.local', events: ['track.loved'] }] }, /track\.loved/);
  check({ hooks: [{ url: 'http://x.local', events: ['track.starred'], tiemout: 5 }] }, /tiemout/);
  check(
    {
      hooks: [
        { preset: 'navidrome-wishlist', url: 'http://x.local', headers: { A: '${MISSING_VAR}' } },
      ],
    },
    /MISSING_VAR/,
  );
  check({ colour: 'blue' }, /colour/);
  check({ settings: { SD_PLAYLIST_SIZE: 'big' } }, /SD_PLAYLIST_SIZE/);
  writeFileSync(file, '{ not json');
  assert.match(error({ SD_CONFIG_FILE: file }), /bad\.json/);
});

test('every documented variable is read, and the example env lists them all', () => {
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const listed = new Set([...example.matchAll(/^#?\s*(SD_[A-Z_]+)=/gm)].map((match) => match[1]));
  assert.deepEqual([...listed].sort(), [...ENV_VARS].sort());
});

test('the version matches package.json and is in the user agent', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  assert.match(
    USER_AGENT,
    new RegExp(`^subsonic-discover/${VERSION.replace(/\./g, '\\.')} \\(\\+https://`),
  );
});

test('lock owners: only a provably exited holder in the same pid namespace is replaced', () => {
  const self = { host: 'box', boot: 'b1', pidNs: 'pid:[1]', pid: 1, instance: 'me' };
  const owner = (over: Partial<typeof self>) => lockOwner({ ...self, ...over });
  const alive = (pid: number) => pid !== 4242;
  const dead = (over: Partial<typeof self>) => lockHolderDead(owner(over), self, alive);
  // Another process in this namespace that has exited.
  assert.equal(dead({ pid: 4242, instance: 'cli' }), true);
  // Another process in this namespace that is running (the server, seen from a CLI run).
  assert.equal(dead({ pid: 7, instance: 'server' }), false);
  // Our own pid under another instance id: a container that restarted, or a second container
  // with the same hostname. Neither can be proven dead, so the lock waits for expiry.
  assert.equal(dead({ instance: 'previous' }), false);
  // Another host, another pid namespace or another boot: no liveness check is possible.
  assert.equal(dead({ host: 'other', pid: 4242 }), false);
  assert.equal(dead({ pidNs: 'pid:[2]', pid: 4242 }), false);
  assert.equal(dead({ boot: 'b2', pid: 4242 }), false);
  // Unparseable owners are never treated as dead.
  assert.equal(lockHolderDead('77351-some-uuid', self, alive), false);
});

test('a refresh lock held by an exited process is taken over at once', () => {
  const db = openDb(':memory:');
  const self = processIdentity();
  const gone = lockOwner({ ...self, pid: 999_999, instance: 'old' });
  assert.ok(tryLock(db, 'refresh', gone, 60_000));
  assert.ok(tryLock(db, 'refresh', lockOwner(self), 60_000, lockHolderDead));
  // A live holder (the test runner's parent) keeps it.
  db.prepare('UPDATE locks SET owner = ?').run(
    lockOwner({ ...self, pid: process.ppid, instance: 'p' }),
  );
  assert.equal(tryLock(db, 'refresh', lockOwner(self), 60_000, lockHolderDead), false);
  db.close();
});

test('a run whose lock renewal fails is aborted', () => {
  const db = openDb(':memory:');
  const mine = lockOwner(processIdentity());
  assert.ok(tryLock(db, 'refresh', mine, 60_000));
  const controller = new AbortController();
  renewLock(db, mine, controller);
  assert.equal(controller.signal.aborted, false);
  db.prepare("UPDATE locks SET owner = 'someone|else', expires_at = ?").run(Date.now() + 60_000);
  renewLock(db, mine, controller);
  assert.equal(controller.signal.aborted, true);
  db.close();
});

test('a data directory the process cannot write is a clear start-up error', () => {
  const locked = path.join(dir, 'locked');
  mkdirSync(locked, { mode: 0o555 });
  chmodSync(locked, 0o555);
  try {
    assert.throws(
      () => checkDataDir(locked),
      (error: Error) =>
        error instanceof ConfigError &&
        error.message.includes(locked) &&
        error.message.includes(`uid ${process.getuid?.()}`) &&
        /chown/.test(error.message),
    );
    // A writable one passes, and a missing one is created.
    checkDataDir(path.join(dir, 'fresh', 'nested'));
  } finally {
    chmodSync(locked, 0o755);
  }
});

function withFile(content: unknown): ReturnType<typeof loadConfig> {
  const file = path.join(dir, `genres-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(content));
  return loadConfig({ ...base, SD_CONFIG_FILE: file });
}

test('genre definitions in the config file add, override and place definitions', async () => {
  const { bucketOf } = await import('../src/discovery/genre.ts');
  const config = withFile({
    genreDefinitions: [
      // A new definition placed ahead of Indie, so shoegaze leaves Indie.
      { name: 'Shoegaze', tags: ['shoegaze', 'dream pop'], before: 'Indie' },
      // An existing one, replaced where it stands.
      { name: 'Indie', tags: ['indie', 'jangle pop'] },
      // A new one with no place: lowest precedence.
      { name: 'City Pop', tags: ['city pop'] },
    ],
  });
  const names = config.vocabulary.names;
  assert.equal(names.indexOf('Shoegaze') + 1, names.indexOf('Indie'));
  assert.equal(names.at(-1), 'City Pop');
  assert.equal(names.length, 21);
  assert.equal(bucketOf('shoegaze', config.vocabulary), 'Shoegaze');
  assert.equal(bucketOf('dream pop', config.vocabulary), 'Shoegaze');
  assert.equal(bucketOf('twee pop', config.vocabulary), 'Pop', 'the override dropped "twee"');
  // "city pop" matches Pop's "pop" first: precedence decides, and a later definition loses.
  assert.equal(bucketOf('city pop', config.vocabulary), 'Pop');
  // Without a config file the shipped vocabulary is used.
  assert.equal(loadConfig(base).vocabulary.names.length, 19);
});

test('a bad genre definition is a config error naming it', () => {
  const refuse = (genreDefinitions: unknown, pattern: RegExp) => {
    const file = path.join(dir, `bad-genres-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify({ genreDefinitions }));
    assert.match(error({ SD_CONFIG_FILE: file }), pattern);
  };
  refuse(
    [{ name: 'Chill', tags: ['/[/'] }],
    /genre definition "Chill": "\/\[\/" is not a valid pattern/,
  );
  refuse(
    [{ name: 'Chill', tags: ['ambient'], before: 'Nowhere' }],
    /"Chill".*"Nowhere" is not a definition/,
  );
  refuse(
    [{ name: 'Chill', tags: ['ambient'], before: 'Pop', after: 'Rock' }],
    /"Chill".*either "before" or "after"/,
  );
  refuse({ name: 'Chill' }, /genreDefinitions must be a list/);
});

test('without a config file the genre playlists are the top four genres, as before', () => {
  assert.deepEqual(loadConfig(base).genrePlaylists, [
    { kind: 'auto', count: 4, size: 20, minTracks: 15 },
  ]);
  assert.deepEqual(loadConfig({ ...base, SD_GENRE_MODE: 'off' }).genrePlaylists, []);
  assert.deepEqual(
    loadConfig({ ...base, SD_GENRE_PLAYLISTS: '2', SD_GENRE_PLAYLIST_SIZE: '30' }).genrePlaylists,
    [{ kind: 'auto', count: 2, size: 30, minTracks: 15 }],
  );
});

test('a "genres" list in the config file is one genre playlist per name, with the old ids', () => {
  const config = withFile({ genres: ['hip hop', 'shoegaze'] });
  assert.deepEqual(
    config.genrePlaylists.map((spec) =>
      spec.kind === 'genre' ? [spec.id, spec.name, spec.genres, spec.minTracks] : spec.kind,
    ),
    [
      ['pl-discover-hip-hop', 'Discover: Hip Hop', ['Hip Hop'], 0],
      ['pl-discover-indie', 'Discover: Indie', ['Indie'], 0],
    ],
  );
});

test('"playlists" in the config file defines named and auto genre playlists', () => {
  const config = withFile({
    playlists: [
      { genre: 'Classic Rock' },
      { genre: 'R&B and Soul', size: 25 },
      {
        name: 'Chill',
        genres: ['Folk', 'Jazz'],
        years: { from: 1960 },
        color: '#3B6E8F',
        shared: true,
      },
      { auto: 'topGenres', count: 2 },
    ],
  });
  const [classic, rnb, chill, auto] = config.genrePlaylists;
  assert.deepEqual(classic, {
    kind: 'genre',
    id: 'pl-discover-classic-rock',
    name: 'Discover: Classic Rock',
    genres: ['Classic Rock'],
    years: null,
    size: 20,
    minTracks: 15,
    shared: false,
    color: null,
    seeds: 5,
    tagRadio: true,
  });
  assert.equal(rnb?.kind === 'genre' && rnb.id, 'pl-discover-r-b-and-soul');
  assert.equal(rnb?.kind === 'genre' && rnb.size, 25);
  assert.equal(chill?.kind === 'genre' && chill.id, 'pl-chill');
  assert.deepEqual(chill?.kind === 'genre' && chill.years, { from: 1960, to: null });
  assert.deepEqual(auto, { kind: 'auto', count: 2, size: 20, minTracks: 15 });
  // A playlist's colour becomes its cover colour.
  assert.deepEqual(config.covers.playlists.chill, { color: '#3B6E8F' });
});

test('a bad playlist definition is a config error naming it', () => {
  const refuse = (content: unknown, pattern: RegExp) => {
    const file = path.join(dir, `bad-playlists-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(content));
    assert.match(error({ SD_CONFIG_FILE: file }), pattern);
  };
  refuse(
    { playlists: [{ genre: 'Vaporwave' }] },
    /playlists\[0\]: "Vaporwave" is not a genre definition/,
  );
  refuse(
    { playlists: [{ genre: 'Rock' }, { genre: 'Rock' }] },
    /playlist "Discover: Rock": the id "pl-discover-rock" is already used/,
  );
  refuse(
    { playlists: [{ name: 'Weekly', genre: 'Rock', id: 'pl-discover-weekly' }] },
    /the id "pl-discover-weekly" is already used/,
  );
  refuse(
    { playlists: [{ genre: 'Rock', years: { from: 1990, to: 1980 } }] },
    /playlist "Discover: Rock": "years.from" is after "years.to"/,
  );
  refuse({ playlists: [{ genres: ['Rock', 'Pop'] }] }, /several genres needs a "name"/);
  refuse({ playlists: [{ genre: 'Rock' }], genres: ['Rock'] }, /both "playlists" and "genres"/);
  refuse(
    { genreDefinitions: [{ name: 'Chill', tags: [] }] },
    /genre definition "Chill": "tags" is empty/,
  );
});

test('a newReleases entry takes its defaults, a custom name and id, and refuses unknown keys', () => {
  const [plain] = withFile({ playlists: [{ newReleases: {} }] }).genrePlaylists;
  assert.deepEqual(plain, {
    kind: 'newReleases',
    id: 'pl-new-releases',
    name: 'New Releases',
    days: 7,
    size: 50,
    perArtist: 2,
    minListens: 1,
    recentListens: 5,
    recentDays: 365,
    fillFromYear: true,
    minTracks: 1,
    color: null,
  });
  const [renamed] = withFile({
    playlists: [
      { name: 'Release Radar', id: 'pl-release-radar', newReleases: { days: 14, perArtist: 1 } },
    ],
  }).genrePlaylists;
  assert.equal(renamed?.kind === 'newReleases' && renamed.id, 'pl-release-radar');
  assert.equal(renamed?.kind === 'newReleases' && renamed.days, 14);
  const file = path.join(dir, 'bad-new.json');
  writeFileSync(file, JSON.stringify({ playlists: [{ newReleases: { weeks: 1 } }] }));
  assert.match(error({ SD_CONFIG_FILE: file }), /"newReleases.weeks" is not a setting/);
  const [recent] = withFile({
    playlists: [{ newReleases: { recentListens: 0, recentDays: 90 } }],
  }).genrePlaylists;
  assert.equal(recent?.kind === 'newReleases' && recent.recentListens, 0);
  assert.equal(recent?.kind === 'newReleases' && recent.recentDays, 90);
  for (const [settings, message] of [
    [{ days: 91 }, /"newReleases.days" must be a whole number from 1 to 90/],
    [{ recentDays: 0 }, /"newReleases.recentDays" must be a whole number from 1 to 500/],
    [{ recentListens: 2.5 }, /"newReleases.recentListens" must be a whole number from 0 to 500/],
    [{ recentListens: '5' }, /"newReleases.recentListens" must be a whole number/],
  ] as const) {
    writeFileSync(file, JSON.stringify({ playlists: [{ newReleases: settings }] }));
    assert.match(error({ SD_CONFIG_FILE: file }), message);
  }
});

test('a fixed entry keeps its tracks in order and refuses what it cannot serve', () => {
  const [fifties] = withFile({
    playlists: [
      {
        name: 'Discover: 40s & 50s',
        fixed: [
          { artist: 'The Penguins', title: 'Earth Angel', year: 1954 },
          { artist: ' Elvis Presley ', title: 'Hound Dog' },
        ],
      },
    ],
  }).genrePlaylists;
  assert.deepEqual(fifties, {
    kind: 'fixed',
    id: 'pl-discover-40s-50s',
    name: 'Discover: 40s & 50s',
    tracks: [
      { artist: 'The Penguins', title: 'Earth Angel', year: 1954 },
      { artist: 'Elvis Presley', title: 'Hound Dog', year: null },
    ],
    color: null,
    energyOrder: false,
  });
  const file = path.join(dir, 'bad-fixed.json');
  const track = { artist: 'The Chords', title: 'Sh-Boom' };
  for (const [entry, message] of [
    [{ fixed: [track] }, /a "fixed" playlist needs a "name"/],
    [{ name: 'Oldies', fixed: [] }, /playlist "Oldies": "fixed" must list/],
    [{ name: 'Oldies', fixed: [{ artist: 'The Chords' }] }, /fixed\[0\]: "title" must be text/],
    [{ name: 'Oldies', fixed: [track, { ...track, title: 'sh boom' }] }, /is listed twice/],
    [{ name: 'Oldies', fixed: [{ ...track, year: 'old' }] }, /fixed\[0\]: "year" must be a year/],
    [{ name: 'Oldies', fixed: [{ ...track, album: 'x' }] }, /"album" is not a track setting/],
    [{ name: 'Oldies', fixed: [track], size: 20 }, /"size" is not a setting of a "fixed" entry/],
  ] as const) {
    writeFileSync(file, JSON.stringify({ playlists: [entry] }));
    assert.match(error({ SD_CONFIG_FILE: file }), message);
  }
});

test('the Last.fm key is read from the environment only', () => {
  assert.equal(loadConfig(base).lastfm.apiKey, null);
  assert.equal(loadConfig({ ...base, SD_LASTFM_API_KEY: 'abc' }).lastfm.apiKey, 'abc');
  assert.equal(loadConfig(base).lastfm.maxPlaycount, 5_000_000);
  assert.equal(loadConfig(base).lastfm.skipKnown, true);
  const file = path.join(dir, 'lastfm.json');
  writeFileSync(file, JSON.stringify({ settings: { SD_LASTFM_API_KEY: 'abc' } }));
  assert.match(
    error({ SD_CONFIG_FILE: file }),
    /SD_LASTFM_API_KEY is read from the environment only/,
  );
});
