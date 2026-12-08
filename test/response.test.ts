import assert from 'node:assert/strict';
import { test } from 'node:test';

import { errorBody, okBody } from '../src/subsonic/response.ts';
import { find, parseXml } from './helpers/xml.ts';

test('the JSON envelope carries status, version, type, serverVersion and openSubsonic', () => {
  const { body, contentType } = okBody({ license: { valid: true } }, 'json');
  assert.match(contentType, /application\/json/);
  const parsed = JSON.parse(body)['subsonic-response'];
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.version, '1.16.1');
  assert.equal(parsed.type, 'subsonic-discover');
  assert.equal(parsed.openSubsonic, true);
  assert.deepEqual(parsed.license, { valid: true });
});

test('XML maps scalars to attributes, arrays to repeated elements and value to text', () => {
  const { body, contentType } = okBody(
    {
      genres: {
        genre: [
          { songCount: 2, albumCount: 1, value: 'R&B <Soul>' },
          { songCount: 1, albumCount: 1, value: 'Rock' },
        ],
      },
      user: { username: 'a"b', folder: [1, 2] },
      empty: {},
    },
    'xml',
  );
  assert.match(contentType, /text\/xml/);
  const root = parseXml(body);
  assert.equal(root.name, 'subsonic-response');
  assert.equal(root.attrs.xmlns, 'http://subsonic.org/restapi');
  assert.equal(root.attrs.status, 'ok');
  assert.equal(root.attrs.openSubsonic, 'true');
  const genres = find(find(root, 'genres')[0]!, 'genre');
  assert.equal(genres.length, 2);
  assert.equal(genres[0]?.text, 'R&B <Soul>');
  assert.equal(genres[0]?.attrs.songCount, '2');
  const user = find(root, 'user')[0]!;
  assert.equal(user.attrs.username, 'a"b');
  assert.deepEqual(
    find(user, 'folder').map((node) => node.text),
    ['1', '2'],
  );
});

test('JSON carries & and quotes as plain characters; only XML escapes them', () => {
  const name = 'Discover: R&B and Soul "x" <y>';
  const json = okBody({ playlist: { name } }, 'json').body;
  assert.ok(json.includes('Discover: R&B and Soul'));
  assert.ok(!json.includes('&amp;'));
  assert.equal(JSON.parse(json)['subsonic-response'].playlist.name, name);
  const xml = okBody({ playlist: { name } }, 'xml').body;
  assert.ok(xml.includes('R&amp;B'));
  assert.equal(find(parseXml(xml), 'playlist')[0]?.attrs.name, name);
});

test('errors are well formed in both formats', () => {
  const xml = parseXml(errorBody(40, 'Wrong username or password', 'xml').body);
  assert.equal(xml.attrs.status, 'failed');
  assert.equal(find(xml, 'error')[0]?.attrs.code, '40');
  const json = JSON.parse(errorBody(70, 'Not found', 'json').body)['subsonic-response'];
  assert.deepEqual(json.error, { code: 70, message: 'Not found' });
});

test('characters that are illegal in XML are stripped rather than breaking the document', () => {
  const root = parseXml(okBody({ song: { title: 'bad\u0001char' } }, 'xml').body);
  assert.equal(find(root, 'song')[0]?.attrs.title, 'badchar');
});

test('the test parser rejects malformed XML', () => {
  assert.throws(() => parseXml('<a><b></a></b>'));
  assert.throws(() => parseXml('<a x=1/>'));
  assert.throws(() => parseXml('<a>Tom & Jerry</a>'));
});
