import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig } from '../src/config.ts';
import { HostAllowlist, upstreamHosts } from '../src/upstream.ts';

test('the allowlist matches exact hosts and wildcard subdomains only', () => {
  const allow = new HostAllowlist(['*.mzstatic.com', 'itunes.apple.com', '127.0.0.1:9000']);
  assert.equal(allow.allows('https://is1-ssl.mzstatic.com/image/a.jpg'), true);
  assert.equal(allow.allows('https://mzstatic.com/a.jpg'), false);
  assert.equal(allow.allows('https://evilmzstatic.com/a.jpg'), false);
  assert.equal(allow.allows('https://mzstatic.com.evil.test/a.jpg'), false);
  assert.equal(allow.allows('https://itunes.apple.com/lookup'), true);
  assert.equal(allow.allows('http://127.0.0.1:9000/audio'), true);
  assert.equal(allow.allows('http://127.0.0.1:9001/audio'), false);
  assert.equal(allow.allows('file:///etc/passwd'), false);
  assert.equal(allow.allows('not a url'), false);
});

test('the default hosts are Apple, plus Deezer only when the fallback is on', () => {
  const base = { SD_DATA_DIR: '/tmp', SD_USER: 'a', SD_PASSWORD: 'b' };
  const apple = upstreamHosts(loadConfig(base));
  assert.equal(apple.allows('https://audio-ssl.itunes.apple.com/itunes-assets/a.m4a'), true);
  assert.equal(apple.allows('https://is3-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg'), true);
  assert.equal(apple.allows('https://cdnt-preview.dzcdn.net/api/1/a.mp3'), false);
  const deezer = upstreamHosts(loadConfig({ ...base, SD_PREVIEW_DEEZER: 'true' }));
  assert.equal(deezer.allows('https://cdnt-preview.dzcdn.net/api/1/a.mp3'), true);
  assert.equal(deezer.allows('https://e-cdns-images.dzcdn.net/images/cover/a.jpg'), true);
  // An API override (a mirror, or a test server) is reachable too.
  const mirror = upstreamHosts(loadConfig({ ...base, SD_ITUNES_API: 'http://127.0.0.1:9000' }));
  assert.equal(mirror.allows('http://127.0.0.1:9000/audio/1.m4a'), true);
});
