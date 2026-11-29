import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startScheduler, type WatchFn } from "../server/scheduler";

function fakeWatch() {
  const state = { dir: "", onEvent: (() => {}) as () => void, closed: false };
  const watch: WatchFn = (dir, onEvent) => {
    state.dir = dir;
    state.onEvent = onEvent;
    return { close: () => { state.closed = true; } };
  };
  return { state, watch };
}

describe("startScheduler", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("runs once at start and then every intervalMs", async () => {
    const run = vi.fn(async () => {});
    const { watch } = fakeWatch();
    const { stop } = startScheduler({ initialDelayMs: 0, run, intervalMs: 60_000, watchDir: "/w", debounceMs: 10_000, watch });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });

  it("three watch events within 2s trigger a single run after the debounce", async () => {
    const run = vi.fn(async () => {});
    const { state, watch } = fakeWatch();
    const { stop } = startScheduler({ initialDelayMs: 0, run, intervalMs: 3_600_000, watchDir: "/w", debounceMs: 10_000, watch });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.dir).toBe("/w");
    expect(run).toHaveBeenCalledTimes(1);
    state.onEvent();
    await vi.advanceTimersByTimeAsync(1_000);
    state.onEvent();
    await vi.advanceTimersByTimeAsync(1_000);
    state.onEvent();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("triggers during a run leave exactly one run pending", async () => {
    let release: () => void = () => {};
    let active = 0;
    let maxActive = 0;
    const run = vi.fn(() => {
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise<void>((r) => { release = () => { active--; r(); }; });
    });
    const { state, watch } = fakeWatch();
    const { stop } = startScheduler({ initialDelayMs: 0, run, intervalMs: 5_000, watchDir: "/w", debounceMs: 1_000, watch });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    // interval fires twice and a debounced watch event fires while the first run is still going
    state.onEvent();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
    stop();
  });

  it("keeps running after run rejects", async () => {
    const run = vi.fn(async () => { throw new Error("boom"); });
    const { watch } = fakeWatch();
    const { stop } = startScheduler({ initialDelayMs: 0, run, intervalMs: 1_000, watchDir: "/w", debounceMs: 100, watch, log: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("cleanup cancels interval, debounce timer and watcher", async () => {
    const run = vi.fn(async () => {});
    const { state, watch } = fakeWatch();
    const { stop } = startScheduler({ initialDelayMs: 0, run, intervalMs: 1_000, watchDir: "/w", debounceMs: 500, watch });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    state.onEvent();
    stop();
    expect(state.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    state.onEvent();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a pending run is dropped after cleanup", async () => {
    let release: () => void = () => {};
    const run = vi.fn(() => new Promise<void>((r) => { release = r; }));
    const { watch } = fakeWatch();
    const { stop } = startScheduler({ initialDelayMs: 0, run, intervalMs: 1_000, watchDir: "/w", debounceMs: 500, watch });
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("without a watcher (watch returns null) still runs on the interval", async () => {
    const run = vi.fn(async () => {});
    const { stop } = startScheduler({ initialDelayMs: 0, run, intervalMs: 1_000, watchDir: "/missing", debounceMs: 500, watch: () => null });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });
});

describe("startScheduler first run delay", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("by default the first run is 30s after start, then every intervalMs from start", async () => {
    const { FIRST_RUN_DELAY_MS } = await import("../server/scheduler");
    expect(FIRST_RUN_DELAY_MS).toBe(30_000);
    const run = vi.fn(async () => {});
    const { state, watch } = fakeWatch();
    const { stop } = startScheduler({ run, intervalMs: 60_000, watchDir: "/w", debounceMs: 10_000, watch });
    expect(state.dir).toBe("/w"); // watching starts immediately
    await vi.advanceTimersByTimeAsync(29_999);
    expect(run).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000); // t = 60s: interval tick
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });

  it("a run triggered before the delay (runNow/watch) replaces the delayed first run", async () => {
    const run = vi.fn(async () => {});
    const s = startScheduler({ run, intervalMs: 3_600_000, watchDir: "/w", debounceMs: 10_000, watch: () => null });
    await vi.advanceTimersByTimeAsync(5_000);
    s.runNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    s.stop();
  });

  it("stop before the first run cancels it", async () => {
    const run = vi.fn(async () => {});
    const s = startScheduler({ run, intervalMs: 3_600_000, watchDir: "/w", debounceMs: 10_000, watch: () => null });
    s.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(0);
  });
});

describe("startScheduler runNow", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("triggers an immediate run", async () => {
    const run = vi.fn(async () => {});
    const s = startScheduler({ initialDelayMs: 0, run, intervalMs: 3_600_000, watchDir: "/w", debounceMs: 10_000, watch: () => null });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    s.runNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it("during a run leaves exactly one run pending", async () => {
    let release: () => void = () => {};
    let active = 0;
    let maxActive = 0;
    const run = vi.fn(() => {
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise<void>((r) => { release = () => { active--; r(); }; });
    });
    const s = startScheduler({ initialDelayMs: 0, run, intervalMs: 3_600_000, watchDir: "/w", debounceMs: 10_000, watch: () => null });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    s.runNow();
    s.runNow();
    s.runNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
    s.stop();
  });

  it("does nothing after stop", async () => {
    const run = vi.fn(async () => {});
    const s = startScheduler({ initialDelayMs: 0, run, intervalMs: 3_600_000, watchDir: "/w", debounceMs: 10_000, watch: () => null });
    await vi.advanceTimersByTimeAsync(0);
    s.stop();
    s.runNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("defaultWatch", () => {
  it("returns null for a missing directory", async () => {
    const { defaultWatch } = await import("../server/scheduler");
    expect(defaultWatch("/definitely/not/here/plugin-settings", () => {})).toBeNull();
  });
});

describe("serialize (single-flight across schedulers)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("a new scheduler's run waits for the stopped scheduler's in-flight run", async () => {
    const { serialize } = await import("../server/scheduler");
    const serial = serialize();
    let active = 0;
    let maxActive = 0;
    const events: string[] = [];
    let releaseA: () => void = () => {};
    const runA = vi.fn(() => serial(() => {
      active++; maxActive = Math.max(maxActive, active); events.push("A:start");
      return new Promise<void>((r) => { releaseA = () => { active--; events.push("A:end"); r(); }; });
    }));
    const runB = vi.fn(() => serial(async () => {
      active++; maxActive = Math.max(maxActive, active); events.push("B:start");
      active--; events.push("B:end");
    }));
    const logs: string[] = [];
    const { stop: stopA } = startScheduler({ initialDelayMs: 0, run: runA, intervalMs: 60_000, watchDir: "/w", debounceMs: 1_000, watch: () => null, log: (m) => logs.push(m) });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["A:start"]);
    stopA();
    expect(logs.some((l) => l.includes("stop requested; finishing current cycle"))).toBe(true);
    const { stop: stopB } = startScheduler({ initialDelayMs: 0, run: runB, intervalMs: 60_000, watchDir: "/w", debounceMs: 1_000, watch: () => null, log: () => {} });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(events).toEqual(["A:start"]);
    releaseA();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["A:start", "A:end", "B:start", "B:end"]);
    expect(maxActive).toBe(1);
    stopB();
  });

  it("a rejected run does not block later runs", async () => {
    const { serialize } = await import("../server/scheduler");
    const serial = serialize();
    await expect(serial(async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(serial(async () => 42)).resolves.toBe(42);
  });
});

describe("intervalMsFor", () => {
  it("converts minutes and clamps to the setInterval maximum", async () => {
    const { intervalMsFor, MAX_TIMER_MS } = await import("../server/scheduler");
    expect(MAX_TIMER_MS).toBe(2 ** 31 - 1);
    expect(intervalMsFor(5)).toBe(300_000);
    expect(intervalMsFor(0)).toBe(60_000);
    expect(intervalMsFor(35_791)).toBe(35_791 * 60_000);
    expect(intervalMsFor(35_792)).toBe(2 ** 31 - 1);
    expect(intervalMsFor(1e9)).toBe(2 ** 31 - 1);
  });
});
