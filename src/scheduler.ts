/**
 * When refreshes run, in the server's local time zone (`TZ`). Each playlist has a schedule, a
 * weekday (or every day) and an hour; playlists that share one are rebuilt by the same run.
 */

/** A weekday (0 = Sunday) or every day, and the hour, local time. */
export interface RefreshSchedule {
  day: number | 'daily';
  hour: number;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * A weekday name or its first three letters (any case), 0-6 (0 is Sunday) or "daily"; null
 * when the value is none of these.
 */
export function parseScheduleDay(value: string): number | 'daily' | null {
  const lowered = value.trim().toLowerCase();
  if (lowered === 'daily') {
    return 'daily';
  }
  if (/^[0-6]$/.test(lowered)) {
    return Number(lowered);
  }
  const index = DAY_NAMES.findIndex(
    (name) => lowered.length >= 3 && name.toLowerCase().startsWith(lowered),
  );
  return index === -1 ? null : index;
}

/** A stable name for a schedule, such as "fri-05" or "daily-05", for stats and the CLI. */
export function scheduleKey(schedule: RefreshSchedule): string {
  const day =
    schedule.day === 'daily' ? 'daily' : (DAY_NAMES[schedule.day] ?? '').slice(0, 3).toLowerCase();
  return `${day}-${String(schedule.hour).padStart(2, '0')}`;
}

/** The schedule in a sentence for a playlist's description: "Updates every Friday." */
export function describeSchedule(schedule: RefreshSchedule): string {
  return schedule.day === 'daily'
    ? 'Updates daily.'
    : `Updates every ${DAY_NAMES[schedule.day] ?? 'week'}.`;
}

/** "Fri 05:00" or "daily 05:00", for logs and `check-config`. */
export function formatSchedule(schedule: RefreshSchedule): string {
  const day = schedule.day === 'daily' ? 'daily' : (DAY_NAMES[schedule.day] ?? '').slice(0, 3);
  return `${day} ${String(schedule.hour).padStart(2, '0')}:00`;
}

/**
 * The next run strictly after `from`: the given weekday (0 = Sunday) or every day, at
 * `hour`:00 local time.
 */
export function nextRun(from: Date, day: number | 'daily', hour: number): Date {
  const next = new Date(from);
  next.setHours(hour, 0, 0, 0);
  if (day === 'daily') {
    if (next <= from) {
      next.setDate(next.getDate() + 1);
    }
    return next;
  }
  const ahead = (day - next.getDay() + 7) % 7;
  next.setDate(next.getDate() + ahead);
  if (next <= from) {
    next.setDate(next.getDate() + 7);
  }
  return next;
}

/** The most recent scheduled time at or before `now`. */
export function previousRun(now: Date, day: number | 'daily', hour: number): Date {
  const step = day === 'daily' ? 1 : 7;
  const candidate = nextRun(now, day, hour);
  candidate.setDate(candidate.getDate() - step);
  return candidate;
}

/** Longest single timer; `setTimeout` overflows past about 24.8 days. */
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly day: number | 'daily';
  private readonly hour: number;
  private readonly onDue: () => void;
  next: Date | null = null;

  constructor(day: number | 'daily', hour: number, onDue: () => void) {
    this.day = day;
    this.hour = hour;
    this.onDue = onDue;
  }

  start(): void {
    this.arm();
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private arm(): void {
    this.next = nextRun(new Date(), this.day, this.hour);
    const wait = Math.min(MAX_TIMER_MS, this.next.getTime() - Date.now());
    this.timer = setTimeout(
      () => {
        if (this.next && Date.now() >= this.next.getTime() - 1000) {
          this.onDue();
        }
        this.arm();
      },
      Math.max(1000, wait),
    );
    this.timer.unref();
  }
}

/** One timer per schedule; `onDue` gets the schedule that came due. */
export class ScheduleSet {
  readonly schedules: RefreshSchedule[];
  private readonly timers: Scheduler[];

  constructor(schedules: RefreshSchedule[], onDue: (schedule: RefreshSchedule) => void) {
    this.schedules = schedules;
    this.timers = schedules.map(
      (schedule) => new Scheduler(schedule.day, schedule.hour, () => onDue(schedule)),
    );
  }

  start(): void {
    for (const timer of this.timers) {
      timer.start();
    }
  }

  stop(): void {
    for (const timer of this.timers) {
      timer.stop();
    }
  }

  /** The next run of any schedule, once started. */
  get next(): Date | null {
    const times = this.timers.map((timer) => timer.next).filter((at): at is Date => at !== null);
    return times.length > 0 ? new Date(Math.min(...times.map((at) => at.getTime()))) : null;
  }
}

/** Delays between refresh retries after a failed refresh: 5, 15, 30, 60 minutes, then hourly. */
export const REFRESH_RETRY_MS = [5, 15, 30, 60].map((minutes) => minutes * 60_000);
/** Delays before resuming a failed history walk: 15, 30, 60 minutes, then hourly. */
export const WALK_RETRY_MS = [15, 30, 60].map((minutes) => minutes * 60_000);

/**
 * Runs a task again after a failure, with growing delays (the last delay repeats), until it
 * succeeds. A retry that would land at or after `limit()` (the next scheduled refresh) is not
 * scheduled: that run tries again anyway.
 */
export class Backoff {
  private timer: NodeJS.Timeout | null = null;
  private readonly delaysMs: number[];
  private readonly task: () => void;
  private readonly limit: () => Date | null;
  /** Failures in a row. */
  attempt = 0;
  at: Date | null = null;
  lastError: string | null = null;

  constructor(delaysMs: number[], task: () => void, limit: () => Date | null = () => null) {
    this.delaysMs = delaysMs;
    this.task = task;
    this.limit = limit;
  }

  /** Records a failure and schedules the next try; returns its time, or null when none. */
  failed(error: string): Date | null {
    this.clearTimer();
    this.lastError = error;
    const delay = this.delaysMs[Math.min(this.attempt, this.delaysMs.length - 1)] ?? 3_600_000;
    this.attempt += 1;
    const at = new Date(Date.now() + delay);
    const limit = this.limit();
    if (limit && at >= limit) {
      this.at = null;
      return null;
    }
    this.at = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.at = null;
      this.task();
    }, delay);
    this.timer.unref();
    return at;
  }

  succeeded(): void {
    this.stop();
    this.attempt = 0;
    this.lastError = null;
  }

  /** Whether a retry is waiting. */
  get pending(): boolean {
    return this.at !== null;
  }

  stop(): void {
    this.clearTimer();
    this.at = null;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
