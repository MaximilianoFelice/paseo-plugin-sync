import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PaseoCli } from "../server/cli";
import { runCycle } from "../server/cycle";
import { realExec, type Exec } from "../server/exec";
import { GitRepo } from "../server/git";
import { SELF_ID } from "../server/model";
import fixture from "./fixtures/ls-windows.json";

const exec: Exec = (cmd, args, opts = {}) =>
  realExec(cmd, args, {
    timeoutMs: 30_000,
    ...opts,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...opts.env },
  });

type Identity = Record<string, any>;
type Row = { identity: Identity; revision: string; enabled: boolean };
/** Every plugin the fake "world" knows: id -> identity + latest revision. */
const catalog: Record<string, { identity: Identity; latest: string }> = Object.fromEntries(
  (fixture as any[]).map((e) => [e.id, { identity: e.installation.identity, latest: e.installation.currentRevision }]),
);

/** In-memory stand-in for `paseo plugin ...` on one home. */
class FakeCli {
  table: Record<string, Row> = {
    [SELF_ID]: { identity: { kind: "git", remote: "https://example.invalid/sync.git" }, revision: "x", enabled: true },
  };
  calls: string[] = [];
  constructor(private readonly home: string) {}

  install(id: string, revision = catalog[id].latest, enabled = true) {
    this.table[id] = { identity: catalog[id].identity, revision, enabled };
  }
  private find(spec: string): string {
    const hit = Object.entries(catalog).find(([, c]) => {
      const i = c.identity;
      return (
        i.registry?.id === spec ||
        (i.kind === "git" && spec === `git:${i.remote}`) ||
        (i.kind === "npm" && spec === `npm:${i.packageName}`)
      );
    });
    if (!hit) throw new Error(`unknown source ${spec}`);
    return hit[0];
  }
  private need(id: string): Row {
    const r = this.table[id];
    if (!r) throw new Error(`not installed: ${id}`);
    return r;
  }

  async ls(): Promise<unknown[]> {
    this.calls.push("ls");
    return Object.entries(this.table).map(([id, r]) => ({
      id,
      enabled: r.enabled,
      status: "running",
      installation: { identity: r.identity, currentRevision: r.revision },
    }));
  }
  async add(source: string, ref?: string) {
    this.calls.push(`add ${source}${ref ? ` --ref ${ref}` : ""}`);
    const m = /^(npm:.+)@([^@/]+)$/.exec(source);
    const id = this.find(m ? m[1] : source);
    this.install(id, ref ?? (m ? m[2] : catalog[id].latest));
  }
  async update(id: string, t: { ref?: string; version?: string } | "latest") {
    this.calls.push(`update ${id}`);
    const r = this.need(id);
    r.revision = t === "latest" ? catalog[id].latest : (t.ref ?? t.version ?? catalog[id].latest);
  }
  async remove(id: string) {
    this.calls.push(`remove ${id}`);
    this.need(id);
    delete this.table[id];
    // Paseo deletes a plugin's settings on uninstall.
    rmSync(join(this.home, "plugin-settings", id), { recursive: true, force: true });
  }
  async enable(id: string) {
    this.calls.push(`enable ${id}`);
    this.need(id).enabled = true;
  }
  async disable(id: string) {
    this.calls.push(`disable ${id}`);
    this.need(id).enabled = false;
  }
  async reload(id: string) {
    this.calls.push(`reload ${id}`);
  }
  mutations() {
    return this.calls.filter((c) => c !== "ls");
  }
}

