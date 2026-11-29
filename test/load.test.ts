import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("server-side entry modules load", () => {
  let home: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "paseo-sync-load-"));
    prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("shared/rpc defines valid RPC contracts", async () => {
    const rpc = await import("../shared/rpc");
    expect(rpc.statusRpc.name).toBe("sync.status");
    expect(rpc.runNowRpc.name).toBe("sync.run-now");
  });

  it("shared/settings loads", async () => {
    const m = await import("../shared/settings");
    expect(m.syncSettings.id).toBe("config");
  });

  for (const mod of ["status", "scheduler", "cycle", "cli", "env", "exec", "git", "apply", "inventory", "model", "reconcile", "repo-files", "snapshot"]) {
    it(`server/${mod} loads`, async () => {
      await expect(import(`../server/${mod}.ts`)).resolves.toBeTruthy();
    });
  }

  it("index.server loads and registers both RPC handlers", async () => {
    const { default: contribute } = await import("../index.server");
    const rpc = await import("../shared/rpc");
    const handled: string[] = [];
    const server = {
      registerSettings: () => ({ read: () => new Promise(() => {}), subscribe: () => () => {} }),
      handle: (c: { name: string }) => { handled.push(c.name); },
    };
    const cleanup = contribute(server as any);
    expect(handled.sort()).toEqual([rpc.runNowRpc.name, rpc.statusRpc.name].sort());
    await cleanup();
  });
});
