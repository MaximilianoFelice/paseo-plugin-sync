import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PaseoCli } from "./cli";
import { parsePluginList } from "./inventory";
import { isSafeKey, sourceSpec, type LivePlugin } from "./model";
import { keyPlugin, type Action } from "./reconcile";
import { readRepoDoc } from "./repo-files";

type Args = {
  actions: Action[];
  cli: PaseoCli;
  home: string;
  repoDir: string;
  stamp: string;
  log: (m: string) => void;
};

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

function describe(a: Action): string {
  switch (a.type) {
    case "writeSettings":
    case "deleteSettings":
      return `${a.type} ${a.key}`;
    default:
      return `${a.type} ${a.id}`;
  }
}

/**
 * `errors[i]` is the error message of `failed[i]`. `observed` holds, for failed installs whose
 * plugin is nevertheless present afterwards (e.g. `add` ok but `disable` failed, or `add` timed
 * out but completed), the state `paseo plugin ls` reports for it.
 */
export type ApplyResult = { failed: Action[]; errors: string[]; observed: Record<string, LivePlugin> };

export async function applyActions(a: Args): Promise<ApplyResult> {
  const { cli, home, repoDir, stamp, log } = a;
  const settingsRoot = join(home, "plugin-settings");
  const backupRoot = join(home, "plugin-sync", "backups", stamp);
  const failed: Action[] = [];
  const errors: string[] = [];
  const observed: Record<string, LivePlugin> = {};
  const settingsOk = new Set<string>();
  const removedOk = new Set<string>();

  const safePath = (key: string) => {
    if (!isSafeKey(key)) throw new Error(`unsafe settings key: ${key}`);
    return join(settingsRoot, ...key.split("/"));
  };

  const backupFile = async (key: string, path: string) => {
    if (!(await exists(path))) return;
    const dest = join(backupRoot, ...key.split("/"));
    await mkdir(dirname(dest), { recursive: true });
    await cp(path, dest);
  };

  const applyOne = async (act: Action) => {
    switch (act.type) {
      case "install": {
        const { source, revision, enabled } = act.plugin;
        if (source.registry) {
          await cli.add(source.registry.id);
          const live = parsePluginList(await cli.ls()).plugins[act.id];
          if (live && live.revision !== revision) {
            await cli.update(act.id, "latest");
            const after = parsePluginList(await cli.ls()).plugins[act.id];
            if (after && after.revision !== revision) {
              log(`install ${act.id}: registry pin is ${after.revision}, wanted ${revision}; next cycle will publish it`);
            }
          }
        } else if (source.kind === "git") {
          await cli.add(sourceSpec(source), revision);
        } else {
          await cli.add(`${sourceSpec(source)}@${revision}`);
        }
        if (!enabled) await cli.disable(act.id);
        break;
      }
      case "update": {
        const { source, revision } = act.plugin;
        if (source.registry) await cli.update(act.id, "latest");
        else if (source.kind === "git") await cli.update(act.id, { ref: revision });
        else await cli.update(act.id, { version: revision });
        break;
      }
      case "setEnabled":
        if (act.enabled) await cli.enable(act.id);
        else await cli.disable(act.id);
        break;
      case "writeSettings": {
        const path = safePath(act.key);
        const bytes = await readRepoDoc(repoDir, act.key);
        const got = createHash("sha256").update(bytes).digest("hex");
        if (got !== act.hash) throw new Error(`hash mismatch for ${act.key}: repo has ${got}, expected ${act.hash}`);
        await backupFile(act.key, path);
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
        try {
          await writeFile(tmp, bytes);
          await rename(tmp, path);
        } catch (e) {
          await rm(tmp, { force: true });
          throw e;
        }
        const written = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
        if (written !== act.hash) throw new Error(`hash mismatch after writing ${act.key}`);
        settingsOk.add(keyPlugin(act.key));
        break;
      }
      case "deleteSettings": {
        const path = safePath(act.key);
        await backupFile(act.key, path);
        await rm(path, { force: true });
        settingsOk.add(keyPlugin(act.key));
        break;
      }
      case "remove": {
        if (!isSafeKey(`${act.id}/x.json`)) throw new Error(`unsafe plugin id: ${act.id}`);
        const dir = join(settingsRoot, act.id);
        if (await exists(dir)) {
          const dest = join(backupRoot, act.id);
          await mkdir(dirname(dest), { recursive: true });
          // Never overwrite a backup an earlier action of this batch already took (its pre-batch copy).
          await cp(dir, dest, { recursive: true, force: false, errorOnExist: false });
        }
        await cli.remove(act.id);
        removedOk.add(act.id);
        break;
      }
    }
  };

  for (const act of a.actions) {
    try {
      await applyOne(act);
      log(`ok: ${describe(act)}`);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      failed.push(act);
      errors.push(msg);
      log(`FAILED: ${describe(act)}: ${msg}`);
      if (act.type === "install") {
        try {
          const live = parsePluginList(await cli.ls()).plugins[act.id];
          if (live) {
            observed[act.id] = live;
            log(`install ${act.id} partly done: installed @ ${live.revision} enabled=${live.enabled}; next cycle retries the rest`);
          }
        } catch (e2) {
          log(`cannot check ${act.id} after its failed install: ${(e2 as Error)?.message ?? e2}`);
        }
      }
    }
  }

  for (const id of settingsOk) {
    if (removedOk.has(id)) continue;
    try {
      await cli.reload(id);
      log(`ok: reload ${id}`);
    } catch (e) {
      log(`reload ${id} failed (settings kept): ${(e as Error)?.message ?? e}`);
    }
  }
  return { failed, errors, observed };
}
