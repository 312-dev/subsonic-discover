import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ConfigError, ENV_VARS, loadConfig } from '../src/config.ts';
import { openDb, tryLock } from '../src/db.ts';
import { lockHolderDead } from '../src/refresh.ts';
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

test('a refresh lock held by an exited process is taken over at once', () => {
  const db = openDb(':memory:');
  assert.ok(tryLock(db, 'refresh', `${hostname()}:999999:old`, 60_000));
  assert.ok(tryLock(db, 'refresh', `${hostname()}:${process.pid}:new`, 60_000, lockHolderDead));
  // A live holder (the test runner's parent) keeps it.
  db.prepare('UPDATE locks SET owner = ?').run(`${hostname()}:${process.ppid}:other`);
  assert.equal(
    tryLock(db, 'refresh', `${hostname()}:${process.pid}:third`, 60_000, lockHolderDead),
    false,
  );
  // A holder on another host keeps it until it expires.
  db.prepare('UPDATE locks SET owner = ?').run('elsewhere:1:x');
  assert.equal(
    tryLock(db, 'refresh', `${hostname()}:${process.pid}:fourth`, 60_000, lockHolderDead),
    false,
  );
  db.close();
});
