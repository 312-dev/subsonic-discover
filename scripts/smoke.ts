/**
 * Live smoke run against the real services (needs network; not part of `npm test`).
 *
 *   npm run smoke -- <listenbrainz-username> [data-dir]
 *
 * Runs one full refresh for the user with no library server and prints the playlists it
 * produced. The data directory defaults to `data/smoke`; reusing it makes later runs fast
 * (history walk and preview lookups are cached).
 */
import path from 'node:path';

import { Catalog } from '../src/catalog/store.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { HookDispatcher } from '../src/hooks/dispatcher.ts';
import { createServices, RefreshJob } from '../src/refresh.ts';

const user = process.argv[2];
if (!user) {
  process.stderr.write('usage: npm run smoke -- <listenbrainz-username> [data-dir]\n');
  process.exit(1);
}
const dataDir = path.resolve(process.argv[3] ?? 'data/smoke');

const env: NodeJS.ProcessEnv = {};
for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith('SD_')) {
    env[key] = value;
  }
}
Object.assign(env, {
  SD_DATA_DIR: dataDir,
  SD_LISTENBRAINZ_USER: user,
  SD_LOG_LEVEL: process.env.SD_LOG_LEVEL ?? 'info',
  SD_CONFIG_FILE: '',
});
const config = loadConfig(env);
const db = openDb(config.dataDir);
const catalog = new Catalog(db);
const hooks = new HookDispatcher(db, [], { maxAttempts: 1 });
const job = new RefreshJob({ db, config, catalog, hooks, services: createServices(db, config) });

const stats = await job.start('smoke');
catalog.reload();
const minutes = (stats.durationMs / 60000).toFixed(1);
process.stdout.write(`\nrefresh for ${user} took ${minutes} min\n`);
process.stdout.write(
  `candidates: ${stats.candidatesTotal} merged; by source ${JSON.stringify(stats.candidatesBySource)}\n`,
);
process.stdout.write(`filtered: ${JSON.stringify(stats.filtered)}\n`);
const { resolved, missed, cached } = stats.previews;
const rate = resolved + missed > 0 ? Math.round((resolved / (resolved + missed)) * 100) : 0;
process.stdout.write(
  `previews: ${resolved} resolved, ${missed} missed (${rate}% hit rate), ${cached} from cache\n`,
);
process.stdout.write(`requests: ${JSON.stringify(stats.requests)}\n`);
if (stats.warnings.length > 0) {
  process.stdout.write(`warnings:\n  ${stats.warnings.join('\n  ')}\n`);
}
process.stdout.write(`songs in catalog: ${stats.songCount} (was ${stats.previousSongCount})\n\n`);
for (const playlist of catalog.playlists) {
  process.stdout.write(`${playlist.name} (${playlist.trackIds.length})\n`);
  for (const id of playlist.trackIds) {
    const track = catalog.song(id);
    if (track) {
      process.stdout.write(
        `  ${track.artist} - ${track.title}  [${track.genre ?? '?'}; ${track.source}]\n`,
      );
    }
  }
}
db.close();
