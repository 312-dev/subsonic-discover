import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Catalog } from '../src/catalog/store.ts';
import type { Track } from '../src/catalog/types.ts';
import { setLogSink } from '../src/log.ts';
import { CoverService } from '../src/subsonic/cover.ts';
import { HostAllowlist } from '../src/upstream.ts';

setLogSink(() => undefined);

test('a cached cover that vanishes before it is read is rendered again', async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'sd-cover-'));
  try {
    const covers = new CoverService({
      cacheDir,
      cacheMb: 10,
      badge: true,
      badgePosition: 'bottom-left',
      previewSeconds: 30,
      hosts: new HostAllowlist([]),
    });
    const track = { id: 'tr-1', artworkUrl: null } as unknown as Track;
    const catalog = {
      playlist: () => undefined,
      song: (id: string) => (id === 'tr-1' ? track : undefined),
      album: () => undefined,
      artist: () => undefined,
    } as unknown as Catalog;
    const first = await covers.cover(catalog, 'tr-1', 100, () => null);
    assert.ok(first);
    const [name] = readdirSync(cacheDir);
    assert.ok(name);
    // The file is gone between the existence check and the read; a directory in its place
    // makes the read fail every time, which is what an eviction race does once.
    unlinkSync(path.join(cacheDir, name));
    mkdirSync(path.join(cacheDir, name));
    const second = await covers.cover(catalog, 'tr-1', 100, () => null);
    assert.ok(second && second[0] === 0xff && second[1] === 0xd8);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
