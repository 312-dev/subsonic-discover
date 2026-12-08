import assert from 'node:assert/strict';
import { test } from 'node:test';

import { setLogSink } from '../src/log.ts';
import { ListenBrainzClient } from '../src/sources/listenbrainz.ts';

setLogSink(() => undefined);

test('a 429 response body is cancelled before the request is retried', async () => {
  let cancelled = 0;
  const responses = [
    () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('{"code":429}'));
          },
          cancel() {
            cancelled += 1;
          },
        }),
        { status: 429, headers: { 'X-RateLimit-Remaining': '5', 'X-RateLimit-Reset-In': '0' } },
      ),
    () => Response.json({ ok: true }),
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => (responses.shift() as () => Response)()) as typeof fetch;
  try {
    const lb = new ListenBrainzClient({ api: 'http://lb.test', labs: 'http://labs.test' });
    const body = await lb.get<{ ok: boolean }>('/anything');
    assert.deepEqual(body, { ok: true });
    assert.equal(cancelled, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});
