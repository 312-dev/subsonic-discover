#!/usr/bin/env node
/**
 * Command line: `node dist/cli.js <command>`.
 *
 *   refresh                 run a discovery refresh now, in this process
 *   status                  print the last refresh, playlists and hook delivery counts
 *   deliveries [--failed] [--limit N]
 *                           list recent hook deliveries (newest first)
 *   check-config            validate the configuration and print a summary
 *   cover [--template NAME|PATH] [--playlist ID] [--size N] [--out FILE] [--sample]
 *                           draw a playlist cover; --sample uses generated sample art
 *
 * Commands use the same environment variables and data directory as the server, and can run
 * while the server is up: the database is shared, a refresh lock stops two refreshes running
 * at once, and the server picks up a cycle the CLI commits within a few seconds.
 */
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

import { Catalog, latestCycle } from './catalog/store.ts';
import { ConfigError, loadConfig } from './config.ts';
import type { GenrePlaylistSpec } from './discovery/build.ts';
import { candidateYears, fromMetadata } from './discovery/candidates.ts';
import { decideBucket } from './discovery/genre.ts';
import { explainBucket, parseTagArgument } from './discovery/explain.ts';
import { checkDataDir, openDb } from './db.ts';
import { HookDispatcher, listDeliveries } from './hooks/dispatcher.ts';
import { renderTemplate } from './covers/render.ts';
import { samplePlaylist, SAMPLE_PLAYLISTS } from './covers/sample.ts';
import type { TemplateError } from './covers/template.ts';
import { NO_TEMPLATE, TemplateStore } from './covers/templates.ts';
import { setLogLevel } from './log.ts';
import { PREVIEW_SECONDS } from './subsonic/api.ts';
import { CoverService } from './subsonic/cover.ts';
import { upstreamHosts } from './upstream.ts';
import { createServices, RefreshBusyError, RefreshJob } from './refresh.ts';
import {
  AUTO_UNIT,
  scheduleGroups,
  scheduleOfPlaylist,
  unitOfPlaylist,
  units,
  type RefreshScope,
} from './discovery/schedules.ts';
import { formatSchedule, nextRun, parseScheduleDay, scheduleKey } from './scheduler.ts';
import { readListenState } from './sources/listen-index.ts';
import { ListenBrainzClient } from './sources/listenbrainz.ts';
import { MusicBrainzClient } from './sources/musicbrainz.ts';
import { VERSION } from './version.ts';
import { bankStock, runReplenish } from './bank/replenish.ts';

const USAGE = `subsonic-discover ${VERSION}

usage: subsonic-discover <command>

commands:
  refresh [--playlist ID]... [--schedule DAY]
                                  rebuild every playlist now, or only the named playlists
                                  or the playlists on one schedule (e.g. fri or fri-05)
  replenish [--budget N]          refill the candidate bank for the genre playlists, the
                                  emptiest bucket first, within N outside requests
                                  (default SD_BANK_BUDGET)
  status                          show the last refresh, playlists and bank stock
  deliveries [--failed] [--limit N]
                                  list recent hook deliveries
  check-config                    validate the configuration
  classify --tags TAGS | --mbid MBID [--year N]
                                  show which genre a record lands in and why
      --tags TAGS                 e.g. "recording: pop 4, soft rock 2; artist: rock 1"
      --mbid MBID                 a recording, with its tags read from ListenBrainz
      --year N                    release year (default: ListenBrainz's for --mbid)
  cover [options]                 draw a playlist cover to a file
      --template NAME|PATH        template (default: the configured one)
      --playlist ID               playlist id, e.g. discover-rock (default: the first)
      --size N                    pixels, 32 to 1500 (default 600)
      --out FILE                  .png or .jpg (default cover-<playlist>-<template>.png)
      --sample                    use generated sample art instead of the catalog
`;

/** Each schedule and the playlists on it, for `check-config`. */
function describeSchedules(config: Config): string {
  return scheduleGroups(config)
    .map((schedule) => {
      const names = units(config)
        .filter((entry) => scheduleKey(entry.schedule) === scheduleKey(schedule))
        .map((entry) => (entry.unit === AUTO_UNIT ? 'top genres' : entry.unit));
      return `${formatSchedule(schedule)} (${names.join(', ')})`;
    })
    .join('; ');
}

