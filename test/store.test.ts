import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Catalog } from '../src/catalog/store.ts';
import { openDb } from '../src/db.ts';

test('a stored playlist with no tracks is not served', () => {
  const db = openDb(':memory:');
  db.prepare(
    "INSERT INTO cycles (id, started_at, finished_at, status) VALUES (1, 0, 1, 'committed')",
  ).run();
  db.prepare(
    "INSERT INTO playlists (cycle_id, id, name, position) VALUES (1, 'pl-earlier-picks', 'Earlier picks', 0)",
  ).run();
  const catalog = new Catalog(db);
  catalog.reload();
  assert.deepEqual(catalog.playlists, []);
  db.close();
});
