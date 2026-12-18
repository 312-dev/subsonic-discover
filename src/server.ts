#!/usr/bin/env node
/**
 * Entry point: `node dist/server.js`. Reads the configuration, starts the HTTP server and the
 * background work, and shuts down cleanly on SIGTERM and SIGINT.
 */
import { createApp } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { checkDataDir } from './db.ts';
import { logger, setLogLevel } from './log.ts';
import { VERSION } from './version.ts';

const log = logger('server');

function configure(): Config {
  try {
    const config = loadConfig();
    if (config.users.length === 0) {
      throw new ConfigError(
        'no user is configured: set SD_USER and SD_PASSWORD (or "users" in the config file)',
      );
    }
    checkDataDir(config.dataDir);
    return config;
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`configuration error: ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
}

const config = configure();
setLogLevel(config.logLevel);
log.info('starting', {
  version: VERSION,
  port: config.port,
  dataDir: config.dataDir,
  configFile: config.configFile ?? 'none',
  listenbrainzUser: config.listenbrainzUser ?? 'not set',
  library: config.libraryUrl ? 'configured' : 'not configured',
  hooks: config.hooks.length,
});
if (!config.listenbrainzUser) {
  log.warn(
    config.genrePlaylists.some((spec) => spec.kind === 'fixed')
      ? 'SD_LISTENBRAINZ_USER is not set; only the fixed playlists are built'
      : 'SD_LISTENBRAINZ_USER is not set; the API will answer with an empty catalog',
  );
}

const app = createApp(config);
const port = await app.listen();
log.info('listening', { url: `http://${config.host}:${port}/rest` });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  log.info('shutting down', { signal });
  const timer = setTimeout(() => process.exit(0), 10_000);
  timer.unref();
  await app.close();
  app.db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
