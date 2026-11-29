import {
  SELF_ID,
  isSafeKey,
  type LivePlugin,
  type LocalInventory,
  type PluginEntry,
  type PluginSource,
  type PluginsFile,
  type SettingsIndex,
  type SettingsIndexEntry,
  type SettingsKey,
} from "./model";

export type Snapshot = { plugins: Record<string, LivePlugin>; settings: Record<SettingsKey, string /* hash */> };
export type Action =
  | { type: "install"; id: string; plugin: LivePlugin }
  | { type: "update"; id: string; plugin: LivePlugin }
  | { type: "setEnabled"; id: string; enabled: boolean }
  | { type: "writeSettings"; key: SettingsKey; hash: string }
  | { type: "deleteSettings"; key: SettingsKey }
  | { type: "remove"; id: string };
export type Plan = {
  actions: Action[];
  plugins: PluginsFile;
  index: SettingsIndex;
  publish: SettingsKey[];
  unpublish: SettingsKey[];
  base: Snapshot;
  nextSnapshot: Snapshot;
  changed: boolean;
  /**
   * Absences this host originates and publishes: plugin tombstones and settings marked deleted
   * because they're gone locally. Deletions that follow a remote tombstone are not included.
   */
  absences: { plugins: string[]; settings: SettingsKey[] };
};

export type ReconcileInput = {
  snapshot: Snapshot | null;
  local: LocalInventory;
  remote: { plugins: PluginsFile; index: SettingsIndex };
  now: string;
  serverId: string;
  /**
   * Entries whose local state is unknown or must not be acted on this cycle: no action, nothing
   * published for them, their snapshot entry is kept as-is. Settings of a held plugin are held too.
   */
  hold?: { plugins?: Iterable<string>; settings?: Iterable<SettingsKey> };
};

const ACTION_ORDER: Action["type"][] = ["install", "update", "setEnabled", "writeSettings", "deleteSettings", "remove"];

/** Plugin id that owns a settings key: segment before the first "/". */
export const keyPlugin = (key: SettingsKey) => key.split("/", 1)[0];

function sameSource(a: PluginSource, b: PluginSource): boolean {
  return (
    a.kind === b.kind &&
    a.remote === b.remote &&
    a.packageName === b.packageName &&
    a.pluginPath === b.pluginPath &&
    a.registry?.url === b.registry?.url &&
    a.registry?.id === b.registry?.id
  );
}

function samePlugin(a: LivePlugin | undefined, b: LivePlugin | undefined): boolean {
  if (!a || !b) return a === b;
  return a.revision === b.revision && a.enabled === b.enabled && sameSource(a.source, b.source);
}

function toLive(e: PluginEntry): LivePlugin | undefined {
  if (e.removed) return undefined;
  return { source: e.source, revision: e.revision, enabled: e.enabled };
}

function ts(iso: string): number {
  const n = Date.parse(iso);
  return Number.isNaN(n) ? -Infinity : n;
}

/** True when the local side wins a last-writer-wins conflict. */
function localWins(localAt: string, remoteAt: string, serverId: string, remoteBy: string): boolean {
  const l = ts(localAt);
  const r = ts(remoteAt);
  if (l !== r) return l > r;
  return serverId > remoteBy;
}

const sorted = (...sets: Iterable<string>[]) => [...new Set(sets.flatMap((s) => [...s]))].sort();