/** `refresh`'s options as a scope: --playlist ID (repeatable) or --schedule DAY[-HH]. */
function refreshScope(args: string[], config: Config): RefreshScope {
  const ids: string[] = [];
  let schedule: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1];
    if (args[index] === '--playlist' && value) {
      ids.push(value);
      index += 1;
    } else if (args[index] === '--schedule' && value) {
      schedule = value;
      index += 1;
    } else {
      throw new Error(`refresh: unknown option "${args[index]}"\n${USAGE}`);
    }
  }
  if (ids.length > 0 && schedule) {
    throw new Error('refresh: give --playlist or --schedule, not both');
  }
  if (ids.length > 0) {
    for (const id of ids) {
      if (unitOfPlaylist(id, config) === null) {
        throw new Error(`refresh: no playlist "${id}" is configured`);
      }
    }
    return { kind: 'playlists', ids };
  }
  if (schedule) {
    const [dayText, hourText] = schedule.split('-');
    const day = parseScheduleDay(dayText ?? '');
    const keys = scheduleGroups(config)
      .filter(
        (group) => group.day === day && (hourText === undefined || group.hour === Number(hourText)),
      )
      .map(scheduleKey);
    if (keys.length === 0) {
      throw new Error(
        `refresh: no playlist resets on "${schedule}"; the schedules are ${describeSchedules(config)}`,
      );
    }
    return { kind: 'schedules', keys };
  }
  return { kind: 'all' };
}

/**
 * The AI review's latest verdict on a recording, from the cache of an earlier refresh, as
 * lines for `classify`; empty when it was never reviewed or there is no database yet.
 */
function reviewedAs(dataDir: string, mbid: string): string {
  if (!existsSync(path.join(dataDir, 'subsonic-discover.db'))) {
    return '';
  }
  const db = openDb(dataDir);
  try {
    const row = db
      .prepare(
        'SELECT model, verdict, created_at FROM ai_verdicts WHERE key = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(mbid) as { model: string; verdict: string; created_at: number } | undefined;
    if (!row) {
      return '';
    }
    const verdict = JSON.parse(row.verdict) as {
      bucket: string | null;
      reason: string;
      confidence: string;
    };
    const where = verdict.bucket ? `belongs in ${verdict.bucket}` : 'fits none of the playlists';
    const when = new Date(row.created_at).toISOString().slice(0, 10);
    return `AI review (${row.model}, ${when}): ${where}, ${verdict.confidence} confidence: ${verdict.reason}\n`;
  } finally {
    db.close();
  }
}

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
        `  refresh:           ${describeSchedules(config)}`,
        `  genre playlists:   ${describePlaylists(config.genrePlaylists)}`,
        `  cover template:    ${describeTemplate(config.covers.template, new TemplateStore(path.join(config.dataDir, 'templates')))}`,
        `  hooks:             ${config.hooks.map((hook) => `${hook.name} -> ${hook.events.join('/')}`).join('; ') || 'none'}`,
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (command === 'classify') {
    return classify(rest, config);
  }

  if (command === 'cover' && rest.includes('--sample')) {
    return cover(rest, config, null);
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
      let scope: RefreshScope;
      try {
        scope = refreshScope(rest, config);
      } catch (error) {
        process.stderr.write(`${(error as Error).message}\n`);
        return 2;
      }
      try {
        const stats = await job.start('cli', scope);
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
          const until = new Date(error.until).toISOString();
          process.stderr.write(
            `a refresh is already running (in the server or another command); if that process ` +
              `is gone (a removed container), its lock expires at ${until}\n`,
          );
          return 3;
        }
        process.stderr.write(`refresh failed: ${(error as Error).message}\n`);
        return 1;
      }
    }
    if (command === 'replenish') {
      const index = rest.indexOf('--budget');
      const budget = index === -1 ? config.bank.budget : Number(rest[index + 1]);
      if (!Number.isInteger(budget) || budget < 0) {
        process.stderr.write('--budget must be a whole number of requests\n');
        return 2;
      }
      try {
        const stats = await runReplenish(
          { db, config, services: createServices(db, config) },
          budget,
        );
        process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
        return 0;
      } catch (error) {
        if (error instanceof RefreshBusyError) {
          process.stderr.write('a refresh or replenish is running; try again when it ends\n');
          return 3;
        }
        process.stderr.write(`replenish failed: ${(error as Error).message}\n`);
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
            lastReset: new Date(playlist.builtAt ?? cycle.finishedAt).toISOString(),
            nextReset: (() => {
              const schedule = scheduleOfPlaylist(playlist.id, config);
              return nextRun(new Date(), schedule.day, schedule.hour).toISOString();
            })(),
            from: cycle.stats?.provenance?.[playlist.name] ?? null,
            stock: cycle.stats?.depth?.[playlist.name] ?? null,
          })) ?? [],
        bank: config.bank.enabled ? bankStock(db, config) : null,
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
    if (command === 'cover') {
      return await cover(rest, config, db);
    }
    process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
    return 1;
  } finally {
    db.close();
  }
}

