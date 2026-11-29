import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { applyActions } from "../server/apply";
import { PaseoCli } from "../server/cli";
import type { Exec } from "../server/exec";
import type { Action } from "../server/reconcile";
import { writeRepoDoc } from "../server/repo-files";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const exists = (p: string) => stat(p).then(() => true, () => false);

let home: string;
let repo: string;
let calls: string[][];
let lsOut: unknown[];
let failOn: string | undefined;
let cli: PaseoCli;
const logs: string[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "apply-home-"));
  repo = await mkdtemp(join(tmpdir(), "apply-repo-"));
  calls = [];
  lsOut = [];
  failOn = undefined;
  logs.length = 0;
  const exec: Exec = async (_c, args) => {
    const rest = args.slice(2); // drop --home X
    calls.push(rest);
    if (failOn && rest.join(" ").startsWith(failOn)) throw Object.assign(new Error("boom"), { stderr: "bad" });
    return { stdout: rest[1] === "ls" ? JSON.stringify(lsOut) : "", stderr: "" };
  };
  cli = new PaseoCli(exec, "paseo", home);
});

const run = (actions: Action[]) =>
  applyActions({ actions, cli, home, repoDir: repo, stamp: "S1", log: (m) => logs.push(m) });
const mut = () => calls.map((c) => c.slice(1).join(" ")).filter((c) => !c.startsWith("ls"));

