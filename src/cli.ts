#!/usr/bin/env node
/**
 * Command line: `node dist/cli.js <command>`.
 *
 *   refresh                 run a discovery refresh now, in this process
 *   status                  print the last refresh, playlists and hook delivery counts
 *   deliveries [--failed] [--limit N]
 *                           list recent hook deliveries (newest first)
 *   check-config            validate the configuration and print a summary
 *
 * Commands use the same environment variables and data directory as the server, and can run
 * while the server is up: the database is shared, a refresh lock stops two refreshes running
 * at once, and the server picks up a cycle the CLI commits within a few seconds.
 */
import { Catalog, latestCycle } from './catalog/store.ts';
import { ConfigError, loadConfig } from './config.ts';
import { checkDataDir, openDb } from './db.ts';
import { HookDispatcher, listDeliveries } from './hooks/dispatcher.ts';
import { setLogLevel } from './log.ts';
import { createServices, RefreshBusyError, RefreshJob } from './refresh.ts';
import { readListenState } from './sources/listen-index.ts';
import { VERSION } from './version.ts';

const USAGE = `subsonic-discover ${VERSION}

usage: subsonic-discover <command>

commands:
  refresh                         run a discovery refresh now
  status                          show the last refresh and playlists
  deliveries [--failed] [--limit N]
                                  list recent hook deliveries
  check-config                    validate the configuration
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuration error: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  setLogLevel(config.logLevel);

  if (command === 'check-config') {
    process.stdout.write(
      [
        `configuration is valid`,
        `  data dir:          ${config.dataDir}`,
        `  config file:       ${config.configFile ?? 'none'}`,
        `  users:             ${config.users.map((user) => user.username).join(', ') || 'none (the API will refuse every request)'}`,
        `  ListenBrainz user: ${config.listenbrainzUser ?? 'not set'}`,
        `  library server:    ${config.libraryUrl ?? 'not set'}`,
        `  refresh:           ${config.refreshDay === 'daily' ? 'daily' : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][config.refreshDay]} at ${config.refreshHour}:00`,
        `  genre playlists:   ${config.genreMode}${config.genreMode === 'list' ? ` (${config.genres.join(', ')})` : ''}`,
        `  hooks:             ${config.hooks.map((hook) => `${hook.name} -> ${hook.events.join('/')}`).join('; ') || 'none'}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  try {
    checkDataDir(config.dataDir);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuration error: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  const db = openDb(config.dataDir);
  try {
    if (command === 'refresh') {
      const catalog = new Catalog(db);
      const hooks = new HookDispatcher(db, config.hooks, {
        maxAttempts: config.hookMaxAttempts,
        retentionDays: config.hookRetentionDays,
      });
      const job = new RefreshJob({
        db,
        config,
        catalog,
        hooks,
        services: createServices(db, config),
      });
      try {
        const stats = await job.start('cli');
        process.stdout.write(`refresh committed in ${Math.round(stats.durationMs / 1000)} s\n`);
        for (const [name, count] of Object.entries(stats.playlists)) {
          process.stdout.write(`  ${name}: ${count}\n`);
        }
        process.stdout.write(
          `  songs in catalog: ${stats.songCount} (was ${stats.previousSongCount})\n`,
        );
        return 0;
      } catch (error) {
        if (error instanceof RefreshBusyError) {
          process.stderr.write('a refresh is already running (in the server or another command)\n');
          return 3;
        }
        process.stderr.write(`refresh failed: ${(error as Error).message}\n`);
        return 1;
      }
    }
    if (command === 'status') {
      const cycle = latestCycle(db);
      const listen = config.listenbrainzUser ? readListenState(db, config.listenbrainzUser) : null;
      const out = {
        lastRefresh: cycle ? new Date(cycle.finishedAt).toISOString() : null,
        playlists:
          cycle?.playlists.map((playlist) => ({
            name: playlist.name,
            songs: playlist.trackIds.length,
          })) ?? [],
        stats: cycle?.stats ?? null,
        history: listen,
        deliveries: new HookDispatcher(db, [], { maxAttempts: 1 }).counts(),
      };
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    if (command === 'deliveries') {
      const failed = rest.includes('--failed');
      const limitIndex = rest.indexOf('--limit');
      const limit = limitIndex === -1 ? 20 : Number(rest[limitIndex + 1]) || 20;
      const rows = listDeliveries(db, { status: failed ? 'failed' : undefined, limit });
      if (rows.length === 0) {
        process.stdout.write('no deliveries\n');
      }
      for (const row of rows) {
        process.stdout.write(
          `#${row.id} ${new Date(row.created_at).toISOString()} ${row.hook} ${row.event} ${row.status} ` +
            `attempts=${row.attempts}${row.last_status ? ` http=${row.last_status}` : ''}${row.last_error ? ` error="${row.last_error}"` : ''}\n`,
        );
      }
      return 0;
    }
    process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
    return 1;
  } finally {
    db.close();
  }
}

process.exitCode = await main(process.argv.slice(2));