function describeTemplate(name: string, store: TemplateStore): string {
  if (name === NO_TEMPLATE) {
    return 'none (plain 2x2 mosaic)';
  }
  const dir = store.locate(name);
  if (!dir) {
    return `${name} NOT FOUND (covers fall back to the built-in duotone)`;
  }
  try {
    const template = store.load(dir);
    return `${template.name} ${template.version} (${dir})`;
  } catch (error) {
    return `${name} BROKEN: ${(error as Error).message} (covers fall back to the built-in duotone)`;
  }
}

type Config = ReturnType<typeof loadConfig>;

/** `cover`: one playlist cover to a file, from the catalog or from sample art. */
async function cover(args: string[], config: Config, db: ReturnType<typeof openDb> | null) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        template: { type: 'string' },
        playlist: { type: 'string' },
        size: { type: 'string', default: '600' },
        out: { type: 'string' },
        sample: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
  const size = Number(values.size);
  if (!Number.isInteger(size) || size < 32 || size > 1500) {
    process.stderr.write('--size must be a whole number from 32 to 1500\n');
    return 1;
  }
  const store = new TemplateStore(path.join(config.dataDir, 'templates'));
  const name = values.template ?? config.covers.template;
  const key = values.playlist?.replace(/^pl-/, '');
  let template = null;
  if (name !== NO_TEMPLATE) {
    const dir = store.locate(name);
    if (!dir) {
      process.stderr.write(
        `no template "${name}" (looked in ${path.join(config.dataDir, 'templates')} and the built-ins)\n`,
      );
      return 2;
    }
    try {
      template = store.load(dir);
    } catch (error) {
      process.stderr.write(`template error: ${(error as TemplateError).message}\n`);
      return 2;
    }
  }
  let image: Buffer | null;
  let label: string;
  if (values.sample) {
    if (!template) {
      process.stderr.write('--sample needs a template (not "none")\n');
      return 1;
    }
    label = key ?? (SAMPLE_PLAYLISTS[0]?.key as string);
    let sample;
    try {
      sample = await samplePlaylist(label);
    } catch (error) {
      process.stderr.write(`${(error as Error).message}\n`);
      return 1;
    }
    const color = config.covers.playlists[label]?.color;
    image = await renderTemplate(
      template,
      { ...sample.subject, ...(color ? { color } : {}) },
      sample.art,
      size,
    );
  } else {
    const catalog = new Catalog(db as ReturnType<typeof openDb>);
    const playlist = key
      ? catalog.playlists.find((entry) => entry.id === `pl-${key}` || entry.id === key)
      : catalog.playlists[0];
    if (!playlist) {
      process.stderr.write(
        key
          ? `no playlist "${key}" in the catalog (playlists: ${catalog.playlists.map((entry) => entry.id.replace(/^pl-/, '')).join(', ') || 'none yet'})\n`
          : 'the catalog has no playlists yet; run a refresh, or use --sample\n',
      );
      return 1;
    }
    label = playlist.id.replace(/^pl-/, '');
    // The explicit --template wins over per-playlist choices; colours from the config stay.
    const playlists = Object.fromEntries(
      Object.entries(config.covers.playlists).map(([id, entry]) => [
        id,
        values.template ? { ...(entry.color ? { color: entry.color } : {}) } : entry,
      ]),
    );
    const service = new CoverService({
      cacheDir: path.join(config.dataDir, 'cache', 'covers'),
      cacheMb: 0,
      badge: config.badge,
      badgePosition: config.badgePosition,
      previewSeconds: PREVIEW_SECONDS,
      hosts: upstreamHosts(config),
      covers: { template: template ? (store.locate(name) as string) : NO_TEMPLATE, playlists },
      templates: store,
    });
    image = await service.cover(catalog, playlist.id, size, () => null);
  }
  if (!image) {
    process.stderr.write('no cover could be drawn\n');
    return 1;
  }
  const out = values.out ?? `cover-${label}-${template?.id ?? 'mosaic'}.png`;
  const bytes = /\.png$/i.test(out) ? await sharp(image).png().toBuffer() : image;
  writeFileSync(out, bytes);
  process.stdout.write(
    `wrote ${out} (${size}x${size}, ${template ? `template ${template.id}` : 'plain mosaic'})\n`,
  );
  return 0;
}

