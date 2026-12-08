/**
 * When the weekly (or daily) refresh runs, in the server's local time zone (`TZ`).
 */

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