let root: string;
let remote: string;
let t: number;
const clock = () => new Date((t += 60_000));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "paseo-cycle-"));
  remote = join(root, "remote.git");
  t = Date.now();
  await exec("git", ["init", "--bare", "-b", "main", remote]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Host = { home: string; serverId: string; cli: FakeCli; git: GitRepo; logs: string[] };
function host(name: string, git?: GitRepo): Host {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  return {
    home,
    serverId: `srv-${name}`,
    cli: new FakeCli(home),
    git: git ?? new GitRepo(exec, join(home, "plugin-sync", "state"), remote, "main", `srv-${name}`),
    logs: [],
  };
}
const cycle = (
  h: Host,
  dryRun = false,
  now: () => Date = clock,
  confirmedDeletions?: { plugins: string[]; settings: string[] },
) =>
  runCycle({
    confirmedDeletions,
    home: h.home,
    serverId: h.serverId,
    cli: h.cli as unknown as PaseoCli,
    git: h.git,
    dryRun,
    now,
    log: (m) => h.logs.push(m),
  });

const settingsPath = (h: Host, key: string) => join(h.home, "plugin-settings", ...key.split("/"));
const writeSetting = (h: Host, key: string, text: string) => {
  mkdirSync(join(settingsPath(h, key), ".."), { recursive: true });
  writeFileSync(settingsPath(h, key), text);
};
const readSetting = (h: Host, key: string) => readFileSync(settingsPath(h, key), "utf8");

const remoteHead = async () =>
  (await exec("git", ["--git-dir", remote, "rev-parse", "--verify", "--quiet", "main"]).catch(() => ({ stdout: "" })))
    .stdout.trim();
const remoteFile = async (path: string) => (await exec("git", ["--git-dir", remote, "show", `main:${path}`])).stdout;
const remoteFileExists = (path: string) =>
  exec("git", ["--git-dir", remote, "cat-file", "-e", `main:${path}`]).then(
    () => true,
    () => false,
  );
const remotePlugins = async () => JSON.parse(await remoteFile("plugins.json")).plugins;

const GROUPS = '{"groups":[{"name":"work","projects":["a","b"]}]}\n';

/** A seeds the repo with three plugins and Sidebar+ groups; B (empty, first boot) joins. */
async function seeded() {
  const A = host("a");
  A.cli.install("sidebar-plus");
  A.cli.install("mermaid");
  A.cli.install("better-paseo", catalog["better-paseo"].latest, false);
  writeSetting(A, "sidebar-plus/groups.json", GROUPS);
  writeSetting(A, "mermaid/theme.json", '{"theme":"dark"}');
  writeSetting(A, `${SELF_ID}/config.json`, '{"repo":"secret"}');
  expect(await cycle(A)).toMatchObject({ status: "ok", actions: 0 });

  const B = host("b");
  const r = await cycle(B);
  expect(r).toMatchObject({ status: "ok" });
  expect(r.actions).toBeGreaterThan(0);
  return { A, B };
}

describe("runCycle", { timeout: 60_000 }, () => {
  it("A seeds the repo; B on first boot installs A's plugins and copies sidebar-plus/groups.json", async () => {
    const { A, B } = await seeded();

    const plugins = await remotePlugins();
    expect(Object.keys(plugins).sort()).toEqual(["better-paseo", "mermaid", "sidebar-plus"]);
    expect(plugins["better-paseo"]).toMatchObject({ enabled: false, updatedBy: "srv-a" });
    expect(await remoteFile("settings/sidebar-plus/groups.json")).toBe(GROUPS);
    expect(await remoteFileExists(`settings/${SELF_ID}/config.json`)).toBe(false);
    const hb = JSON.parse(await remoteFile("hosts/srv-a.json"));
    expect(hb).toMatchObject({ unreproducible: {} });
    expect(typeof hb.updatedAt).toBe("string");
    const log = await exec("git", ["--git-dir", remote, "log", "--format=%s"]);
    expect(log.stdout).toMatch(/^sync: srv-a \d+ change\(s\)$/m);

    expect(Object.keys(B.cli.table).sort()).toEqual([SELF_ID, "better-paseo", "mermaid", "sidebar-plus"].sort());
    expect(B.cli.table["better-paseo"].enabled).toBe(false);
    expect(B.cli.table["mermaid"].revision).toBe(catalog["mermaid"].latest);
    expect(readSetting(B, "sidebar-plus/groups.json")).toBe(GROUPS);
    expect(readSetting(B, "mermaid/theme.json")).toBe('{"theme":"dark"}');
    expect(existsSync(join(B.home, "plugin-sync", "last-synced.json"))).toBe(true);

    // Converged: another round on both is a no-op.
    const head = await remoteHead();
    expect(await cycle(B)).toMatchObject({ status: "ok", actions: 0 });
    expect(await cycle(A)).toMatchObject({ status: "ok", actions: 0 });
    expect(await remoteHead()).toBe(head);
  });

  it("B edits the doc -> A receives it", async () => {
    const { A, B } = await seeded();
    const edited = '{"groups":[{"name":"home","projects":["c"]}]}\n';
    writeSetting(B, "sidebar-plus/groups.json", edited);
    expect(await cycle(B)).toMatchObject({ status: "ok", actions: 0 });
    expect(await remoteFile("settings/sidebar-plus/groups.json")).toBe(edited);

    A.cli.calls = [];
    expect(await cycle(A)).toMatchObject({ status: "ok", actions: 1 });
    expect(readSetting(A, "sidebar-plus/groups.json")).toBe(edited);
    expect(A.cli.mutations()).toEqual(["reload sidebar-plus"]);
    const backups = join(A.home, "plugin-sync", "backups");
    const [stamp] = readdirSync(backups);
    expect(readFileSync(join(backups, stamp, "sidebar-plus", "groups.json"), "utf8")).toBe(GROUPS);
  });

  it("A uninstalls mermaid -> B removes it", async () => {
    const { A, B } = await seeded();
    await A.cli.remove("mermaid");
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    const plugins = await remotePlugins();
    expect(plugins.mermaid).toMatchObject({ removed: true, updatedBy: "srv-a" });
    expect(JSON.parse(await remoteFile("settings-index.json"))["mermaid/theme.json"]).toMatchObject({ deleted: true });
    expect(await remoteFileExists("settings/mermaid/theme.json")).toBe(false);

    B.cli.calls = [];
    expect(await cycle(B)).toMatchObject({ status: "ok" });
    expect(B.cli.table.mermaid).toBeUndefined();
    expect(B.cli.mutations()).toContain("remove mermaid");
    expect(existsSync(settingsPath(B, "mermaid/theme.json"))).toBe(false);
    // its settings were backed up before removal
    const backups = join(B.home, "plugin-sync", "backups");
    expect(existsSync(backups)).toBe(true);
    // and the removal doesn't bounce back
    expect(await cycle(A)).toMatchObject({ status: "ok", actions: 0 });
    expect(A.cli.table.mermaid).toBeUndefined();
  });

  it("retries on rejected push", async () => {
    const { A, B: B2 } = await seeded();
    // B's first push races with A: A's whole cycle lands first, so B's push is rejected.
    let raced = false;
    class RacingRepo extends GitRepo {
      override async push() {
        if (!raced) {
          raced = true;
          expect(await cycle(A)).toMatchObject({ status: "ok" });
        }
        return super.push();
      }
    }
    B2.git = new RacingRepo(exec, join(B2.home, "plugin-sync", "state"), remote, "main", "srv-b");

    const editedByA = '{"groups":[{"name":"from-a"}]}\n';
    writeSetting(A, "sidebar-plus/groups.json", editedByA);
    B2.cli.install("progress");

    const r = await cycle(B2);
    expect(r).toMatchObject({ status: "ok" });
    expect(raced).toBe(true);
    expect(B2.logs.some((l) => /rejected/i.test(l))).toBe(true);

    const plugins = await remotePlugins();
    expect(plugins.progress).toMatchObject({ updatedBy: "srv-b", revision: catalog.progress.latest });
    expect(await remoteFile("settings/sidebar-plus/groups.json")).toBe(editedByA);
    expect(readSetting(B2, "sidebar-plus/groups.json")).toBe(editedByA);
  });

  it("a retry after a rejected push does not revert another host's concurrent change", async () => {
    const { A, B } = await seeded();
    // A disables mermaid and sidebar-plus and edits groups; all reach the repo.
    await A.cli.disable("mermaid");
    await A.cli.disable("sidebar-plus");
    writeSetting(A, "sidebar-plus/groups.json", '{"v":"x"}\n');
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    // A edits groups again now (mtime earlier than B's upcoming apply write), not yet synced.
    writeSetting(A, "sidebar-plus/groups.json", '{"v":"y"}\n');

    // B: attempt 1 applies mermaid disabled + groups x; while it pushes, A re-enables mermaid
    // and publishes groups y, so B's push is rejected.
    let raced = false;
    class RacingRepo extends GitRepo {
      override async push() {
        if (!raced) {
          raced = true;
          await A.cli.enable("mermaid");
          await A.cli.enable("sidebar-plus");
          expect(await cycle(A)).toMatchObject({ status: "ok" });
        }
        return super.push();
      }
    }
    B.git = new RacingRepo(exec, join(B.home, "plugin-sync", "state"), remote, "main", "srv-b");
    await new Promise((r) => setTimeout(r, 20)); // B's apply write gets a later mtime than A's edit
    B.cli.install("progress");
    // B also disabled sidebar-plus locally: attempt 1 converges with the repo without any action.
    await B.cli.disable("sidebar-plus");
    expect(await cycle(B)).toMatchObject({ status: "ok" });
    expect(raced).toBe(true);

    const plugins = await remotePlugins();
    expect(plugins.mermaid).toMatchObject({ enabled: true, updatedBy: "srv-a" });
    expect(plugins["sidebar-plus"]).toMatchObject({ enabled: true, updatedBy: "srv-a" });
    expect(plugins.progress).toMatchObject({ updatedBy: "srv-b" });
    expect(B.cli.table["sidebar-plus"].enabled).toBe(true);
    expect(await remoteFile("settings/sidebar-plus/groups.json")).toBe('{"v":"y"}\n');
    expect(B.cli.table.mermaid.enabled).toBe(true);
    expect(readSetting(B, "sidebar-plus/groups.json")).toBe('{"v":"y"}\n');
    // and A is not downgraded afterwards: its only action is installing B's new plugin
    A.cli.calls = [];
    expect(await cycle(A)).toMatchObject({ status: "ok", actions: 1 });
    expect(A.cli.mutations()).toEqual([`add ${catalog.progress.identity.registry.id}`]);
    expect(A.cli.table.mermaid.enabled).toBe(true);
    expect(A.cli.table["sidebar-plus"].enabled).toBe(true);
    expect(readSetting(A, "sidebar-plus/groups.json")).toBe('{"v":"y"}\n');
  });

  it("push failure on an empty remote writes no snapshot; next cycle publishes and pushes", async () => {
    class FlakyRepo extends GitRepo {
      fail = true;
      override async push() {
        if (this.fail) throw new Error("network down");
        return super.push();
      }
    }
    const A = host("a");
    const git = new FlakyRepo(exec, join(A.home, "plugin-sync", "state"), remote, "main", "srv-a");
    A.git = git;
    A.cli.install("mermaid");
    writeSetting(A, "mermaid/theme.json", "{}");
    expect(await cycle(A)).toMatchObject({ status: "error", error: expect.stringMatching(/network down/) });
    expect(existsSync(join(A.home, "plugin-sync", "last-synced.json"))).toBe(false);
    expect(await remoteHead()).toBe("");

    git.fail = false;
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    expect(Object.keys(await remotePlugins())).toEqual(["mermaid"]);
    expect(await remoteFile("settings/mermaid/theme.json")).toBe("{}");
    expect(existsSync(join(A.home, "plugin-sync", "last-synced.json"))).toBe(true);
  });

  it("gives up after 3 rejected pushes without writing the snapshot", async () => {
    class AlwaysRejected extends GitRepo {
      pushes = 0;
      override async push() {
        this.pushes++;
        return "rejected" as const;
      }
    }
    const A = host("a");
    const git = new AlwaysRejected(exec, join(A.home, "plugin-sync", "state"), remote, "main", "srv-a");
    A.git = git;
    A.cli.install("mermaid");
    const r = await cycle(A);
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/reject/i);
    expect(git.pushes).toBe(3);
    expect(existsSync(join(A.home, "plugin-sync", "last-synced.json"))).toBe(false);
  });

  it("dryRun modifies neither the remote repo nor the home", async () => {
    const { A, B } = await seeded();
    writeSetting(A, "sidebar-plus/groups.json", '{"groups":[]}\n');
    await A.cli.remove("better-paseo");
    const head = await remoteHead();
    const snapA = readFileSync(join(A.home, "plugin-sync", "last-synced.json"), "utf8");
    A.cli.calls = [];
    expect(await cycle(A, true)).toMatchObject({ status: "dry-run" });
    expect(await remoteHead()).toBe(head);
    expect(readFileSync(join(A.home, "plugin-sync", "last-synced.json"), "utf8")).toBe(snapA);
    expect(A.cli.mutations()).toEqual([]);
    expect(A.logs.some((l) => l.includes("sidebar-plus/groups.json"))).toBe(true);

    // B in dry-run would receive both changes once A publishes; before that, plain no-op.
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    const head2 = await remoteHead();
    const snapB = readFileSync(join(B.home, "plugin-sync", "last-synced.json"), "utf8");
    B.cli.calls = [];
    const r = await cycle(B, true);
    expect(r).toMatchObject({ status: "dry-run" });
    expect(r.actions).toBeGreaterThan(0);
    expect(await remoteHead()).toBe(head2);
    expect(B.cli.mutations()).toEqual([]);
    expect(B.cli.table["better-paseo"]).toBeDefined();
    expect(readSetting(B, "sidebar-plus/groups.json")).toBe(GROUPS);
    expect(readFileSync(join(B.home, "plugin-sync", "last-synced.json"), "utf8")).toBe(snapB);
    expect(B.logs.some((l) => l.includes("remove better-paseo"))).toBe(true);
  });

  it("skips settings files whose key is unsafe, with a warning", async () => {
    const A = host("a");
    A.cli.install("mermaid");
    writeSetting(A, "mermaid/ok.json", "{}");
    writeSetting(A, "mermaid/bad..json", "{}");
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    expect(await remoteFileExists("settings/mermaid/ok.json")).toBe(true);
    expect(await remoteFileExists("settings/mermaid/bad..json")).toBe(false);
    expect(JSON.parse(await remoteFile("settings-index.json"))["mermaid/bad..json"]).toBeUndefined();
    expect(A.logs.some((l) => l.startsWith("[paseo-sync]") && l.includes("mermaid/bad..json"))).toBe(true);
  });

  it("heartbeat is rewritten only when its content changes or after 24h", async () => {
    const A = host("a");
    A.cli.install("mermaid");
    let now = Date.parse("2026-11-01T00:00:00Z");
    const at = () => new Date(now);
    expect(await cycle(A, false, at)).toMatchObject({ status: "ok" });
    const hb1 = JSON.parse(await remoteFile("hosts/srv-a.json"));
    expect(hb1).toEqual({ unreproducible: {}, updatedAt: "2026-11-01T00:00:00.000Z" });
    const head1 = await remoteHead();

    now += 23 * 3600_000;
    expect(await cycle(A, false, at)).toMatchObject({ status: "ok" });
    expect(await remoteHead()).toBe(head1);

    // content change: an unreproducible plugin appears
    A.cli.table["local-thing"] = { identity: { kind: "local" }, revision: "", enabled: true };
    expect(await cycle(A, false, at)).toMatchObject({ status: "ok" });
    const hb2 = JSON.parse(await remoteFile("hosts/srv-a.json"));
    expect(hb2.unreproducible).toEqual({ "local-thing": "unsupported install kind: local" });
    const head2 = await remoteHead();
    expect(head2).not.toBe(head1);

    now += 24 * 3600_000;
    expect(await cycle(A, false, at)).toMatchObject({ status: "ok" });
    expect(await remoteHead()).not.toBe(head2);
    expect(JSON.parse(await remoteFile("hosts/srv-a.json")).updatedAt).toBe(new Date(now).toISOString());
  });

  it("failed apply: lastError in heartbeat, item retried next cycle", async () => {
    await seeded();
    const C = host("c");
    const realAdd = C.cli.add.bind(C.cli);
    let failMermaid = true;
    C.cli.add = async (source: string, ref?: string) => {
      if (failMermaid && source.includes("mermaid")) throw new Error("network down");
      return realAdd(source, ref);
    };
    expect(await cycle(C)).toMatchObject({ status: "ok" });
    expect(C.cli.table.mermaid).toBeUndefined();
    expect(JSON.parse(await remoteFile("hosts/srv-c.json")).lastError).toMatch(/mermaid/);
    // the failure didn't tombstone anything
    expect((await remotePlugins()).mermaid).toMatchObject({ updatedBy: "srv-a" });
    expect((await remotePlugins()).mermaid.removed).toBeUndefined();

    failMermaid = false;
    expect(await cycle(C)).toMatchObject({ status: "ok" });
    expect(C.cli.table.mermaid).toBeDefined();
    expect(JSON.parse(await remoteFile("hosts/srv-c.json")).lastError).toBeUndefined();
  });

  it("never throws: git failure is reported as error with [paseo-sync] log", async () => {
    const A = host("a", new GitRepo(exec, join(root, "a", "state"), join(root, "missing.git"), "main", "srv-a"));
    const r = await cycle(A);
    expect(r.status).toBe("error");
    expect(r.error).toBeTruthy();
    expect(A.logs.some((l) => l.startsWith("[paseo-sync]"))).toBe(true);
  });

  it("settings bytes round-trip verbatim (CRLF and LF) even with core.autocrlf=true", async () => {
    const cfg = join(root, "gitconfig-crlf");
    writeFileSync(cfg, "[core]\n\tautocrlf = true\n");
    const crlfExec: Exec = (cmd, args, opts = {}) =>
      exec(cmd, args, { ...opts, env: { ...opts.env, GIT_CONFIG_GLOBAL: cfg } });
    const repoFor = (name: string) =>
      new GitRepo(crlfExec, join(root, name, "plugin-sync", "state"), remote, "main", `srv-${name}`);
    const A = host("a", repoFor("a"));
    A.cli.install("mermaid");
    const CRLF = '{\r\n  "theme": "dark"\r\n}\r\n';
    const LF = '{\n  "theme": "light"\n}\n';
    writeSetting(A, "mermaid/crlf.json", CRLF);
    writeSetting(A, "mermaid/lf.json", LF);
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    expect(await remoteFile("settings/mermaid/crlf.json")).toBe(CRLF);
    expect(await remoteFile("settings/mermaid/lf.json")).toBe(LF);

    const B = host("b", repoFor("b"));
    expect(await cycle(B)).toMatchObject({ status: "ok" });
    expect(B.logs.filter((l) => /FAILED|mismatch/.test(l))).toEqual([]);
    expect(readSetting(B, "mermaid/crlf.json")).toBe(CRLF);
    expect(readSetting(B, "mermaid/lf.json")).toBe(LF);
    // converged: nothing left to retry on either host
    expect(await cycle(B)).toMatchObject({ status: "ok", actions: 0 });
    expect(await cycle(A)).toMatchObject({ status: "ok", actions: 0 });
  });

  it("identical failures don't rewrite the heartbeat: lastError is type + id + first line (<=200 chars)", async () => {
    await seeded();
    const C = host("c");
    const realAdd = C.cli.add.bind(C.cli);
    let n = 0;
    C.cli.add = async (source: string, ref?: string) => {
      if (source.includes("mermaid")) throw new Error(`  network down ${"x".repeat(300)}\nattempt ${++n} at ${Date.now()}\n`);
      return realAdd(source, ref);
    };
    expect(await cycle(C)).toMatchObject({ status: "ok" });
    const hb = JSON.parse(await remoteFile("hosts/srv-c.json"));
    expect(hb.lastError).toBe(`install mermaid: ${`network down ${"x".repeat(300)}`.slice(0, 200)}`);
    const head = await remoteHead();
    expect(await cycle(C)).toMatchObject({ status: "ok" });
    expect(n).toBe(2);
    expect(await remoteHead()).toBe(head);
  });

  it("install ok but disable fails: remote stays disabled and the next cycle retries only the disable", async () => {
    await seeded();
    const C = host("c");
    const realDisable = C.cli.disable.bind(C.cli);
    let failDisable = true;
    C.cli.disable = async (id: string) => {
      if (failDisable) {
        C.cli.calls.push(`disable ${id} (failed)`);
        throw new Error("daemon busy");
      }
      return realDisable(id);
    };
    expect(await cycle(C)).toMatchObject({ status: "ok" });
    expect(C.cli.table["better-paseo"]).toMatchObject({ enabled: true });
    expect((await remotePlugins())["better-paseo"]).toMatchObject({ enabled: false, updatedBy: "srv-a" });

    // cycle 2: still failing; must not publish the observed enabled state, must retry the disable
    C.cli.calls = [];
    expect(await cycle(C)).toMatchObject({ status: "ok", actions: 1 });
    expect(C.cli.mutations()).toEqual(["disable better-paseo (failed)"]);
    expect((await remotePlugins())["better-paseo"]).toMatchObject({ enabled: false, updatedBy: "srv-a" });

    // cycle 3: disable works
    failDisable = false;
    C.cli.calls = [];
    expect(await cycle(C)).toMatchObject({ status: "ok", actions: 1 });
    expect(C.cli.mutations()).toEqual(["disable better-paseo"]);
    expect(C.cli.table["better-paseo"].enabled).toBe(false);
    expect((await remotePlugins())["better-paseo"]).toMatchObject({ enabled: false, updatedBy: "srv-a" });
    expect(await cycle(C)).toMatchObject({ status: "ok", actions: 0 });
  });

  it("a settings file that isn't valid JSON (mid-write) is skipped: not published, not overwritten", async () => {
    const { A, B } = await seeded();
    const snapPath = join(A.home, "plugin-sync", "last-synced.json");
    const snapBefore = JSON.parse(readFileSync(snapPath, "utf8")).settings["sidebar-plus/groups.json"];
    writeSetting(A, "sidebar-plus/groups.json", '{"groups":[{"na');
    writeSetting(A, "mermaid/theme.json", "");
    expect(await cycle(A)).toMatchObject({ status: "ok", actions: 0 });
    expect(await remoteFile("settings/sidebar-plus/groups.json")).toBe(GROUPS);
    expect(await remoteFile("settings/mermaid/theme.json")).toBe('{"theme":"dark"}');
    const idx = JSON.parse(await remoteFile("settings-index.json"));
    expect(idx["mermaid/theme.json"].deleted).toBeUndefined();
    expect(A.logs.some((l) => l.startsWith("[paseo-sync] warning") && l.includes("sidebar-plus/groups.json"))).toBe(true);
    expect(JSON.parse(readFileSync(snapPath, "utf8")).settings["sidebar-plus/groups.json"]).toBe(snapBefore);

    // B publishes a new version: A doesn't write over its half-written file
    const fromB = '{"groups":[{"name":"b"}]}\n';
    writeSetting(B, "sidebar-plus/groups.json", fromB);
    expect(await cycle(B)).toMatchObject({ status: "ok" });
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    expect(readSetting(A, "sidebar-plus/groups.json")).toBe('{"groups":[{"na');

    // A's write completes: now it syncs normally (receives B's theme back, publishes its groups)
    await new Promise((r) => setTimeout(r, 20));
    const done = '{"groups":[{"name":"a"}]}\n';
    writeSetting(A, "sidebar-plus/groups.json", done);
    writeSetting(A, "mermaid/theme.json", '{"theme":"dark"}');
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    expect(await remoteFile("settings/sidebar-plus/groups.json")).toBe(done);
  });

  it("refuses the cycle when `paseo plugin ls` doesn't list paseo-sync itself", async () => {
    const { A } = await seeded();
    const snapPath = join(A.home, "plugin-sync", "last-synced.json");
    const snap = readFileSync(snapPath, "utf8");
    const head = await remoteHead();
    for (const bogus of [[], [{ id: "mermaid" }], [{ name: SELF_ID }]]) {
      A.cli.calls = [];
      A.cli.ls = async () => bogus;
      const r = await cycle(A);
      expect(r).toMatchObject({ status: "error", error: expect.stringMatching(/paseo-sync/) });
      expect(A.cli.mutations()).toEqual([]);
      expect(await remoteHead()).toBe(head);
      expect(readFileSync(snapPath, "utf8")).toBe(snap);
    }
  });

  it("an empty settings scan while the snapshot has settings publishes no settings deletions", async () => {
    const A = host("a");
    A.cli.install("mermaid");
    writeSetting(A, "mermaid/theme.json", '{"theme":"dark"}');
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    rmSync(join(A.home, "plugin-settings"), { recursive: true, force: true });
    expect(await cycle(A)).toMatchObject({ status: "ok" });
    const idx = JSON.parse(await remoteFile("settings-index.json"));
    expect(idx["mermaid/theme.json"].deleted).toBeUndefined();
    expect(await remoteFile("settings/mermaid/theme.json")).toBe('{"theme":"dark"}');
    const snap = JSON.parse(readFileSync(join(A.home, "plugin-sync", "last-synced.json"), "utf8"));
    expect(snap.settings["mermaid/theme.json"]).toBeDefined();
  });

  it("mass deletion is blocked until confirmed; remote-originated deletions are not blocked", async () => {
    const { A, B } = await seeded();
    const snapPath = join(A.home, "plugin-sync", "last-synced.json");
    const snap = readFileSync(snapPath, "utf8");
    const head = await remoteHead();
    for (const id of ["sidebar-plus", "mermaid", "better-paseo"]) await A.cli.remove(id);

    const r = await cycle(A);
    expect(r).toMatchObject({ status: "ok" });
    expect(r.pendingDeletions).toEqual({
      plugins: ["better-paseo", "mermaid", "sidebar-plus"],
      settings: ["mermaid/theme.json", "sidebar-plus/groups.json"],
    });
    expect(A.logs).toContain("[paseo-sync] mass deletion blocked: 3 plugins, 2 settings — confirm in the status screen");
    expect(await remoteHead()).toBe(head);
    expect(readFileSync(snapPath, "utf8")).toBe(snap);

    // a confirmation that doesn't cover the current absences doesn't unblock them
    const partial = await cycle(A, false, clock, { plugins: ["mermaid"], settings: [] });
    expect(partial.pendingDeletions?.plugins).toHaveLength(3);
    expect(await remoteHead()).toBe(head);

    const ok = await cycle(A, false, clock, r.pendingDeletions);
    expect(ok).toMatchObject({ status: "ok" });
    expect(ok.pendingDeletions).toBeUndefined();
    const plugins = await remotePlugins();
    for (const id of ["sidebar-plus", "mermaid", "better-paseo"]) expect(plugins[id]).toMatchObject({ removed: true });

    B.cli.calls = [];
    const rb = await cycle(B);
    expect(rb).toMatchObject({ status: "ok" });
    expect(rb.pendingDeletions).toBeUndefined();
    expect(Object.keys(B.cli.table)).toEqual([SELF_ID]);
    expect(existsSync(settingsPath(B, "sidebar-plus/groups.json"))).toBe(false);
  });
});
