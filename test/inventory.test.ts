import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/ls-windows.json";
import { parsePluginList, scanSettings } from "../server/inventory";
import { isSafeKey, sourceSpec } from "../server/model";

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "inv-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("parsePluginList", () => {
  const list = fixture as unknown[];
  it("parses the fixture", () => {
    const r = parsePluginList(list);
    expect(Object.keys(r.plugins)).toHaveLength(6);
    expect(r.plugins["sidebar-plus"].revision).toBe("5c95921928eb4e3e7a01f23114a7fa3281bdcba6");
    expect(r.plugins.mermaid.source.kind).toBe("npm");
    expect(r.plugins.mermaid.source.packageName).toBe("paseo-plugin-mermaid");
    expect(r.unreproducible).toEqual({});
  });
  it("flags unknown kinds and incomplete identities as unreproducible", () => {
    const mk = (id: string, identity: object) => ({ id, enabled: true, installation: { identity, currentRevision: "x" } });
    const r = parsePluginList([
      mk("dir", { kind: "directory", pluginPath: "." }),
      mk("g", { kind: "git", pluginPath: "." }),
      mk("n", { kind: "npm", pluginPath: "." }),
      { id: "weird" },
    ]);
    expect(Object.keys(r.plugins)).toEqual([]);
    expect(Object.keys(r.unreproducible).sort()).toEqual(["dir", "g", "n", "weird"]);
    expect(r.unreproducible.dir).toMatch(/directory/);
  });
  it("omits paseo-sync", () => {
    const self = { id: "paseo-sync", enabled: true, installation: { identity: { kind: "npm", packageName: "p", pluginPath: "." }, currentRevision: "1" } };
    const r = parsePluginList([...list, self]);
    expect(r.plugins["paseo-sync"]).toBeUndefined();
    expect(r.unreproducible["paseo-sync"]).toBeUndefined();
  });
});

describe("scanSettings", () => {
  it("scans plugin-settings and skips paseo-sync", async () => {
    const home = await tmp();
    await mkdir(join(home, "plugin-settings", "sidebar-plus"), { recursive: true });
    await mkdir(join(home, "plugin-settings", "paseo-sync"), { recursive: true });
    await writeFile(join(home, "plugin-settings", "sidebar-plus", "groups.json"), '{"a":1}');
    await writeFile(join(home, "plugin-settings", "sidebar-plus", "note.txt"), "x");
    await writeFile(join(home, "plugin-settings", "paseo-sync", "config.json"), "{}");
    const r = await scanSettings(home);
    expect(Object.keys(r)).toEqual(["sidebar-plus/groups.json"]);
    const d = r["sidebar-plus/groups.json"];
    expect(d.hash).toBe(createHash("sha256").update('{"a":1}').digest("hex"));
    expect(d.bytes.toString()).toBe('{"a":1}');
    expect(d.mtimeMs).toBeGreaterThan(0);
  });
  it("returns {} when dir is missing", async () => {
    expect(await scanSettings(await tmp())).toEqual({});
  });
  it("normalizes windows separators", async () => {
    const home = await tmp();
    await mkdir(join(home, "plugin-settings", "p"), { recursive: true });
    await writeFile(join(home, "plugin-settings", "p", "a.json"), "{}");
    for (const k of Object.keys(await scanSettings(home))) expect(k).not.toContain("\\");
  });
});

describe("sourceSpec", () => {
  it("formats specs", () => {
    expect(sourceSpec({ kind: "git", registry: { url: "u", id: "o/n" }, remote: "r", pluginPath: "." })).toBe("o/n");
    expect(sourceSpec({ kind: "git", remote: "https://x/y.git", pluginPath: "." })).toBe("git:https://x/y.git");
    expect(sourceSpec({ kind: "git", remote: "https://x/y.git", pluginPath: "sub" })).toBe("git:https://x/y.git:sub");
    expect(sourceSpec({ kind: "npm", packageName: "pkg", pluginPath: "." })).toBe("npm:pkg");
  });
});

describe("isSafeKey", () => {
  it("accepts and rejects", () => {
    expect(isSafeKey("sidebar-plus/groups.json")).toBe(true);
    for (const k of ["../x/y.json", "a/b/c.json", "/a/b.json", "a\\b.json", "a/..json", "a/b.txt", "a/.json", "", "a"]) {
      expect(isSafeKey(k), k).toBe(false);
    }
  });
});
