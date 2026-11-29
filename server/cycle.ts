import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyActions } from "./apply";
import type { PaseoCli } from "./cli";
import type { GitRepo } from "./git";
import { parsePluginList, scanSettings } from "./inventory";
import { SELF_ID, isSafeKey, type LivePlugin, type LocalInventory, type PluginsFile, type SettingsIndex } from "./model";
import { finalizeSnapshot, keyPlugin, reconcile, type Action, type Plan, type Snapshot } from "./reconcile";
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
  /**
   * One-shot confirmation from the status screen: local deletions the mass-deletion breaker
   * blocked earlier. They're published only if they cover every absence of this cycle.
   */
  confirmedDeletions?: PendingDeletions;
};
export type PendingDeletions = { plugins: string[]; settings: string[] };
export type CycleResult = {
  status: "ok" | "dry-run" | "error";
  actions: number;
  error?: string;
  /** Local deletions blocked by the mass-deletion breaker, awaiting confirmation. */
  pendingDeletions?: PendingDeletions;
};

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

/**
 * Stable summary of an error for the heartbeat: its first non-empty line, trimmed, at most 200
 * chars, so the same failure doesn't rewrite (and commit) the heartbeat every cycle.
 */
const firstLine = (msg: string) => (msg.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim().slice(0, 200);

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Plugin ids whose entry in the plan differs from what the repo already has. */
function changedPlugins(plan: Plan, remote: PluginsFile): string[] {
  return Object.keys(plan.plugins.plugins).filter(
    (id) => JSON.stringify(plan.plugins.plugins[id]) !== JSON.stringify(remote.plugins[id]),
  );
}

/** True when the bytes parse as JSON (a leading UTF-8 BOM is tolerated). Content stays opaque otherwise. */
function isJson(bytes: Buffer): boolean {
  try {
    JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the local inventory, dropping settings keys that must never reach the repo. `unknown` are
 * settings whose local state can't be trusted this cycle (e.g. a file caught mid-write).
 */
async function inventory(
  d: CycleDeps,
  log: (m: string) => void,
): Promise<{ local: LocalInventory; unknown: Set<string>; emptyScan: boolean }> {
  const raw = await d.cli.ls();
  // A list without ourselves isn't a real one (daemon starting, format change, wrong paseoBin):
  // reading it as "everything was uninstalled" would delete every plugin on every host.
  if (!raw.some((e) => typeof e === "object" && e !== null && (e as { id?: unknown }).id === SELF_ID)) {
    throw new Error(
      `paseo plugin ls --json did not list ${SELF_ID} itself (daemon starting, wrong paseoBin or unexpected output); refusing to sync this cycle`,
    );
  }
  const listed = parsePluginList(raw);
  const settings = await scanSettings(d.home);
  const emptyScan = Object.keys(settings).length === 0;
  const unknown = new Set<string>();
  for (const key of Object.keys(settings)) {
    if (!isSafeKey(key)) {
      log(`warning: skipping settings file with unsafe key: ${key}`);
      delete settings[key];
    } else if (!isJson(settings[key].bytes)) {
      log(`warning: skipping ${key} this cycle: not valid JSON (being written?)`);
      delete settings[key];
      unknown.add(key);
    }
  }
  return { local: { ...listed, settings }, unknown, emptyScan };
}

/**
 * Mass-deletion breaker: the plan's local absences cover more than half of the snapshot's plugins
 * or of its settings docs, and there are at least two of them.
 */
function isMassDeletion(plan: Plan, snapshot: Snapshot | null): boolean {
  const p = plan.absences.plugins.length;
  const s = plan.absences.settings.length;
  if (p + s < 2) return false;
  const sp = Object.keys(snapshot?.plugins ?? {}).length;
  const ss = Object.keys(snapshot?.settings ?? {}).length;
  return p > sp / 2 || s > ss / 2;
}

const covers = (c: PendingDeletions | undefined, a: Plan["absences"]) =>
  !!c && a.plugins.every((id) => c.plugins.includes(id)) && a.settings.every((k) => c.settings.includes(k));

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

/**
 * Baseline for the next attempt after a rejected push: what this attempt would have persisted
 * (`finalizeSnapshot`: applied values, converged values, failed items back to their local value),
 * except that every entry this host PUBLISHED in the attempt goes back to the pre-attempt baseline
 * `prev`, since that publication never landed and must still read as a local change. A first boot
 * (null) stays a first boot: its rules already let a newer remote value beat what was applied.
 */
function retryBaseline(
  prev: Snapshot | null,
  plan: Plan,
  failed: Action[],
  observed: Record<string, LivePlugin>,
  remote: PluginsFile,
): Snapshot | null {
  if (!prev) return null;
  const out = finalizeSnapshot(plan, failed, observed);
  for (const key of [...plan.publish, ...plan.unpublish]) {
    if (Object.hasOwn(prev.settings, key)) out.settings[key] = prev.settings[key];
    else delete out.settings[key];
  }
  for (const id of changedPlugins(plan, remote)) {
    if (Object.hasOwn(prev.plugins, id)) out.plugins[id] = prev.plugins[id];
    else delete out.plugins[id];
  }
  return out;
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
  let pending: PendingDeletions | undefined;
  const withPending = (r: CycleResult): CycleResult => (pending ? { ...r, pendingDeletions: pending } : r);
  try {
    if (!/^[A-Za-z0-9._-]+$/.test(d.serverId) || d.serverId.includes("..")) {
      throw new Error(`unsafe serverId: ${JSON.stringify(d.serverId)}`);
    }
    const repoDir = d.git.dir;
    // Baseline for reconcile. Starts as the persisted snapshot; after a rejected push it also holds
    // what the previous attempt successfully applied here, so a retry doesn't read those values as
    // local changes and publish them over a newer remote value.
    let baseline: Snapshot | null = await readSnapshot(d.home);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await d.git.sync();
      const remote = await readRepoState(repoDir);
      const { local, unknown, emptyScan } = await inventory(d, log);
      const snapshot = baseline;
      if (emptyScan && snapshot && Object.keys(snapshot.settings).length > 0) {
        // Nothing at all under plugin-settings/ while we synced settings before: more likely an
        // unreadable/missing directory than every doc deleted. Settings of plugins still installed
        // here are unknown this cycle (an uninstalled plugin's settings are expected to be gone).
        const installed = (key: string) => {
          const owner = keyPlugin(key);
          return Object.hasOwn(local.plugins, owner) || Object.hasOwn(local.unreproducible, owner);
        };
        const held = Object.keys(snapshot.settings).filter(installed);
        if (held.length > 0) {
          log("warning: no local settings found but the last sync had some; publishing no settings deletions this cycle");
          for (const key of held) unknown.add(key);
        }
      }
      const at = d.now();
      const input = { snapshot, local, remote, now: at.toISOString(), serverId: d.serverId };
      let plan = reconcile({ ...input, hold: { settings: unknown } });
      pending = undefined;
      if (isMassDeletion(plan, snapshot)) {
        const { plugins, settings } = plan.absences;
        if (covers(d.confirmedDeletions, plan.absences)) {
          log(`mass deletion confirmed: ${plugins.length} plugins, ${settings.length} settings`);
        } else {
          pending = { plugins: [...plugins], settings: [...settings] };
          log(`mass deletion blocked: ${plugins.length} plugins, ${settings.length} settings — confirm in the status screen`);
          plan = reconcile({ ...input, hold: { plugins, settings: [...unknown, ...settings] } });
        }
      }
      actions = plan.actions.length;

      if (d.dryRun) {
        logDryRun(plan, remote.plugins, log);
        return withPending({ status: "dry-run", actions });
      }

      const stamp = at.toISOString().replace(/[:.]/g, "-") + (attempt > 1 ? `-try${attempt}` : "");
      const { failed, errors, observed } = await applyActions({
        actions: plan.actions,
        cli: d.cli,
        home: d.home,
        repoDir,
        stamp,
        log,
      });

      let changes = await publish(repoDir, plan, local, remote, failed, log);
      const lastError = failed.length
        ? failed.map((a, i) => `${describe(a)}: ${firstLine(errors[i] ?? "")}`).join("; ")
        : undefined;
      if (await heartbeat(repoDir, d.serverId, at, local.unreproducible, lastError)) changes++;

      if (await d.git.commitAll(`sync: ${d.serverId} ${changes} change(s)`)) {
        if ((await d.git.push()) === "rejected") {
          log(`push rejected (attempt ${attempt}/${MAX_ATTEMPTS})${attempt < MAX_ATTEMPTS ? ", retrying" : ""}`);
          baseline = retryBaseline(baseline, plan, failed, observed, remote.plugins);
          continue;
        }
        log(`pushed ${changes} change(s)`);
      }
      await writeSnapshot(d.home, finalizeSnapshot(plan, failed, observed));
      return withPending({ status: "ok", actions });
    }
    throw new Error(`push rejected ${MAX_ATTEMPTS} times; will retry next cycle`);
  } catch (e) {
    const error = errMsg(e);
    log(`cycle failed: ${error}`);
    return withPending({ status: "error", actions, error });
  }
}