export function reconcile(i: ReconcileInput): Plan {
  const { snapshot, local, remote, now, serverId } = i;
  const heldPlugins = new Set(i.hold?.plugins ?? []);
  const heldSettings = new Set(i.hold?.settings ?? []);
  const absences: Plan["absences"] = { plugins: [], settings: [] };
  const unreproducible = new Set(Object.keys(local.unreproducible));

  const base: Snapshot = { plugins: {}, settings: {} };
  for (const [id, p] of Object.entries(local.plugins)) {
    if (id !== SELF_ID && !unreproducible.has(id)) base.plugins[id] = p;
  }
  for (const [key, d] of Object.entries(local.settings)) {
    if (keyPlugin(key) !== SELF_ID) base.settings[key] = d.hash;
  }

  const plugins: PluginsFile = { plugins: { ...remote.plugins.plugins } };
  const index: SettingsIndex = { ...remote.index };
  const actions: Action[] = [];
  const publish: SettingsKey[] = [];
  const unpublish: SettingsKey[] = [];
  const next: Snapshot = { plugins: {}, settings: {} };
  let changed = false;

  /** Plugins removed locally by this cycle's decision (we publish a tombstone). */
  const tombstoned = new Set<string>();
  /** Plugins removed from this host because of a remote tombstone. */
  const removing = new Set<string>();

  // ---- plugins ----
  const pluginIds = sorted(
    Object.keys(snapshot?.plugins ?? {}),
    Object.keys(base.plugins),
    Object.keys(remote.plugins.plugins),
  ).filter((id) => id !== SELF_ID && !unreproducible.has(id));

  for (const id of pluginIds) {
    const S = snapshot?.plugins[id];
    const L = base.plugins[id];
    const R = remote.plugins.plugins[id];
    const RL = R ? toLive(R) : undefined;

    if (heldPlugins.has(id)) {
      if (S) next.plugins[id] = S;
      continue;
    }

    let localChanged: boolean;
    let remoteChanged: boolean;
    if (snapshot) {
      localChanged = !samePlugin(L, S);
      // A missing remote entry (no tombstone) is never read as a deletion: the local value
      // is republished instead (see below).
      remoteChanged = R !== undefined && !samePlugin(RL, S);
    } else {
      // First boot: never publish absences; only add what the repo lacks entirely. Everything in
      // the repo is applied, including tombstones (a repo deletion is not a local absence).
      localChanged = L !== undefined && R === undefined;
      remoteChanged = R !== undefined && !samePlugin(RL, L);
    }

    let useLocal: boolean;
    if (localChanged && remoteChanged) {
      if (samePlugin(L, RL)) useLocal = false; // already converged
      else if (!snapshot) useLocal = false; // first boot: repo wins
      else useLocal = localWins(now, R!.updatedAt, serverId, R!.updatedBy);
    } else if (localChanged) useLocal = true;
    else if (remoteChanged) useLocal = false;
    else {
      // Nothing changed. Republish local if the remote lost the entry entirely.
      useLocal = R === undefined && L !== undefined;
      if (!useLocal) {
        if (L) next.plugins[id] = L;
        continue;
      }
    }

    if (useLocal) {
      if (L) {
        next.plugins[id] = L;
        if (!samePlugin(L, RL)) {
          plugins.plugins[id] = { ...L, updatedAt: now, updatedBy: serverId };
          changed = true;
        }
      } else {
        if (R && !R.removed) {
          plugins.plugins[id] = { removed: true, updatedAt: now, updatedBy: serverId };
          changed = true;
          absences.plugins.push(id);
        }
        tombstoned.add(id);
      }
    } else {
      if (RL) {
        next.plugins[id] = RL;
        if (!L) actions.push({ type: "install", id, plugin: RL });
        else {
          if (L.revision !== RL.revision || !sameSource(L.source, RL.source)) actions.push({ type: "update", id, plugin: RL });
          if (L.enabled !== RL.enabled) actions.push({ type: "setEnabled", id, enabled: RL.enabled });
        }
      } else if (L) {
        actions.push({ type: "remove", id });
        removing.add(id);
      }
    }
  }

  // ---- settings ----
  const keys = sorted(
    Object.keys(snapshot?.settings ?? {}),
    Object.keys(base.settings),
    Object.keys(remote.index),
  ).filter((k) => keyPlugin(k) !== SELF_ID && isSafeKey(k));

  /** `localOrigin`: the doc is gone here (not following a remote tombstone of its plugin). */
  const markDeleted = (key: SettingsKey, localOrigin: boolean) => {
    const R = index[key];
    if (R && !R.deleted) {
      index[key] = { deleted: true, updatedAt: now, updatedBy: serverId };
      unpublish.push(key);
      changed = true;
      if (localOrigin && !remote.plugins.plugins[keyPlugin(key)]?.removed) absences.settings.push(key);
    }
  };

  for (const key of keys) {
    const owner = keyPlugin(key);
    const S = snapshot?.settings[key];
    const Ldoc = local.settings[key];
    const L = base.settings[key];
    const R: SettingsIndexEntry | undefined = remote.index[key];
    const RH = R && !R.deleted ? R.hash : undefined;

    if (removing.has(owner)) {
      // The plugin is being uninstalled here because of a remote tombstone: its settings go too.
      if (L !== undefined) actions.push({ type: "deleteSettings", key });
      markDeleted(key, false);
      continue;
    }
    if (heldSettings.has(key) || heldPlugins.has(owner)) {
      if (S !== undefined) next.settings[key] = S;
      continue;
    }
    if (tombstoned.has(owner) && L === undefined) {
      // Uninstalled locally (Paseo removed its settings): mark its docs deleted in the repo.
      markDeleted(key, true);
      continue;
    }

    let localChanged: boolean;
    let remoteChanged: boolean;
    if (snapshot) {
      localChanged = L !== S;
      remoteChanged = R !== undefined && RH !== S;
    } else {
      localChanged = L !== undefined && R === undefined;
      remoteChanged = R !== undefined && RH !== L;
    }
    const localAt = Ldoc ? new Date(Ldoc.mtimeMs).toISOString() : now;

    let useLocal: boolean;
    if (localChanged && remoteChanged) {
      if (L === RH) useLocal = false;
      else if (!snapshot) useLocal = false;
      else useLocal = localWins(localAt, R!.updatedAt, serverId, R!.updatedBy);
    } else if (localChanged) useLocal = true;
    else if (remoteChanged) useLocal = false;
    else {
      useLocal = R === undefined && L !== undefined;
      if (!useLocal) {
        if (L !== undefined) next.settings[key] = L;
        continue;
      }
    }

    if (useLocal) {
      if (L !== undefined) {
        next.settings[key] = L;
        if (L !== RH) {
          index[key] = { hash: L, updatedAt: localAt, updatedBy: serverId };
          publish.push(key);
          changed = true;
        }
      } else {
        markDeleted(key, true);
      }
    } else {
      if (RH !== undefined) {
        next.settings[key] = RH;
        if (L !== RH) actions.push({ type: "writeSettings", key, hash: RH });
      } else if (L !== undefined) {
        actions.push({ type: "deleteSettings", key });
      }
    }
  }

  actions.sort((a, b) => ACTION_ORDER.indexOf(a.type) - ACTION_ORDER.indexOf(b.type)); // stable: keeps sorted ids/keys

  return { actions, plugins, index, publish, unpublish, base, nextSnapshot: next, changed, absences };
}

