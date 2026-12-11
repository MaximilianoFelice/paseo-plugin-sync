import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readServerId, resolvePaseoHome } from "../server/env";

describe("resolvePaseoHome", () => {
  it("prefers PASEO_HOME", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "/x" }, "/h/.paseo/plugins/a/b", "/h")).toBe("/x");
  });
  it("derives from posix module dir", () => {
    expect(resolvePaseoHome({}, "/h/.paseo/plugins/paseo-sync/abc/checkout/server", "/h")).toBe("/h/.paseo");
  });
  it("derives from windows module dir", () => {
    expect(resolvePaseoHome({}, "C:\\Users\\m\\.paseo\\plugins\\paseo-sync\\x\\checkout", "C:\\Users\\m")).toBe(
      "C:\\Users\\m\\.paseo",
    );
  });
  it("falls back to homedir/.paseo", () => {
    expect(resolvePaseoHome({}, "/src/repo/server", "/h")).toBe("/h/.paseo");
  });
  it("tolerates a missing moduleDir", () => {
    expect(resolvePaseoHome({}, undefined, "/h")).toBe("/h/.paseo");
    expect(resolvePaseoHome({ PASEO_HOME: "/x" }, undefined, "/h")).toBe("/x");
  });
});

describe("readServerId", () => {
  it("reads and trims", async () => {
    const d = await mkdtemp(join(tmpdir(), "env-"));
    try {
      await writeFile(join(d, "server-id"), "srv_abc\n");
      expect(await readServerId(d)).toBe("srv_abc");
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });
});
