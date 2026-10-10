import { describe, expect, test } from "vitest";
import { nextSlot, Scheduler } from "../src/scheduler.ts";

const local = (h: number, m = 0, day = 10) => new Date(2026, 9, day, h, m);

describe("nextSlot", () => {
  test("aligns to the clock from midnight", () => {
    expect(nextSlot(local(7, 15), 360)).toEqual(local(12));
    expect(nextSlot(local(12), 360)).toEqual(local(18));
    expect(nextSlot(local(23, 59), 360)).toEqual(local(0, 0, 11));
    expect(nextSlot(local(7, 15), 60)).toEqual(local(8));
  });
});

describe("Scheduler", () => {
  function setup(lastRunAt?: Date) {
    let now = local(7, 15);
    const runs: Date[] = [];
    let release: (() => void) | undefined;
    const scheduler = new Scheduler({
      intervalMinutes: 360,
      lastRunAt,
      now: () => now,
      run: () =>
        new Promise<void>((resolve) => {
          runs.push(now);
          release = resolve;
        }),
    });
    return { scheduler, runs, setNow: (d: Date) => (now = d), finish: () => release?.() };
  }

  test("runs at once when there has never been a scan", async () => {
    const { scheduler, runs, finish } = setup();
    const ran = scheduler.tick();
    finish();
    expect(await ran).toBe(true);
    expect(runs).toEqual([local(7, 15)]);
  });

  test("waits for the next slot after the last scan", async () => {
    const { scheduler, setNow, finish } = setup(local(6, 30));
    expect(scheduler.nextRunAt()).toEqual(local(12));
    expect(await scheduler.tick()).toBe(false);
    setNow(local(12, 0));
    const ran = scheduler.tick();
    finish();
    expect(await ran).toBe(true);
    expect(scheduler.nextRunAt()).toEqual(local(18));
  });

  test("catches up right away after missing slots (a laptop waking from sleep)", async () => {
    const { scheduler, setNow, runs, finish } = setup(local(6, 30));
    setNow(local(21, 5)); // slept through 12:00 and 18:00
    const ran = scheduler.tick();
    finish();
    expect(await ran).toBe(true);
    expect(runs).toEqual([local(21, 5)]); // once, not once per missed slot
    expect(scheduler.nextRunAt()).toEqual(local(0, 0, 11));
  });

  test("never starts a scan while one is still running", async () => {
    const { scheduler, setNow, runs, finish } = setup();
    const first = scheduler.tick();
    setNow(local(23));
    expect(await scheduler.tick()).toBe(false);
    finish();
    await first;
    expect(runs).toHaveLength(1);
  });
});
