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
    const stop = startScheduler({ run, intervalMs: 60_000, watchDir: "/w", debounceMs: 10_000, watch });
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
    const stop = startScheduler({ run, intervalMs: 3_600_000, watchDir: "/w", debounceMs: 10_000, watch });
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
    const stop = startScheduler({ run, intervalMs: 5_000, watchDir: "/w", debounceMs: 1_000, watch });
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
    const stop = startScheduler({ run, intervalMs: 1_000, watchDir: "/w", debounceMs: 100, watch, log: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it("cleanup cancels interval, debounce timer and watcher", async () => {
    const run = vi.fn(async () => {});
    const { state, watch } = fakeWatch();
    const stop = startScheduler({ run, intervalMs: 1_000, watchDir: "/w", debounceMs: 500, watch });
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
    const stop = startScheduler({ run, intervalMs: 1_000, watchDir: "/w", debounceMs: 500, watch });
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("without a watcher (watch returns null) still runs on the interval", async () => {
    const run = vi.fn(async () => {});
    const stop = startScheduler({ run, intervalMs: 1_000, watchDir: "/missing", debounceMs: 500, watch: () => null });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });
});

describe("defaultWatch", () => {
  it("returns null for a missing directory", async () => {
    const { defaultWatch } = await import("../server/scheduler");
    expect(defaultWatch("/definitely/not/here/plugin-settings", () => {})).toBeNull();
  });
});
