import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { PaseoCli } from "./server/cli";
import { runCycle } from "./server/cycle";
import { readServerId, resolvePaseoHome } from "./server/env";
import { realExec } from "./server/exec";
import { GitRepo } from "./server/git";
import { FIRST_RUN_DELAY_MS, intervalMsFor, serialize, startScheduler, type Scheduler } from "./server/scheduler";
import { readHosts, redact, sanitize, scrubView, StatusStore, type StatusView } from "./server/status";
import { confirmDeletionsRpc, runNowRpc, statusRpc } from "./shared/rpc";
import { syncSettings, type SyncSettings } from "./shared/settings";

const PREFIX = "[paseo-sync]";
const DEBOUNCE_MS = 10_000;

/**
 * Module-level: cleanup and settings restarts don't abort an in-flight cycle, so every cycle
 * (from any scheduler or contribute() instance) goes through this one lock.
 */
const cycleLock = serialize();

/** Paseo evaluates the esbuild bundle with eval, where import.meta.url is undefined: never assume it. */
function safeModuleDir(): string | undefined {
  try {
    const url = import.meta?.url;
    return typeof url === "string" && url ? dirname(fileURLToPath(url)) : undefined;
  } catch {
    return undefined;
  }
}

const moduleDir = safeModuleDir();

type Running = { scheduler: Scheduler; stop: () => void; startedAt: number; intervalMs: number };

function start(home: string, s: SyncSettings, status: StatusStore): Running {
  /** Everything stored for the status screen is sanitized against this run's repo URL. */
  const clean = (t: string) => sanitize(t, [s.repo, s.repo.trim()]);
  const log = (m: string) => {
    console.log(m);
    status.log(clean(m));
  };
  const cli = new PaseoCli(realExec, s.paseoBin, home);
  let serverId: string | undefined;
  let stopped = false;
  const intervalMs = intervalMsFor(s.intervalMinutes);
  const scheduler = startScheduler({
    intervalMs,
    watchDir: join(home, "plugin-settings"),
    debounceMs: DEBOUNCE_MS,
    initialDelayMs: FIRST_RUN_DELAY_MS,
    log,
    run: () => cycleLock(async () => {
      // Queued behind another scheduler's cycle and stopped meanwhile: these settings are stale.
      if (stopped) return;
      status.begin(new Date());
      try {
        serverId ??= await readServerId(home);
      } catch (e) {
        const error = `cannot read server-id: ${(e as Error).message}`;
        const line = `${PREFIX} cycle error actions=0 error=${error}`;
        console.error(line);
        status.log(clean(line));
        status.end({ status: "error", actions: 0, error: clean(error) }, new Date());
        return;
      }
      const git = new GitRepo(realExec, join(home, "plugin-sync", "state"), s.repo.trim(), s.branch, serverId);
      let r: Awaited<ReturnType<typeof runCycle>>;
      try {
        // One shot: a confirmation from the status screen is consumed by this cycle.
        const confirmedDeletions = status.takeConfirmed();
        r = await runCycle({ home, serverId, cli, git, dryRun: s.dryRun, now: () => new Date(), log, confirmedDeletions });
      } catch (e) {
        r = { status: "error", actions: 0, error: (e as Error)?.message ?? String(e) };
      }
      const line = `${PREFIX} cycle ${r.status} actions=${r.actions}${r.error ? ` error=${r.error}` : ""}`;
      if (r.status === "error") console.error(line);
      else console.log(line);
      status.log(clean(line));
      status.end(r.error !== undefined ? { ...r, error: clean(r.error) } : r, new Date());
    }),
  });
  return {
    scheduler,
    startedAt: Date.now(),
    intervalMs,
    stop: () => {
      stopped = true;
      scheduler.stop();
    },
  };
}

/** Next run of a scheduler started at `startedAt` (ms): the delayed first run, then interval ticks. */
function nextTick(startedAt: number, intervalMs: number, now: number): Date {
  if (now < startedAt + FIRST_RUN_DELAY_MS) return new Date(startedAt + FIRST_RUN_DELAY_MS);
  const elapsed = Math.max(0, now - startedAt);
  return new Date(startedAt + (Math.floor(elapsed / intervalMs) + 1) * intervalMs);
}

export default function contribute(server: PluginServerContext) {
  const home = resolvePaseoHome(process.env, moduleDir, homedir());
  const repoDir = join(home, "plugin-sync", "state");
  const settings = server.registerSettings(syncSettings);
  const status = new StatusStore();
  let running: Running | null = null;
  let disposed = false;
  let lastRevision: string | null = null;
  /** Last valid settings (defaults until the first read) and why sync is not running, if it isn't. */
  let current: SyncSettings = syncSettings.schema.parse({});
  let inactiveReason: string | undefined = "cargando configuración";

  const stopRunning = () => {
    running?.stop();
    running = null;
    status.setNext(null);
  };

  const apply = (state: PluginSettingsState<typeof syncSettings.schema>) => {
    if (disposed) return;
    if (state.revision === lastRevision) return;
    lastRevision = state.revision;
    stopRunning();
    if (state.status !== "ready") {
      inactiveReason = `configuración inválida: ${state.error}`;
      console.error(`${PREFIX} settings invalid, sync stopped: ${state.error}`);
      return;
    }
    const s = state.values;
    current = s;
    if (s.paused) {
      inactiveReason = "en pausa";
      console.log(`${PREFIX} paused, sync stopped`);
      return;
    }
    if (s.repo.trim() === "") {
      inactiveReason = "no hay repositorio configurado";
      console.log(`${PREFIX} no repo configured, sync idle`);
      return;
    }
    inactiveReason = undefined;
    console.log(
      `${PREFIX} starting: repo=${redact(s.repo)} branch=${s.branch} every ${s.intervalMinutes}m dryRun=${s.dryRun}`,
    );
    running = start(home, s, status);
  };

  server.handle(statusRpc, async (): Promise<StatusView> => {
    if (running) status.setNext(nextTick(running.startedAt, running.intervalMs, Date.now()));
    let serverId = "";
    try {
      serverId = await readServerId(home);
    } catch {
      // not available yet: shown as unknown
    }
    const config: StatusView["config"] = {
      repo: redact(current.repo),
      branch: current.branch,
      intervalMinutes: current.intervalMinutes,
      dryRun: current.dryRun,
      paused: current.paused,
      active: running !== null,
      ...(inactiveReason ? { inactiveReason } : {}),
    };
    // Scrub again on the way out: hosts' lastError and inactiveReason never went through `clean`.
    return scrubView(status.snapshot({ config, serverId }, await readHosts(repoDir)), current.repo);
  });

  server.handle(runNowRpc, () => {
    if (disposed || !running) return { started: false, reason: inactiveReason ?? "la sincronización está inactiva" };
    running.scheduler.runNow();
    return { started: true };
  });

  server.handle(confirmDeletionsRpc, () => {
    if (disposed || !running) return { armed: false, reason: inactiveReason ?? "la sincronización está inactiva" };
    if (!status.confirmDeletions()) return { armed: false, reason: "no hay borrados pendientes de confirmar" };
    running.scheduler.runNow();
    return { armed: true };
  });

  const unsubscribe = settings.subscribe(apply);
  settings.read().then((state) => {
    // Only the initial read; a subscription event may already have delivered a newer revision.
    if (lastRevision === null) apply(state);
  }, (e) => console.error(`${PREFIX} cannot read settings: ${(e as Error).message}`));

  return () => {
    disposed = true;
    unsubscribe();
    stopRunning();
  };
}
