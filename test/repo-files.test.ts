import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { deleteRepoDoc, readRepoDoc, readRepoState, writeRepoDoc, writeRepoState } from "../server/repo-files";
import type { PluginsFile, SettingsIndex } from "../server/model";

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "repo-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("repo-files", () => {
  it("returns empty state when files are absent", async () => {
    expect(await readRepoState(await tmp())).toEqual({ plugins: { plugins: {} }, index: {} });
  });
  it("round-trips state", async () => {
    const d = await tmp();
    const plugins: PluginsFile = {
      plugins: {
        a: { source: { kind: "npm", packageName: "p", pluginPath: "." }, revision: "1", enabled: true, updatedAt: "t", updatedBy: "s" },
        b: { removed: true, updatedAt: "t", updatedBy: "s" },
      },
    };
    const index: SettingsIndex = { "a/x.json": { hash: "h", updatedAt: "t", updatedBy: "s" } };
    await writeRepoState(d, plugins, index);
    expect(await readRepoState(d)).toEqual({ plugins, index });
  });
  it("names the file on invalid JSON", async () => {
    const d = await tmp();
    await writeFile(join(d, "settings-index.json"), "{nope");
    await expect(readRepoState(d)).rejects.toThrow(/settings-index\.json/);
  });
  it("writes, reads and deletes docs idempotently", async () => {
    const d = await tmp();
    await writeRepoDoc(d, "a/x.json", Buffer.from("{}"));
    expect((await readRepoDoc(d, "a/x.json")).toString()).toBe("{}");
    await deleteRepoDoc(d, "a/x.json");
    await deleteRepoDoc(d, "a/x.json");
    await expect(readRepoDoc(d, "a/x.json")).rejects.toThrow();
  });
  it("rejects unsafe keys", async () => {
    const d = await tmp();
    await expect(writeRepoDoc(d, "../x/y.json", Buffer.from("x"))).rejects.toThrow();
    await expect(readRepoDoc(d, "a/b/c.json")).rejects.toThrow(/Unsafe/);
    await expect(deleteRepoDoc(d, "/a/b.json")).rejects.toThrow();
  });
});
