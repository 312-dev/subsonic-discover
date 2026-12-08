/**
 * Subsonic authentication: `u`+`p` (plain or `enc:` hex), `u`+`t`+`s` (token = md5(password +
 * salt)) and the OpenSubsonic `apiKey`. Every comparison is constant time.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import type { UserConfig } from '../config.ts';
import { ErrorCode, SubsonicApiError } from './response.ts';

/** Constant-time string equality: both sides are hashed first so lengths always match. */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function decodePassword(p: string): string {
  if (!p.startsWith('enc:')) {
    return p;
  }
  const hex = p.slice(4);
  if (!/^([0-9a-f]{2})*$/i.test(hex)) {
    throw new SubsonicApiError(ErrorCode.WrongCredentials, 'Wrong username or password');
  }
  return Buffer.from(hex, 'hex').toString('utf8');
}

export interface AuthParams {
  u?: string;
  p?: string;
  t?: string;
  s?: string;
  apiKey?: string;
}

/** Returns the authenticated user or throws a Subsonic error with the right code. */
export function authenticate(params: AuthParams, users: UserConfig[]): UserConfig {
  if (params.apiKey !== undefined) {
    if (params.u !== undefined || params.p !== undefined || params.t !== undefined) {
      throw new SubsonicApiError(
        ErrorCode.ConflictingAuth,
        'Multiple conflicting authentication mechanisms provided',
      );
    }
    let match: UserConfig | undefined;
    for (const user of users) {
      // Every key is compared, so the time taken does not reveal which user matched.
      if (user.apiKey && safeEqual(user.apiKey, params.apiKey)) {
        match = user;
      }
    }
    if (!match) {
      throw new SubsonicApiError(ErrorCode.InvalidApiKey, 'Invalid API key');
    }
    return match;
  }
  if (!params.u) {
    throw new SubsonicApiError(ErrorCode.MissingParameter, 'Required parameter is missing: u');
  }
  const user = users.find(
    (candidate) => candidate.username.toLowerCase() === params.u?.toLowerCase(),
  );
  if (params.t !== undefined || params.s !== undefined) {
    if (!params.t || !params.s) {
      throw new SubsonicApiError(
        ErrorCode.MissingParameter,
        'Token authentication needs both t and s',
      );
    }
    const expected = createHash('md5')
      .update((user?.password ?? '') + params.s)
      .digest('hex');
    if (!safeEqual(expected, params.t.toLowerCase()) || !user) {
      throw new SubsonicApiError(ErrorCode.WrongCredentials, 'Wrong username or password');
    }
    return user;
  }
  if (params.p !== undefined) {
    const password = decodePassword(params.p);
    if (!safeEqual(user?.password ?? '', password) || !user) {
      throw new SubsonicApiError(ErrorCode.WrongCredentials, 'Wrong username or password');
    }
    return user;
  }
  throw new SubsonicApiError(
    ErrorCode.MissingParameter,
    'Required parameter is missing: p, t or apiKey',
  );
}
