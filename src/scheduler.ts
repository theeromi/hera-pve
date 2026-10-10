// Runs a task every N minutes, aligned to the clock (an interval of 360 runs at
// 00:00, 06:00, 12:00 and 18:00 local time). It checks once a minute instead
// of sleeping until the next run, so a laptop waking from sleep catches up at
// once rather than drifting.

export interface SchedulerOptions {
  intervalMinutes: number;
  /** When the task last ran, so a restart doesn't scan again too soon. */
  lastRunAt?: Date;
  run: () => Promise<void>;
  onError?: (err: unknown) => void;
  now?: () => Date;
  checkEveryMs?: number;
}

export class Scheduler {
  readonly #options: Required<Omit<SchedulerOptions, "lastRunAt">>;
  #lastRunAt: Date | undefined;
  #running: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: SchedulerOptions) {
    this.#options = {
      onError: (err) => console.error(err),
      now: () => new Date(),
      checkEveryMs: 60_000,
      ...options,
    };
    this.#lastRunAt = options.lastRunAt;
  }

  /** The next aligned slot after the last run, or now if a slot was missed. */
  nextRunAt(): Date {
    const now = this.#options.now();
    if (!this.#lastRunAt) return now;
    const slot = nextSlot(this.#lastRunAt, this.#options.intervalMinutes);
    return slot <= now ? now : slot;
  }

  start(): void {
    void this.tick();
    this.#timer = setInterval(() => void this.tick(), this.#options.checkEveryMs);
  }

  stop(): Promise<void> {
    clearInterval(this.#timer);
    return this.#running ?? Promise.resolve();
  }

  get intervalMinutes(): number {
    return this.#options.intervalMinutes;
  }

  /** Takes effect from the next check; the last run time is kept. */
  set intervalMinutes(minutes: number) {
    this.#options.intervalMinutes = minutes;
  }

  get running(): boolean {
    return this.#running !== undefined;
  }

  /** Runs the task now unless it's already running (the "Scan now" button). Returns whether it started. */
  runNow(): boolean {
    if (this.#running) return false;
    void this.#run();
    return true;
  }

  /** Runs the task if it's due and not already running. Returns whether it ran. */
  async tick(): Promise<boolean> {
    if (this.#running || this.nextRunAt() > this.#options.now()) return false;
    await this.#run();
    return true;
  }

  async #run(): Promise<void> {
    this.#lastRunAt = this.#options.now();
    this.#running = this.#options.run().catch(this.#options.onError);
    try {
      await this.#running;
    } finally {
      this.#running = undefined;
    }
  }
}

/** The first clock-aligned slot strictly after `after`, in local time. */
export function nextSlot(after: Date, intervalMinutes: number): Date {
  const midnight = new Date(after);
  midnight.setHours(0, 0, 0, 0);
  const elapsed = (after.getTime() - midnight.getTime()) / 60_000;
  const slots = Math.floor(elapsed / intervalMinutes) + 1;
  return new Date(midnight.getTime() + slots * intervalMinutes * 60_000);
}
