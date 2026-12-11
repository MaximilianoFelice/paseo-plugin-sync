import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginsDir = join(root, "node_modules/@getpaseo/server/dist/server/server/plugins");
const load = (f: string) => import(/* @vite-ignore */ pathToFileURL(join(pluginsDir, f)).href);

describe("loads like Paseo (esbuild bundle + globalThis.eval)", () => {
  it("compiles, evaluates and sets up without throwing", async () => {
    const { compileDirectoryPlugin } = await load("compiler-build.js");
    const { evaluateBundle } = await load("bundle-evaluator.js");
    const { clientBundle, serverBundle } = await compileDirectoryPlugin(root, "0.18.1");
    expect(clientBundle.length).toBeGreaterThan(0);
    expect(serverBundle.length).toBeGreaterThan(0);

    const setup = evaluateBundle(serverBundle);
    const handlers: unknown[] = [];
    const fake = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          revision: "r0",
          values: { repo: "", branch: "main", intervalMinutes: 5, dryRun: true, paused: false, paseoBin: "paseo" },
        }),
        subscribe: () => () => {},
      }),
      handle: (c: unknown) => handlers.push(c),
      notifications: { send: async () => ({}) },
      addHook: () => () => {},
    };
    const cleanup = setup(fake);
    await new Promise((r) => setTimeout(r, 200));
    expect(handlers.length).toBeGreaterThanOrEqual(3);
    if (typeof cleanup === "function") await cleanup();
  }, 60_000);
});
