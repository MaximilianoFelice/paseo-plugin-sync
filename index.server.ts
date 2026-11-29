import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { PaseoCli } from "./server/cli";
import { runCycle } from "./server/cycle";
import { readServerId, resolvePaseoHome } from "./server/env";
import { realExec } from "./server/exec";
import { GitRepo } from "./server/git";
import { intervalMsFor, serialize, startScheduler } from "./server/scheduler";
import { syncSettings, type SyncSettings } from "./shared/settings";

const PREFIX = "[paseo-sync]";
const DEBOUNCE_MS = 10_000;

/** Hides credentials embedded in a repo URL (https://user:token@host/...). */
function redact(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i, "$1***@");
}

/**
 * Module-level: cleanup and settings restarts don't abort an in-flight cycle, so every cycle
 * (from any scheduler or contribute() instance) goes through this one lock.
 */
const cycleLock = serialize();

const moduleDir = dirname(fileURLToPath(import.meta.url));

function start(home: string, s: SyncSettings): () => void {
  const log = (m: string) => console.log(m);
  const cli = new PaseoCli(realExec, s.paseoBin, home);
  let serverId: string | undefined;
  let stopped = false;
  const stopScheduler = startScheduler({
    intervalMs: intervalMsFor(s.intervalMinutes),
    watchDir: join(home, "plugin-settings"),
    debounceMs: DEBOUNCE_MS,
    log,
    run: () => cycleLock(async () => {
      // Queued behind another scheduler's cycle and stopped meanwhile: these settings are stale.
      if (stopped) return;
      try {
        serverId ??= await readServerId(home);
      } catch (e) {
        console.error(`${PREFIX} cycle error actions=0 error=cannot read server-id: ${(e as Error).message}`);
        return;
      }
      const git = new GitRepo(realExec, join(home, "plugin-sync", "state"), s.repo.trim(), s.branch, serverId);
      const r = await runCycle({ home, serverId, cli, git, dryRun: s.dryRun, now: () => new Date(), log });
      const line = `${PREFIX} cycle ${r.status} actions=${r.actions}${r.error ? ` error=${r.error}` : ""}`;
      if (r.status === "error") console.error(line);
      else console.log(line);
    }),
  });
  return () => {
    stopped = true;
    stopScheduler();
  };
}

export default function contribute(server: PluginServerContext) {
  const home = resolvePaseoHome(process.env, moduleDir, homedir());
  const settings = server.registerSettings(syncSettings);
  let stop: (() => void) | null = null;
  let disposed = false;
  let lastRevision: string | null = null;

  const apply = (state: PluginSettingsState<typeof syncSettings.schema>) => {
    if (disposed) return;
    if (state.revision === lastRevision) return;
    lastRevision = state.revision;
    stop?.();
    stop = null;
    if (state.status !== "ready") {
      console.error(`${PREFIX} settings invalid, sync stopped: ${state.error}`);
      return;
    }
    const s = state.values;
    if (s.paused) {
      console.log(`${PREFIX} paused, sync stopped`);
      return;
    }
    if (s.repo.trim() === "") {
      console.log(`${PREFIX} no repo configured, sync idle`);
      return;
    }
    console.log(
      `${PREFIX} starting: repo=${redact(s.repo)} branch=${s.branch} every ${s.intervalMinutes}m dryRun=${s.dryRun}`,
    );
    stop = start(home, s);
  };

  const unsubscribe = settings.subscribe(apply);
  settings.read().then((state) => {
    // Only the initial read; a subscription event may already have delivered a newer revision.
    if (lastRevision === null) apply(state);
  }, (e) => console.error(`${PREFIX} cannot read settings: ${(e as Error).message}`));

  return () => {
    disposed = true;
    unsubscribe();
    stop?.();
    stop = null;
  };
}