describe("applyActions", () => {
  it("writeSettings backs up previous content and writes new bytes", async () => {
    const bytes = Buffer.from('{"new":1}');
    await writeRepoDoc(repo, "p/a.json", bytes);
    await mkdir(join(home, "plugin-settings/p"), { recursive: true });
    await writeFile(join(home, "plugin-settings/p/a.json"), "old");
    const r = await run([{ type: "writeSettings", key: "p/a.json", hash: sha(bytes) }]);
    expect(r.failed).toEqual([]);
    expect(await readFile(join(home, "plugin-settings/p/a.json"), "utf8")).toBe('{"new":1}');
    expect(await readFile(join(home, "plugin-sync/backups/S1/p/a.json"), "utf8")).toBe("old");
    expect(await readdir(join(home, "plugin-settings/p"))).toEqual(["a.json"]);
  });

  it("hash mismatch fails the action", async () => {
    await writeRepoDoc(repo, "p/a.json", Buffer.from("x"));
    const a: Action = { type: "writeSettings", key: "p/a.json", hash: "deadbeef" };
    const r = await run([a]);
    expect(r.failed).toEqual([a]);
  });

  it("refuses unsafe keys", async () => {
    const a: Action = { type: "writeSettings", key: "../x/a.json", hash: "h" };
    expect((await run([a])).failed).toEqual([a]);
  });

  it("deleteSettings backs up and deletes", async () => {
    await mkdir(join(home, "plugin-settings/p"), { recursive: true });
    await writeFile(join(home, "plugin-settings/p/a.json"), "old");
    const r = await run([{ type: "deleteSettings", key: "p/a.json" }]);
    expect(r.failed).toEqual([]);
    expect(await exists(join(home, "plugin-settings/p/a.json"))).toBe(false);
    expect(await readFile(join(home, "plugin-sync/backups/S1/p/a.json"), "utf8")).toBe("old");
  });

  it("remove backs up the settings folder before calling the CLI", async () => {
    await mkdir(join(home, "plugin-settings/p"), { recursive: true });
    await writeFile(join(home, "plugin-settings/p/a.json"), "old");
    const origRemove = cli.remove.bind(cli);
    let backedUpAtCall = false;
    cli.remove = async (id) => {
      backedUpAtCall = await exists(join(home, "plugin-sync/backups/S1/p/a.json"));
      return origRemove(id);
    };
    const r = await run([{ type: "remove", id: "p" }]);
    expect(r.failed).toEqual([]);
    expect(backedUpAtCall).toBe(true);
    expect(mut()).toEqual(["remove p"]);
  });

  it("failed install does not stop the next writeSettings", async () => {
    const bytes = Buffer.from("{}");
    await writeRepoDoc(repo, "q/a.json", bytes);
    failOn = "plugin add";
    const inst: Action = {
      type: "install",
      id: "p",
      plugin: { source: { kind: "git", remote: "https://x/y", pluginPath: "." }, revision: "r", enabled: true },
    };
    const w: Action = { type: "writeSettings", key: "q/a.json", hash: sha(bytes) };
    const r = await run([inst, w]);
    expect(r.failed).toEqual([inst]);
    expect(await readFile(join(home, "plugin-settings/q/a.json"), "utf8")).toBe("{}");
  });

  it("registry install: only add <id> when revision matches", async () => {
    lsOut = [
      { id: "sb", enabled: true, installation: { identity: { kind: "git", remote: "r", registry: { url: "u", id: "o/sb" } }, currentRevision: "rev1" } },
    ];
    const r = await run([
      { type: "install", id: "sb", plugin: { source: { kind: "git", remote: "r", pluginPath: ".", registry: { url: "u", id: "o/sb" } }, revision: "rev1", enabled: true } },
    ]);
    expect(r.failed).toEqual([]);
    expect(mut()).toEqual(["add o/sb"]);
  });

  it("registry install: updates to latest when revision differs, tolerates still-different", async () => {
    lsOut = [
      { id: "sb", enabled: true, installation: { identity: { kind: "git", remote: "r", registry: { url: "u", id: "o/sb" } }, currentRevision: "old" } },
    ];
    const r = await run([
      { type: "install", id: "sb", plugin: { source: { kind: "git", remote: "r", pluginPath: ".", registry: { url: "u", id: "o/sb" } }, revision: "rev1", enabled: true } },
    ]);
    expect(r.failed).toEqual([]);
    expect(mut()).toEqual(["add o/sb", "update sb --yes"]);
  });

  it("npm install without registry, disabled: add pkg@ver then disable", async () => {
    const r = await run([
      { type: "install", id: "m", plugin: { source: { kind: "npm", packageName: "pkg", pluginPath: "." }, revision: "1.2.3", enabled: false } },
    ]);
    expect(r.failed).toEqual([]);
    expect(mut()).toEqual(["add npm:pkg@1.2.3", "disable m"]);
  });

  it("git install/update use revision as ref", async () => {
    const src = { kind: "git" as const, remote: "https://x/y", pluginPath: "." };
    await run([
      { type: "install", id: "g", plugin: { source: src, revision: "abc", enabled: true } },
      { type: "update", id: "g", plugin: { source: src, revision: "def", enabled: true } },
    ]);
    expect(mut()).toEqual(["add git:https://x/y --ref abc", "update g --ref def"]);
  });

  it("registry update: update <id> --yes", async () => {
    await run([
      { type: "update", id: "sb", plugin: { source: { kind: "git", remote: "r", pluginPath: ".", registry: { url: "u", id: "o/sb" } }, revision: "x", enabled: true } },
    ]);
    expect(mut()).toEqual(["update sb --yes"]);
  });

  it("setEnabled enables/disables", async () => {
    await run([
      { type: "setEnabled", id: "a", enabled: true },
      { type: "setEnabled", id: "b", enabled: false },
    ]);
    expect(mut()).toEqual(["enable a", "disable b"]);
  });

  it("reloads once per plugin for two docs; not for removed plugins", async () => {
    const b = Buffer.from("{}");
    await writeRepoDoc(repo, "p/a.json", b);
    await writeRepoDoc(repo, "p/b.json", b);
    await writeRepoDoc(repo, "z/a.json", b);
    const r = await run([
      { type: "writeSettings", key: "p/a.json", hash: sha(b) },
      { type: "writeSettings", key: "p/b.json", hash: sha(b) },
      { type: "writeSettings", key: "z/a.json", hash: sha(b) },
      { type: "remove", id: "z" },
    ]);
    expect(r.failed).toEqual([]);
    expect(mut().filter((c) => c.startsWith("reload"))).toEqual(["reload p"]);
  });

  it("reload failure does not fail settings actions", async () => {
    const b = Buffer.from("{}");
    await writeRepoDoc(repo, "p/a.json", b);
    failOn = "plugin reload";
    const r = await run([{ type: "writeSettings", key: "p/a.json", hash: sha(b) }]);
    expect(r.failed).toEqual([]);
    expect(logs.some((l) => /reload/.test(l))).toBe(true);
  });

  it("remove backup never overwrites an earlier backup from the same batch", async () => {
    const bytes = Buffer.from('{"new":1}');
    await writeRepoDoc(repo, "p/a.json", bytes);
    await mkdir(join(home, "plugin-settings/p"), { recursive: true });
    await writeFile(join(home, "plugin-settings/p/a.json"), "old");
    await writeFile(join(home, "plugin-settings/p/b.json"), "b");
    const r = await run([
      { type: "writeSettings", key: "p/a.json", hash: sha(bytes) },
      { type: "remove", id: "p" },
    ]);
    expect(r.failed).toEqual([]);
    expect(await readFile(join(home, "plugin-sync/backups/S1/p/a.json"), "utf8")).toBe("old");
    expect(await readFile(join(home, "plugin-sync/backups/S1/p/b.json"), "utf8")).toBe("b");
  });

  it("failed install whose plugin is present afterwards reports its observed state", async () => {
    lsOut = [{ id: "m", enabled: true, installation: { identity: { kind: "npm", packageName: "pkg" }, currentRevision: "1.2.3" } }];
    failOn = "plugin disable";
    const inst: Action = {
      type: "install",
      id: "m",
      plugin: { source: { kind: "npm", packageName: "pkg", pluginPath: "." }, revision: "1.2.3", enabled: false },
    };
    const r = await run([inst]);
    expect(r.failed).toEqual([inst]);
    expect(r.observed).toEqual({ m: { source: { kind: "npm", packageName: "pkg", pluginPath: "." }, revision: "1.2.3", enabled: true } });

    lsOut = [];
    failOn = "plugin add";
    expect((await run([inst])).observed).toEqual({});
  });
});
