import { existsSync, watch as fsWatch } from "node:fs";

export type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (h: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (h: unknown) => void;
};

export type Watcher = { close(): void };
/** Watches `dir`; returns null when watching isn't possible (missing dir, unsupported platform). */
export type WatchFn = (dir: string, onEvent: () => void) => Watcher | null;

export type SchedulerOptions = {
  run: () => Promise<unknown>;
  intervalMs: number;
  watchDir: string;
  debounceMs: number;
  timers?: Timers;
  watch?: WatchFn;
  log?: (m: string) => void;
};

const realTimers = (): Timers => ({
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (h) => globalThis.clearInterval(h as ReturnType<typeof globalThis.setInterval>),
});

/** Largest delay setInterval/setTimeout accept; Node clamps anything larger to 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Interval in ms for `minutes` (at least 1 minute), clamped to MAX_TIMER_MS. */
export function intervalMsFor(minutes: number): number {
  return Math.min(Math.max(1, minutes) * 60_000, MAX_TIMER_MS);
}

/**
 * Single-flight lock: each call waits for every earlier call to settle before running `fn`.
 * Share one instance across scheduler restarts so a stopped scheduler's in-flight run never
 * overlaps the next scheduler's first run.
 */
export function serialize(): <T>(fn: () => Promise<T>) => Promise<T> {
  let inflight: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const p = inflight.then(fn, fn);
    inflight = p.catch(() => {});
    return p;
  };
}

let warnedWatch = false;

export function defaultWatch(dir: string, onEvent: () => void, log: (m: string) => void = console.log): Watcher | null {
  if (!existsSync(dir)) return null;
  try {
    const w = fsWatch(dir, { recursive: true }, () => onEvent());
    w.on("error", () => {});
    return w;
  } catch (e) {
    if (!warnedWatch) {
      warnedWatch = true;
      log(`[paseo-sync] fs.watch unavailable for ${dir}, relying on the interval: ${(e as Error).message}`);
    }
    return null;
  }
}

export type Scheduler = {
  stop(): void;
  /** Runs now, or leaves one run pending if a run is in flight. No-op after stop. */
  runNow(): void;
};

/** Runs at start, every intervalMs, and debounceMs after the last watch event. Never overlaps runs. */
export function startScheduler(o: SchedulerOptions): Scheduler {
  const t = o.timers ?? realTimers();
  const log = o.log ?? console.log;
  let stopped = false;
  let running = false;
  let pending = false;
  let debounce: unknown = undefined;

  const trigger = (): void => {
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    void (async () => {
      try {
        await o.run();
      } catch (e) {
        log(`[paseo-sync] run failed: ${(e as Error)?.message ?? String(e)}`);
      } finally {
        running = false;
        if (pending && !stopped) {
          pending = false;
          trigger();
        }
      }
    })();
  };

  const onEvent = (): void => {
    if (stopped) return;
    if (debounce !== undefined) t.clearTimeout(debounce);
    debounce = t.setTimeout(() => {
      debounce = undefined;
      trigger();
    }, o.debounceMs);
  };

  const watcher = (o.watch ?? ((d, cb) => defaultWatch(d, cb, log)))(o.watchDir, onEvent);
  const interval = t.setInterval(trigger, o.intervalMs);
  trigger();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    pending = false;
    if (running) log("[paseo-sync] stop requested; finishing current cycle");
    t.clearInterval(interval);
    if (debounce !== undefined) t.clearTimeout(debounce);
    debounce = undefined;
    watcher?.close();
  };
  return { stop, runNow: trigger };
}
