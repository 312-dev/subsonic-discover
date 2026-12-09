/**
 * Which playlists reset when. Every playlist belongs to a schedule (a weekday or every day,
 * and an hour): its definition's `refresh`, or the global SD_REFRESH_DAY and SD_REFRESH_HOUR.
 * Discover Weekly, Weekly Exploration and Earlier picks always follow the global schedule. A
 * run rebuilds the playlists of the schedules that are due and carries the others over as
 * they are.
 *
 * Playlists are rebuilt in units: one per built-in playlist, one per `genre` or `newReleases`
 * definition (named by its id), and one for the `auto` entry, which stands for all the top
 * genre playlists it makes.
 */
import { scheduleKey, type RefreshSchedule } from '../scheduler.ts';
import { DISCOVER_WEEKLY, EARLIER_PICKS, EXPLORATION, type GenrePlaylistSpec } from './build.ts';

/** The unit name of the `auto` entry's playlists. */
export const AUTO_UNIT = 'auto';

export interface ScheduleSettings {
  refreshDay: number | 'daily';
  refreshHour: number;
  genrePlaylists: GenrePlaylistSpec[];
  explorationPlaylist: boolean;
}

/** The global schedule. */
export function globalSchedule(settings: ScheduleSettings): RefreshSchedule {
  return { day: settings.refreshDay, hour: settings.refreshHour };
}

/** A definition's unit name: its id, or `auto`. */
export function unitOf(spec: GenrePlaylistSpec): string {
  return spec.kind === 'auto' ? AUTO_UNIT : spec.id;
}

/** A definition's schedule: its own `refresh`, else the global one. */
export function scheduleOfSpec(
  spec: GenrePlaylistSpec,
  settings: ScheduleSettings,
): RefreshSchedule {
  return spec.refresh
    ? { day: spec.refresh.day, hour: spec.refresh.hour ?? settings.refreshHour }
    : globalSchedule(settings);
}

/** Every unit and its schedule, built-ins first. */
export function units(
  settings: ScheduleSettings,
): Array<{ unit: string; schedule: RefreshSchedule }> {
  const global = globalSchedule(settings);
  return [
    { unit: DISCOVER_WEEKLY.id, schedule: global },
    ...settings.genrePlaylists.map((spec) => ({
      unit: unitOf(spec),
      schedule: scheduleOfSpec(spec, settings),
    })),
    ...(settings.explorationPlaylist ? [{ unit: EXPLORATION.id, schedule: global }] : []),
    { unit: EARLIER_PICKS.id, schedule: global },
  ];
}

/** The distinct schedules in use, the global one first. */
export function scheduleGroups(settings: ScheduleSettings): RefreshSchedule[] {
  const out = new Map<string, RefreshSchedule>();
  for (const { schedule } of units(settings)) {
    out.set(scheduleKey(schedule), schedule);
  }
  return [...out.values()];
}

/**
 * The unit a published playlist belongs to: a definition's id or a built-in id as itself; any
 * other id is a top-genre playlist the `auto` entry made (null when there is no `auto`).
 */
export function unitOfPlaylist(id: string, settings: ScheduleSettings): string | null {
  const known = units(settings).find((entry) => entry.unit === id);
  if (known) {
    return known.unit;
  }
  return settings.genrePlaylists.some((spec) => spec.kind === 'auto') ? AUTO_UNIT : null;
}

/** The schedule a published playlist follows; the global one for a playlist no longer defined. */
export function scheduleOfPlaylist(id: string, settings: ScheduleSettings): RefreshSchedule {
  const unit = unitOfPlaylist(id, settings);
  return units(settings).find((entry) => entry.unit === unit)?.schedule ?? globalSchedule(settings);
}

/**
 * What a refresh rebuilds: everything, the playlists of some schedules (by `scheduleKey`), or
 * named playlists (by id; a top-genre playlist's id rebuilds all of the `auto` entry's).
 */
export type RefreshScope =
  { kind: 'all' } | { kind: 'schedules'; keys: string[] } | { kind: 'playlists'; ids: string[] };

/** The units a scope rebuilds. */
export function unitsInScope(scope: RefreshScope, settings: ScheduleSettings): Set<string> {
  const all = units(settings);
  if (scope.kind === 'all') {
    return new Set(all.map((entry) => entry.unit));
  }
  if (scope.kind === 'schedules') {
    return new Set(
      all
        .filter((entry) => scope.keys.includes(scheduleKey(entry.schedule)))
        .map((entry) => entry.unit),
    );
  }
  return new Set(
    scope.ids
      .map((id) => unitOfPlaylist(id, settings))
      .filter((unit): unit is string => unit !== null),
  );
}

/** The schedules a scope covers in full, recorded so start-up catch-up knows what ran. */
export function schedulesCovered(scope: RefreshScope, settings: ScheduleSettings): string[] {
  const rebuilt = unitsInScope(scope, settings);
  const keys = new Map<string, boolean>();
  for (const { unit, schedule } of units(settings)) {
    const key = scheduleKey(schedule);
    keys.set(key, (keys.get(key) ?? true) && rebuilt.has(unit));
  }
  return [...keys].filter(([, covered]) => covered).map(([key]) => key);
}

/** Whether a run of `running` already does everything `wanted` asks for. */
export function covers(running: RefreshScope, wanted: RefreshScope): boolean {
  if (running.kind === 'all') {
    return true;
  }
  if (wanted.kind === 'all' || running.kind !== wanted.kind) {
    return false;
  }
  const have = new Set(running.kind === 'schedules' ? running.keys : running.ids);
  return (wanted.kind === 'schedules' ? wanted.keys : wanted.ids).every((item) => have.has(item));
}

/** One scope that does what both do; mixed kinds become everything. */
export function mergeScopes(a: RefreshScope, b: RefreshScope): RefreshScope {
  if (a.kind === 'all' || b.kind === 'all' || a.kind !== b.kind) {
    return { kind: 'all' };
  }
  if (a.kind === 'schedules' && b.kind === 'schedules') {
    return { kind: 'schedules', keys: [...new Set([...a.keys, ...b.keys])] };
  }
  if (a.kind === 'playlists' && b.kind === 'playlists') {
    return { kind: 'playlists', ids: [...new Set([...a.ids, ...b.ids])] };
  }
  return { kind: 'all' };
}

/** "all", "schedules fri-05" or "playlists pl-release-radar", for the log. */
export function describeScope(scope: RefreshScope): string {
  return scope.kind === 'all'
    ? 'all'
    : scope.kind === 'schedules'
      ? `schedules ${scope.keys.join(', ')}`
      : `playlists ${scope.ids.join(', ')}`;
}