/**
 * Snapshot to persist after applying a plan. For each failed action the key is restored to this
 * host's pre-cycle local value (`plan.base`; for a partly done install, its `observed` state), so the next cycle sees "remote differs, local
 * unchanged" and retries instead of treating the stale local value as a local change.
 */
export function finalizeSnapshot(
  plan: Plan,
  failed: Action[],
  observed: Record<string, LivePlugin> = {},
): Snapshot {
  const out: Snapshot = { plugins: { ...plan.nextSnapshot.plugins }, settings: { ...plan.nextSnapshot.settings } };
  for (const a of failed) {
    if (a.type === "install" && observed[a.id]) {
      // Partly installed: record what is really there, so next cycle sees "local unchanged, remote
      // differs" and retries only the missing part instead of publishing this state over the remote.
      out.plugins[a.id] = observed[a.id];
    } else if (a.type === "writeSettings" || a.type === "deleteSettings") {
      const v = plan.base.settings[a.key];
      if (v === undefined) delete out.settings[a.key];
      else out.settings[a.key] = v;
    } else {
      const v = plan.base.plugins[a.id];
      const cur = out.plugins[a.id];
      // update / setEnabled restore only their own fields, so a partial success is kept and only
      // the failed part looks "remote differs, local unchanged" next cycle.
      if (a.type === "update" && v && cur) out.plugins[a.id] = { ...cur, source: v.source, revision: v.revision };
      else if (a.type === "setEnabled" && v && cur) out.plugins[a.id] = { ...cur, enabled: v.enabled };
      else if (v === undefined) delete out.plugins[a.id];
      else out.plugins[a.id] = v;
    }
  }
  return out;
}
