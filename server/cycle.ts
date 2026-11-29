import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyActions } from "./apply";
import type { PaseoCli } from "./cli";
import type { GitRepo } from "./git";
import { parsePluginList, scanSettings } from "./inventory";
import { isSafeKey, type LocalInventory, type PluginsFile, type SettingsIndex } from "./model";
import { finalizeSnapshot, reconcile, type Action, type Plan } from "./reconcile";
import { deleteRepoDoc, readRepoState, writeRepoDoc, writeRepoState } from "./repo-files";
import { readSnapshot, writeSnapshot } from "./snapshot";

export type CycleDeps = {
  home: string;
  serverId: string;
  cli: PaseoCli;
  git: GitRepo;
  dryRun: boolean;
  now: () => Date;
  log: (m: string) => void;
};
export type CycleResult = { status: "ok" | "dry-run" | "error"; actions: number; error?: string };

const PREFIX = "[paseo-sync]";
const MAX_ATTEMPTS = 3;
const HEARTBEAT_MAX_AGE_MS = 24 * 3600_000;

type Heartbeat = { unreproducible: Record<string, string>; lastError?: string; updatedAt: string };

function describe(a: Action): string {
  switch (a.type) {
    case "writeSettings":
    case "deleteSettings":
      return `${a.type} ${a.key}`;
    default:
      return `${a.type} ${a.id}`;
  }
}

