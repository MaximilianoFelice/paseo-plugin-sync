import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { finalizeSnapshot, reconcile, type Action, type Plan, type Snapshot } from "../server/reconcile";
import { readSnapshot, writeSnapshot } from "../server/snapshot";
import type { LivePlugin, LocalInventory, PluginEntry, PluginsFile, SettingsIndex } from "../server/model";

const ME = "host-b";
const OTHER = "host-a";
const NOW = "2026-11-29T12:00:00.000Z";
const T0 = "2026-11-28T00:00:00.000Z";

const npm = (pkg: string, rev: string, enabled = true): LivePlugin => ({
  source: { kind: "npm", packageName: pkg, pluginPath: "." },
  revision: rev,
  enabled,
});
const git = (remote: string, rev: string, enabled = true): LivePlugin => ({
  source: { kind: "git", remote, pluginPath: "." },
  revision: rev,
  enabled,
});
const doc = (hash: string, iso = T0) => ({ hash, mtimeMs: Date.parse(iso), bytes: Buffer.from(hash) });
const live = (p: LivePlugin, updatedAt = T0, updatedBy = OTHER): PluginEntry => ({ ...p, updatedAt, updatedBy });
const tomb = (updatedAt = T0, updatedBy = OTHER): PluginEntry => ({ removed: true, updatedAt, updatedBy });

const SIDEBAR = git("https://github.com/x/sidebar-plus", "5c95921");
const MERMAID = npm("paseo-plugin-mermaid", "0.5.2");
const GROUPS = "sidebar-plus/groups.json";

function inv(plugins: Record<string, LivePlugin> = {}, settings: LocalInventory["settings"] = {}, unreproducible: Record<string, string> = {}): LocalInventory {
  return { plugins, settings, unreproducible };
}
const remote = (plugins: Record<string, PluginEntry> = {}, index: SettingsIndex = {}) => ({ plugins: { plugins } as PluginsFile, index });

/** Simulates Task 5 applying a plan to the local host. */
function applyPlan(local: LocalInventory, plan: Plan, mtimeIso = NOW): LocalInventory {
  const out: LocalInventory = { plugins: { ...local.plugins }, settings: { ...local.settings }, unreproducible: { ...local.unreproducible } };
  for (const a of plan.actions) {
    if (a.type === "install" || a.type === "update") out.plugins[a.id] = a.plugin;
    else if (a.type === "setEnabled") out.plugins[a.id] = { ...out.plugins[a.id], enabled: a.enabled };
    else if (a.type === "remove") delete out.plugins[a.id];
    else if (a.type === "writeSettings") out.settings[a.key] = doc(a.hash, mtimeIso);
    else if (a.type === "deleteSettings") delete out.settings[a.key];
  }
  return out;
}

function snapOf(local: LocalInventory): Snapshot {
  return {
    plugins: { ...local.plugins },
    settings: Object.fromEntries(Object.entries(local.settings).map(([k, d]) => [k, d.hash])),
  };
}