function describePlaylists(specs: GenrePlaylistSpec[]): string {
  return (
    specs
      .map((spec) =>
        spec.kind === 'auto'
          ? `your top ${spec.count} genres`
          : spec.kind === 'newReleases'
            ? `${spec.name} (last ${spec.days} days, up to ${spec.size}, ${spec.perArtist} per artist, ` +
              `artists with ${spec.recentListens}+ listens in ${spec.recentDays} days)`
            : `${spec.name} (${spec.genres.join(' + ')})`,
      )
      .join(', ') || 'none'
  );
}

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function classify(args: string[], config: Config): Promise<number> {
  const tagText = optionValue(args, '--tags');
  const mbid = optionValue(args, '--mbid');
  const yearText = optionValue(args, '--year');
  if (!tagText && !mbid) {
    process.stderr.write('classify needs --tags or --mbid\n');
    return 2;
  }
  const year = yearText ? Number(yearText) : null;
  if (yearText && !Number.isInteger(year)) {
    process.stderr.write(`--year must be a year, got "${yearText}"\n`);
    return 2;
  }
  let tags;
  let header = '';
  if (mbid) {
    const lb = new ListenBrainzClient({
      api: config.endpoints.listenbrainz,
      labs: config.endpoints.listenbrainzLabs,
      token: config.listenbrainzToken,
    });
    const metadata = await lb.recordingMetadata([mbid]);
    const candidate = fromMetadata(mbid, metadata, 'classify');
    if (!candidate) {
      process.stderr.write(`ListenBrainz has no recording ${mbid}\n`);
      return 1;
    }
    header = `recording ${mbid} ${candidate.artist} - ${candidate.title}\n`;
    tags = candidate.tags ?? {};
    if (year === null) {
      let years = candidateYears(candidate);
      if (years.confirmed !== null) {
        years = { ...years, source: 'first release, ListenBrainz' };
      } else if (decideBucket(tags, null, years, config.vocabulary).yearUncertain) {
        // As a refresh does: the first-release year from MusicBrainz when ListenBrainz's may be
        // a reissue's.
        const mb = new MusicBrainzClient({ api: config.endpoints.musicbrainz });
        const first = await mb.firstReleaseYear(mbid).catch(() => null);
        if (first !== null) {
          years = {
            confirmed: first,
            bound: Math.min(first, years.bound ?? first),
            source: 'first release, MusicBrainz',
          };
        }
      }
      process.stdout.write(
        header +
          explainBucket(tags, years, config.vocabulary, config.genrePlaylists) +
          reviewedAs(config.dataDir, mbid),
      );
      return 0;
    }
  } else {
    try {
      tags = parseTagArgument(tagText as string);
    } catch (error) {
      process.stderr.write(`${(error as Error).message}\n`);
      return 2;
    }
  }
  process.stdout.write(
    header + explainBucket(tags, year, config.vocabulary, config.genrePlaylists),
  );
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
