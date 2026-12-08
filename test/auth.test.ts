import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { authenticate } from '../src/subsonic/auth.ts';
import { SubsonicApiError } from '../src/subsonic/response.ts';

const users = [
  { username: 'alice', password: 'sesame', apiKey: 'key-alice' },
  { username: 'bob', password: 'hunter2' },
];

const code = (work: () => unknown): number => {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof SubsonicApiError);
    return error.code;
  }
  return -1;
};

test('plain password, enc: hex password, token and api key all authenticate', () => {
  assert.equal(authenticate({ u: 'alice', p: 'sesame' }, users).username, 'alice');
  assert.equal(
    authenticate({ u: 'alice', p: `enc:${Buffer.from('sesame').toString('hex')}` }, users).username,
    'alice',
  );
  const salt = 'c19b2d';
  const token = createHash('md5').update(`hunter2${salt}`).digest('hex');
  assert.equal(authenticate({ u: 'bob', t: token, s: salt }, users).username, 'bob');
  assert.equal(authenticate({ u: 'BOB', t: token.toUpperCase(), s: salt }, users).username, 'bob');
  assert.equal(authenticate({ apiKey: 'key-alice' }, users).username, 'alice');
});

test('wrong credentials are code 40, missing ones code 10', () => {
  assert.equal(
    code(() => authenticate({ u: 'alice', p: 'wrong' }, users)),
    40,
  );
  assert.equal(
    code(() => authenticate({ u: 'nobody', p: 'sesame' }, users)),
    40,
  );
  assert.equal(
    code(() => authenticate({ u: 'bob', t: 'deadbeef', s: 'x' }, users)),
    40,
  );
  assert.equal(
    code(() => authenticate({ u: 'alice', p: 'enc:zz' }, users)),
    40,
  );
  assert.equal(
    code(() => authenticate({ p: 'sesame' }, users)),
    10,
  );
  assert.equal(
    code(() => authenticate({ u: 'alice' }, users)),
    10,
  );
  assert.equal(
    code(() => authenticate({ u: 'bob', t: 'abc' }, users)),
    10,
  );
});

test('api key errors: unknown key is 44, mixing mechanisms is 43', () => {
  assert.equal(
    code(() => authenticate({ apiKey: 'nope' }, users)),
    44,
  );
  assert.equal(
    code(() => authenticate({ apiKey: 'key-alice', u: 'alice' }, users)),
    43,
  );
});