describe("reconcile", () => {
  it("first boot never emits tombstones", () => {
    const plan = reconcile({
      snapshot: null,
      local: inv(),
      remote: remote({ "sidebar-plus": live(SIDEBAR) }, { [GROUPS]: { hash: "g1", updatedAt: T0, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.actions).toEqual([
      { type: "install", id: "sidebar-plus", plugin: SIDEBAR },
      { type: "writeSettings", key: GROUPS, hash: "g1" },
    ]);
    expect(Object.values(plan.plugins.plugins).some((e) => e.removed)).toBe(false);
    expect(Object.values(plan.index).some((e) => e.deleted)).toBe(false);
    expect(plan.unpublish).toEqual([]);
    expect(plan.publish).toEqual([]);
    expect(plan.changed).toBe(false);
    expect(plan.nextSnapshot).toEqual({ plugins: { "sidebar-plus": SIDEBAR }, settings: { [GROUPS]: "g1" } });
  });

  it("first boot seeds empty remote", () => {
    const plugins: Record<string, LivePlugin> = {
      "sidebar-plus": SIDEBAR,
      mermaid: MERMAID,
      a: npm("a", "1"),
      b: npm("b", "1", false),
      c: git("https://x/c", "abc"),
      d: git("https://x/d", "def"),
    };
    const settings = { [GROUPS]: doc("g1", "2026-11-29T10:00:00.000Z"), "mermaid/theme.json": doc("t1") };
    const plan = reconcile({ snapshot: null, local: inv(plugins, settings), remote: remote(), now: NOW, serverId: ME });
    expect(plan.actions).toEqual([]);
    const entries = Object.entries(plan.plugins.plugins);
    expect(entries).toHaveLength(6);
    for (const [id, e] of entries) {
      expect(e.updatedBy).toBe(ME);
      expect(e.updatedAt).toBe(NOW);
      expect(e).toMatchObject(plugins[id]);
    }
    expect(plan.publish).toEqual(["mermaid/theme.json", GROUPS]);
    expect(plan.index[GROUPS]).toEqual({ hash: "g1", updatedAt: "2026-11-29T10:00:00.000Z", updatedBy: ME });
    expect(plan.changed).toBe(true);
  });

  it("local settings edit is published", () => {
    const local = inv({ "sidebar-plus": SIDEBAR }, { [GROUPS]: doc("g2", "2026-11-29T10:00:00.000Z") });
    const plan = reconcile({
      snapshot: { plugins: { "sidebar-plus": SIDEBAR }, settings: { [GROUPS]: "g1" } },
      local,
      remote: remote({ "sidebar-plus": live(SIDEBAR) }, { [GROUPS]: { hash: "g1", updatedAt: T0, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.actions).toEqual([]);
    expect(plan.publish).toEqual([GROUPS]);
    expect(plan.index[GROUPS]).toEqual({ hash: "g2", updatedAt: "2026-11-29T10:00:00.000Z", updatedBy: ME });
    expect(plan.plugins.plugins["sidebar-plus"]).toEqual(live(SIDEBAR));
    expect(plan.changed).toBe(true);
    expect(plan.nextSnapshot.settings[GROUPS]).toBe("g2");
  });

  it("remote settings edit is applied", () => {
    const plan = reconcile({
      snapshot: { plugins: { "sidebar-plus": SIDEBAR }, settings: { [GROUPS]: "g1" } },
      local: inv({ "sidebar-plus": SIDEBAR }, { [GROUPS]: doc("g1") }),
      remote: remote({ "sidebar-plus": live(SIDEBAR) }, { [GROUPS]: { hash: "g2", updatedAt: NOW, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.actions).toEqual([{ type: "writeSettings", key: GROUPS, hash: "g2" }]);
    expect(plan.publish).toEqual([]);
    expect(plan.changed).toBe(false);
    expect(plan.nextSnapshot.settings[GROUPS]).toBe("g2");
  });

  it("settings deletion propagates", () => {
    const snapshot = { plugins: { "sidebar-plus": SIDEBAR }, settings: { [GROUPS]: "g1" } };
    const local = inv({ "sidebar-plus": SIDEBAR }, {});
    const plan = reconcile({
      snapshot,
      local,
      remote: remote({ "sidebar-plus": live(SIDEBAR) }, { [GROUPS]: { hash: "g1", updatedAt: T0, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.index[GROUPS].deleted).toBe(true);
    expect(plan.index[GROUPS]).toMatchObject({ updatedBy: ME, updatedAt: NOW });
    expect(plan.unpublish).toContain(GROUPS);
    expect(plan.publish).toEqual([]);
    expect(plan.actions).toEqual([]);
    expect(plan.changed).toBe(true);
    expect(plan.nextSnapshot.settings[GROUPS]).toBeUndefined();

    // Symmetric: remote deleted → deleteSettings.
    const plan2 = reconcile({
      snapshot,
      local: inv({ "sidebar-plus": SIDEBAR }, { [GROUPS]: doc("g1") }),
      remote: remote({ "sidebar-plus": live(SIDEBAR) }, { [GROUPS]: { deleted: true, updatedAt: NOW, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan2.actions).toEqual([{ type: "deleteSettings", key: GROUPS }]);
    expect(plan2.changed).toBe(false);
    expect(plan2.nextSnapshot.settings[GROUPS]).toBeUndefined();
  });

  it("uninstall propagates", () => {
    const snapshot = { plugins: { mermaid: MERMAID }, settings: { "mermaid/theme.json": "t1" } };
    const plan = reconcile({
      snapshot,
      local: inv({}, {}),
      remote: remote({ mermaid: live(MERMAID) }, { "mermaid/theme.json": { hash: "t1", updatedAt: T0, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.plugins.plugins.mermaid.removed).toBe(true);
    expect(plan.plugins.plugins.mermaid).toMatchObject({ updatedBy: ME, updatedAt: NOW });
    expect(plan.index["mermaid/theme.json"].deleted).toBe(true);
    expect(plan.unpublish).toEqual(["mermaid/theme.json"]);
    expect(plan.actions).toEqual([]);
    expect(plan.changed).toBe(true);
    expect(plan.nextSnapshot).toEqual({ plugins: {}, settings: {} });

    // Remote tombstone → remove (and its settings are deleted).
    const plan2 = reconcile({
      snapshot,
      local: inv({ mermaid: MERMAID }, { "mermaid/theme.json": doc("t1") }),
      remote: remote({ mermaid: tomb(NOW) }, { "mermaid/theme.json": { deleted: true, updatedAt: NOW, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan2.actions).toEqual([
      { type: "deleteSettings", key: "mermaid/theme.json" },
      { type: "remove", id: "mermaid" },
    ]);
    expect(plan2.changed).toBe(false);
    expect(plan2.nextSnapshot).toEqual({ plugins: {}, settings: {} });
  });

  it("last writer wins", () => {
    const run = (localIso: string, remoteIso: string, serverId = ME) =>
      reconcile({
        snapshot: { plugins: {}, settings: { [GROUPS]: "g1" } },
        local: inv({}, { [GROUPS]: doc("gL", localIso) }),
        remote: remote({}, { [GROUPS]: { hash: "gR", updatedAt: remoteIso, updatedBy: OTHER } }),
        now: NOW,
        serverId,
      });
    const remoteNewer = run("2026-11-29T10:00:00.000Z", "2026-11-29T11:00:00.000Z");
    expect(remoteNewer.actions).toEqual([{ type: "writeSettings", key: GROUPS, hash: "gR" }]);
    expect(remoteNewer.publish).toEqual([]);

    const localNewer = run("2026-11-29T11:00:00.000Z", "2026-11-29T10:00:00.000Z");
    expect(localNewer.actions).toEqual([]);
    expect(localNewer.publish).toEqual([GROUPS]);
    expect(localNewer.index[GROUPS]).toEqual({ hash: "gL", updatedAt: "2026-11-29T11:00:00.000Z", updatedBy: ME });

    // Tie → higher serverId wins. "host-b" > "host-a" → local wins.
    const tieHigh = run("2026-11-29T10:00:00.000Z", "2026-11-29T10:00:00.000Z", "host-b");
    expect(tieHigh.publish).toEqual([GROUPS]);
    expect(tieHigh.actions).toEqual([]);
    const tieLow = run("2026-11-29T10:00:00.000Z", "2026-11-29T10:00:00.000Z", "host-0");
    expect(tieLow.publish).toEqual([]);
    expect(tieLow.actions).toEqual([{ type: "writeSettings", key: GROUPS, hash: "gR" }]);
  });

  it("downgrade applies", () => {
    const older = npm("paseo-plugin-mermaid", "0.5.1");
    const plan = reconcile({
      snapshot: { plugins: { mermaid: MERMAID }, settings: {} },
      local: inv({ mermaid: MERMAID }),
      remote: remote({ mermaid: live(older, NOW) }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.actions).toEqual([{ type: "update", id: "mermaid", plugin: older }]);
    expect(plan.changed).toBe(false);
    expect(plan.nextSnapshot.plugins.mermaid).toEqual(older);
  });

  it("applied remote changes are not republished", () => {
    const snapshot: Snapshot = { plugins: { mermaid: MERMAID, x: npm("x", "1") }, settings: { [GROUPS]: "g1", "x/a.json": "a1" } };
    const local = inv({ mermaid: MERMAID, x: npm("x", "1") }, { [GROUPS]: doc("g1"), "x/a.json": doc("a1") });
    const r = remote(
      {
        mermaid: live(npm("paseo-plugin-mermaid", "0.6.0", false), NOW),
        x: tomb(NOW),
        "sidebar-plus": live(SIDEBAR, NOW),
      },
      {
        [GROUPS]: { hash: "g2", updatedAt: NOW, updatedBy: OTHER },
        "x/a.json": { deleted: true, updatedAt: NOW, updatedBy: OTHER },
      },
    );
    const plan = reconcile({ snapshot, local, remote: r, now: NOW, serverId: ME });
    expect(plan.actions.map((a) => a.type)).toEqual(["install", "update", "setEnabled", "writeSettings", "deleteSettings", "remove"]);
    expect(plan.changed).toBe(false);

    const after = applyPlan(local, plan, "2026-11-29T12:05:00.000Z");
    const again = reconcile({
      snapshot: finalizeSnapshot(plan, []),
      local: after,
      remote: { plugins: plan.plugins, index: plan.index },
      now: "2026-11-29T12:10:00.000Z",
      serverId: ME,
    });
    expect(again.actions).toEqual([]);
    expect(again.publish).toEqual([]);
    expect(again.unpublish).toEqual([]);
    expect(again.changed).toBe(false);
  });

  it("failed items keep previous snapshot", () => {
    // Failed install: the id stays out of the snapshot and is retried, never tombstoned.
    const r = remote({ "sidebar-plus": live(SIDEBAR) });
    const plan = reconcile({ snapshot: null, local: inv(), remote: r, now: NOW, serverId: ME });
    const failed: Action[] = plan.actions.filter((a) => a.type === "install");
    expect(failed).toHaveLength(1);
    const snap = finalizeSnapshot(plan, failed);
    expect(snap.plugins["sidebar-plus"]).toBeUndefined();
    const next = reconcile({ snapshot: snap, local: inv(), remote: r, now: NOW, serverId: ME });
    expect(next.actions).toEqual([{ type: "install", id: "sidebar-plus", plugin: SIDEBAR }]);
    expect(next.plugins.plugins["sidebar-plus"].removed).toBeFalsy();
    expect(next.changed).toBe(false);

    // Failed update on first boot: next cycle retries the update and does not publish the old revision.
    const older = npm("paseo-plugin-mermaid", "0.5.1");
    const r2 = remote({ mermaid: live(older) });
    const local2 = inv({ mermaid: MERMAID });
    const plan2 = reconcile({ snapshot: null, local: local2, remote: r2, now: NOW, serverId: ME });
    expect(plan2.actions).toEqual([{ type: "update", id: "mermaid", plugin: older }]);
    const snap2 = finalizeSnapshot(plan2, plan2.actions);
    expect(snap2.plugins.mermaid).toEqual(MERMAID);
    const next2 = reconcile({ snapshot: snap2, local: local2, remote: r2, now: "2026-11-29T12:10:00.000Z", serverId: ME });
    expect(next2.actions).toEqual([{ type: "update", id: "mermaid", plugin: older }]);
    expect(next2.plugins.plugins.mermaid).toEqual(live(older));
    expect(next2.changed).toBe(false);

    // Failed settings write restores the base hash.
    const plan3 = reconcile({
      snapshot: { plugins: {}, settings: { [GROUPS]: "g1" } },
      local: inv({}, { [GROUPS]: doc("g1") }),
      remote: remote({}, { [GROUPS]: { hash: "g2", updatedAt: NOW, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(finalizeSnapshot(plan3, plan3.actions).settings[GROUPS]).toBe("g1");
  });

  it("partial plugin failure retries only the failed part and publishes nothing stale", () => {
    const v1 = npm("p", "1", true);
    const v2off = npm("p", "2", false);
    const r = remote({ p: live(v2off, "2026-11-29T11:00:00.000Z") });
    const start = inv({ p: v1 });
    const plan = reconcile({ snapshot: { plugins: { p: v1 }, settings: {} }, local: start, remote: r, now: NOW, serverId: ME });
    expect(plan.actions).toEqual([
      { type: "update", id: "p", plugin: v2off },
      { type: "setEnabled", id: "p", enabled: false },
    ]);

    // (a) update fails, setEnabled succeeds → local {rev 1, disabled}.
    const snapA = finalizeSnapshot(plan, [plan.actions[0]]);
    expect(snapA.plugins.p).toEqual(npm("p", "1", false));
    const nextA = reconcile({ snapshot: snapA, local: inv({ p: npm("p", "1", false) }), remote: r, now: "2026-11-29T12:10:00.000Z", serverId: ME });
    expect(nextA.actions).toEqual([{ type: "update", id: "p", plugin: v2off }]);
    expect(nextA.plugins.plugins.p).toEqual(r.plugins.plugins.p);
    expect(nextA.changed).toBe(false);

    // (b) setEnabled fails, update succeeds → local {rev 2, enabled}.
    const snapB = finalizeSnapshot(plan, [plan.actions[1]]);
    expect(snapB.plugins.p).toEqual(npm("p", "2", true));
    const nextB = reconcile({ snapshot: snapB, local: inv({ p: npm("p", "2", true) }), remote: r, now: "2026-11-29T12:10:00.000Z", serverId: ME });
    expect(nextB.actions).toEqual([{ type: "setEnabled", id: "p", enabled: false }]);
    expect(nextB.plugins.plugins.p).toEqual(r.plugins.plugins.p);
    expect(nextB.changed).toBe(false);
  });

  it("first boot applies remote deletions", () => {
    const plan = reconcile({
      snapshot: null,
      local: inv({ mermaid: MERMAID }, { "mermaid/theme.json": doc("t1"), [GROUPS]: doc("g1") }),
      remote: remote(
        { mermaid: tomb(NOW) },
        { "mermaid/theme.json": { deleted: true, updatedAt: NOW, updatedBy: OTHER }, [GROUPS]: { deleted: true, updatedAt: NOW, updatedBy: OTHER } },
      ),
      now: NOW,
      serverId: ME,
    });
    expect(plan.actions).toEqual([
      { type: "deleteSettings", key: "mermaid/theme.json" },
      { type: "deleteSettings", key: GROUPS },
      { type: "remove", id: "mermaid" },
    ]);
    expect(plan.plugins.plugins.mermaid).toEqual(tomb(NOW));
    expect(plan.publish).toEqual([]);
    expect(plan.unpublish).toEqual([]);
    expect(plan.changed).toBe(false);
    expect(plan.nextSnapshot).toEqual({ plugins: {}, settings: {} });
  });

  it("self is ignored", () => {
    const self = npm("paseo-sync", "9.9.9");
    const plan = reconcile({
      snapshot: { plugins: { "paseo-sync": npm("paseo-sync", "1.0.0") }, settings: { "paseo-sync/config.json": "c0" } },
      local: inv({ "paseo-sync": npm("paseo-sync", "1.0.0") }, { "paseo-sync/config.json": doc("c1") }),
      remote: remote({ "paseo-sync": live(self, NOW) }, { "paseo-sync/config.json": { hash: "c2", updatedAt: NOW, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.actions).toEqual([]);
    expect(plan.publish).toEqual([]);
    expect(plan.unpublish).toEqual([]);
    expect(plan.changed).toBe(false);

    const plan2 = reconcile({
      snapshot: null,
      local: inv({ "paseo-sync": self }, { "paseo-sync/config.json": doc("c1") }),
      remote: remote(),
      now: NOW,
      serverId: ME,
    });
    expect(plan2.actions).toEqual([]);
    expect(plan2.plugins.plugins["paseo-sync"]).toBeUndefined();
    expect(plan2.publish).toEqual([]);
    expect(plan2.changed).toBe(false);
  });

  it("unreproducible plugins are never acted on but their settings sync", () => {
    const plan = reconcile({
      snapshot: { plugins: { dev: npm("dev", "1") }, settings: {} },
      local: inv({}, { "dev/a.json": doc("a1") }, { dev: "directory source" }),
      remote: remote({ dev: live(npm("dev", "2"), NOW) }),
      now: NOW,
      serverId: ME,
    });
    expect(plan.actions).toEqual([]);
    expect(plan.plugins.plugins.dev).toEqual(live(npm("dev", "2"), NOW));
    expect(plan.publish).toEqual(["dev/a.json"]);
  });
});

describe("reconcile hold", () => {
  it("held settings and plugins (and a held plugin's settings) keep their snapshot entry, no action, no publication", () => {
    const snapshot: Snapshot = { plugins: { mermaid: MERMAID }, settings: { [GROUPS]: "g1", "mermaid/t.json": "t1" } };
    const plan = reconcile({
      snapshot,
      local: inv({}, {}),
      remote: remote({ mermaid: live(MERMAID) }, { [GROUPS]: { hash: "g2", updatedAt: T0, updatedBy: OTHER }, "mermaid/t.json": { hash: "t1", updatedAt: T0, updatedBy: OTHER } }),
      now: NOW,
      serverId: ME,
      hold: { plugins: ["mermaid"], settings: [GROUPS] },
    });
    expect(plan.actions).toEqual([]);
    expect(plan.changed).toBe(false);
    expect(plan.absences).toEqual({ plugins: [], settings: [] });
    expect(plan.nextSnapshot).toEqual(snapshot);
  });

  it("absences list local-origin tombstones and deletions, not those following a remote tombstone", () => {
    const X = npm("x", "1");
    const plan = reconcile({
      snapshot: { plugins: { mermaid: MERMAID, x: X }, settings: { "mermaid/t.json": "t1", "x/a.json": "a1" } },
      local: inv({}, {}),
      remote: remote(
        { mermaid: live(MERMAID), x: tomb() },
        { "mermaid/t.json": { hash: "t1", updatedAt: T0, updatedBy: OTHER }, "x/a.json": { hash: "a1", updatedAt: T0, updatedBy: OTHER } },
      ),
      now: NOW,
      serverId: ME,
    });
    expect(plan.absences).toEqual({ plugins: ["mermaid"], settings: ["mermaid/t.json"] });
    expect(plan.unpublish.sort()).toEqual(["mermaid/t.json", "x/a.json"]);
  });
});

describe("snapshot io", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });
  it("returns null when missing and round-trips", async () => {
    const home = await mkdtemp(join(tmpdir(), "snap-"));
    dirs.push(home);
    expect(await readSnapshot(home)).toBeNull();
    const s: Snapshot = { plugins: { mermaid: MERMAID }, settings: { [GROUPS]: "g1" } };
    await writeSnapshot(home, s);
    expect(await readSnapshot(home)).toEqual(s);
  });

  it("writes atomically (tmp + rename): a reader holding the old file never sees a partial write", async () => {
    const home = await mkdtemp(join(tmpdir(), "snap-"));
    dirs.push(home);
    await writeSnapshot(home, { plugins: {}, settings: { [GROUPS]: "old" } });
    const path = join(home, "plugin-sync", "last-synced.json");
    const held = join(home, "held.json");
    await link(path, held); // same inode as the current snapshot
    await writeSnapshot(home, { plugins: { mermaid: MERMAID }, settings: { [GROUPS]: "new" } });
    expect(JSON.parse(await readFile(held, "utf8")).settings[GROUPS]).toBe("old");
    expect((await readSnapshot(home))?.settings[GROUPS]).toBe("new");
    expect((await readdir(join(home, "plugin-sync"))).sort()).toEqual(["last-synced.json"]);
  });

  it("rejects non-object snapshots with a clear error (never read as first boot)", async () => {
    const home = await mkdtemp(join(tmpdir(), "snap-"));
    dirs.push(home);
    await mkdir(join(home, "plugin-sync"), { recursive: true });
    const path = join(home, "plugin-sync", "last-synced.json");
    for (const bad of ["[]", "null", "42", '"x"', '{"plugins":[],"settings":{}}', '{"plugins":{},"settings":null}', '{"plugins":null,"settings":{}}']) {
      await writeFile(path, bad);
      await expect(readSnapshot(home), bad).rejects.toThrow(/last-synced\.json/);
    }
  });
});
