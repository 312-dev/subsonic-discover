/**
 * `subsonic-discover classify`: the exact explanation it prints, for tags given on the
 * command line and for a recording looked up on ListenBrainz.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  artistName,
  genreOf,
  recordingMbid,
  startFakeWorld,
  trackTitle,
  worldEnv,
  type FakeWorld,
} from './helpers/fake-world.ts';

const cli = path.resolve(import.meta.dirname, '../src/cli.ts');
const dir = mkdtempSync(path.join(tmpdir(), 'sd-classify-'));
let world: FakeWorld;

before(async () => {
  world = await startFakeWorld({ owned: [], heard: [] });
});
after(async () => {
  await world.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs the CLI without blocking: the fake ListenBrainz answers from this process. */
function classify(
  args: string[],
  config?: unknown,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = { ...process.env, ...worldEnv(world, dir) } as Record<
    string,
    string
  >;
  if (config) {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    env.SD_CONFIG_FILE = file;
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, 'classify', ...args], { env }, (error, stdout, stderr) => {
      resolve({ status: error ? Number(error.code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('classify explains tags given on the command line, the era claim included', async () => {
  // Andrew Gold, "Lonely Boy": pop leads, soft rock is present, and the song is from 1976.
  const run = await classify([
    '--tags',
    'recording: pop 4, soft rock 2, ballad 1; release group: soft rock 2, rock 1, pop 1, pop rock 1; artist: rock 1',
    '--year',
    '1976',
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    run.stdout,
    [
      'tags',
      '  recording     pop 4 (Pop), soft rock 2 (Classic Rock), ballad 1 (no definition)',
      '  release group soft rock 2 (Classic Rock), rock 1 (Rock, sides with a child), pop 1 (Pop), pop rock 1 (Pop)',
      '  artist        rock 1 (Rock, sides with a child)',
      'year 1976 (given)',
      'votes (strongest tag per scope; recording x3, release group x2, artist x1)',
      '  Pop             14  (sum 16)',
      '  Classic Rock    13  (sum 13)',
      'leader Pop',
      "claimed by Classic Rock (from Pop: year 1976 is before 1990 and its own Classic Rock vote 10 is 71% of Pop's, at least 5%)",
      'bucket Classic Rock',
      'playlists Discover: Classic Rock, when Classic Rock is among your top 4 genres',
      '',
    ].join('\n'),
  );
  // The same tags dated 1996 stay in Pop.
  assert.match(
    (await classify(['--tags', 'recording: pop 4, soft rock 2', '--year', '1996'])).stdout,
    /^bucket Pop$/m,
  );
});

test('classify names the configured playlist a record feeds, and looks up a recording', async () => {
  const config = { playlists: [{ genre: 'Classic Rock' }, { genre: 'Pop' }] };
  const run = await classify(['--tags', 'recording: soft rock 3'], config);
  assert.match(run.stdout, /^playlists Discover: Classic Rock \(pl-discover-classic-rock\)$/m);

  const mbid = recordingMbid(3, 1);
  const looked = await classify(['--mbid', mbid]);
  assert.equal(looked.status, 0, looked.stderr);
  assert.match(
    looked.stdout,
    new RegExp(`^recording ${mbid} ${artistName(3)} - ${trackTitle(3, 1)}$`, 'm'),
  );
  assert.match(looked.stdout, new RegExp(`^  artist        ${genreOf(3)} 3 \\(`, 'm'));
});

test('classify says when a year may be a reissue and a claim is left unapplied', async () => {
  const run = await classify(['--tags', 'recording: pop 4, soft rock 2']);
  assert.match(run.stdout, /^year unknown$/m);
  assert.match(
    run.stdout,
    /^year uncertain: Classic Rock's claim on Pop needs the first-release year, so it is not applied$/m,
  );
  assert.match(run.stdout, /^bucket Pop$/m);
});

test('classify refuses a call without tags or a recording', async () => {
  const run = await classify([]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /classify needs --tags or --mbid/);
});