const sortedRecord = (r: Record<string, string>) =>
  Object.fromEntries(Object.entries(r ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Heartbeat content that matters for change detection (everything but updatedAt), canonical. */
const heartbeatBody = (h: Partial<Heartbeat>) =>
  JSON.stringify({
    unreproducible: sortedRecord(h.unreproducible ?? {}),
    ...(h.lastError ? { lastError: h.lastError } : {}),
  });

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Plugin ids whose entry in the plan differs from what the repo already has. */
function changedPlugins(plan: Plan, remote: PluginsFile): string[] {
  return Object.keys(plan.plugins.plugins).filter(
    (id) => JSON.stringify(plan.plugins.plugins[id]) !== JSON.stringify(remote.plugins[id]),
  );
}

/** Reads the local inventory, dropping settings keys that must never reach the repo. */
async function inventory(d: CycleDeps, log: (m: string) => void): Promise<LocalInventory> {
  const listed = parsePluginList(await d.cli.ls());
  const settings = await scanSettings(d.home);
  for (const key of Object.keys(settings)) {
    if (!isSafeKey(key)) {
      log(`warning: skipping settings file with unsafe key: ${key}`);
      delete settings[key];
    }
  }
  return { ...listed, settings };
}

/**
 * Writes what this host wins into the checkout. Returns the number of changed entries.
 * Docs come from the inventory bytes (the same bytes whose hash the index records).
 */
async function publish(
  repoDir: string,
  plan: Plan,
  local: LocalInventory,
  remote: { plugins: PluginsFile; index: SettingsIndex },
  failed: Action[],
  log: (m: string) => void,
): Promise<number> {
  if (!plan.changed) return 0;
  const failedKeys = new Set(
    failed.flatMap((a) => (a.type === "writeSettings" || a.type === "deleteSettings" ? [a.key] : [])),
  );
  const index: SettingsIndex = { ...plan.index };
  const revert = (key: string) => {
    if (remote.index[key]) index[key] = remote.index[key];
    else delete index[key];
  };
  let n = 0;
  for (const key of plan.publish) {
    const doc = local.settings[key];
    if (failedKeys.has(key) || !doc) {
      log(`not publishing ${key}: ${doc ? "its apply failed" : "missing from inventory"}`);
      revert(key);
      continue;
    }
    await writeRepoDoc(repoDir, key, doc.bytes);
    n++;
  }
  for (const key of plan.unpublish) {
    if (failedKeys.has(key)) {
      log(`not unpublishing ${key}: its apply failed`);
      revert(key);
      continue;
    }
    await deleteRepoDoc(repoDir, key);
    n++;
  }
  n += changedPlugins(plan, remote.plugins).length;
  await writeRepoState(repoDir, plan.plugins, index);
  return n;
}

/** Writes hosts/<serverId>.json when its content changed or the previous one is >= 24h old. */
async function heartbeat(
  repoDir: string,
  serverId: string,
  at: Date,
  unreproducible: Record<string, string>,
  lastError: string | undefined,
): Promise<boolean> {
  const dir = join(repoDir, "hosts");
  const path = join(dir, `${serverId}.json`);
  let prev: Partial<Heartbeat> | undefined;
  try {
    prev = JSON.parse(await readFile(path, "utf8"));
  } catch {
    prev = undefined; // missing or corrupt: rewrite
  }
  const next: Heartbeat = {
    unreproducible: sortedRecord(unreproducible),
    ...(lastError ? { lastError } : {}),
    updatedAt: at.toISOString(),
  };
  if (prev && typeof prev === "object") {
    const prevAt = Date.parse(String(prev.updatedAt));
    const fresh = !Number.isNaN(prevAt) && at.getTime() - prevAt < HEARTBEAT_MAX_AGE_MS;
    if (fresh && heartbeatBody(prev) === heartbeatBody(next)) return false;
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, JSON.stringify(next, null, 2) + "\n");
  return true;
}

function logDryRun(plan: Plan, remote: PluginsFile, log: (m: string) => void) {
  for (const a of plan.actions) log(`dry-run: would ${describe(a)}`);
  for (const id of changedPlugins(plan, remote)) {
    const e = plan.plugins.plugins[id];
    log(`dry-run: would publish plugin ${id}${e.removed ? " (removed)" : ` @ ${e.revision}`}`);
  }
  for (const key of plan.publish) log(`dry-run: would publish ${key}`);
  for (const key of plan.unpublish) log(`dry-run: would unpublish ${key}`);
  if (plan.actions.length === 0 && !plan.changed) log("dry-run: nothing to do");
}

/** One sync cycle: fetch -> inventory -> reconcile -> apply -> publish -> snapshot. Never throws. */
export async function runCycle(d: CycleDeps): Promise<CycleResult> {
  const log = (m: string) => d.log(`${PREFIX} ${m}`);
  let actions = 0;
  try {
    if (!/^[A-Za-z0-9._-]+$/.test(d.serverId) || d.serverId.includes("..")) {
      throw new Error(`unsafe serverId: ${JSON.stringify(d.serverId)}`);
    }
    const repoDir = d.git.dir;
    let unpushed = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await d.git.sync();
      const remote = await readRepoState(repoDir);
      const local = await inventory(d, log);
      const snapshot = await readSnapshot(d.home);
      const at = d.now();
      const plan = reconcile({ snapshot, local, remote, now: at.toISOString(), serverId: d.serverId });
      actions = plan.actions.length;

      if (d.dryRun) {
        logDryRun(plan, remote.plugins, log);
        return { status: "dry-run", actions };
      }

      const failures: string[] = [];
      const stamp = at.toISOString().replace(/[:.]/g, "-") + (attempt > 1 ? `-try${attempt}` : "");
      const { failed } = await applyActions({
        actions: plan.actions,
        cli: d.cli,
        home: d.home,
        repoDir,
        stamp,
        log: (m) => {
          if (m.startsWith("FAILED: ")) failures.push(m.slice("FAILED: ".length));
          log(m);
        },
      });

      let changes = await publish(repoDir, plan, local, remote, failed, log);
      const lastError = failed.length ? failures.join("; ") || `${failed.length} action(s) failed` : undefined;
      if (await heartbeat(repoDir, d.serverId, at, local.unreproducible, lastError)) changes++;

      // On an empty remote, sync() keeps a previous attempt's unpushed commit, so "nothing to
      // commit" can still mean "something to push".
      if (await d.git.commitAll(`sync: ${d.serverId} ${changes} change(s)`)) unpushed = true;
      if (unpushed) {
        if ((await d.git.push()) === "rejected") {
          log(`push rejected (attempt ${attempt}/${MAX_ATTEMPTS})${attempt < MAX_ATTEMPTS ? ", retrying" : ""}`);
          continue;
        }
        unpushed = false;
        log(`pushed ${changes} change(s)`);
      }
      await writeSnapshot(d.home, finalizeSnapshot(plan, failed));
      return { status: "ok", actions };
    }
    throw new Error(`push rejected ${MAX_ATTEMPTS} times; will retry next cycle`);
  } catch (e) {
    const error = errMsg(e);
    log(`cycle failed: ${error}`);
    return { status: "error", actions, error };
  }
}
