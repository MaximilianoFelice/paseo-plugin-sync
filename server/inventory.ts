import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { SELF_ID, type LocalDoc, type LocalInventory, type PluginSource, type SettingsKey } from "./model";

type Obj = Record<string, any>;

export function parsePluginList(json: unknown[]): Pick<LocalInventory, "plugins" | "unreproducible"> {
  const plugins: LocalInventory["plugins"] = {};
  const unreproducible: LocalInventory["unreproducible"] = {};
  for (const raw of json) {
    const e = (raw ?? {}) as Obj;
    const id = e.id;
    if (typeof id !== "string" || id === SELF_ID) continue;
    const identity = (e.installation?.identity ?? {}) as Obj;
    const kind = identity.kind;
    if (kind !== "git" && kind !== "npm") {
      unreproducible[id] = `unsupported install kind: ${String(kind)}`;
      continue;
    }
    if (kind === "git" && !identity.remote) {
      unreproducible[id] = "git plugin without remote";
      continue;
    }
    if (kind === "npm" && !identity.packageName) {
      unreproducible[id] = "npm plugin without packageName";
      continue;
    }
    const source: PluginSource = {
      kind,
      pluginPath: typeof identity.pluginPath === "string" ? identity.pluginPath : ".",
    };
    if (identity.registry?.url && identity.registry?.id) {
      source.registry = { url: identity.registry.url, id: identity.registry.id };
    }
    if (kind === "git") source.remote = identity.remote;
    else source.packageName = identity.packageName;
    plugins[id] = {
      source,
      revision: String(e.installation?.currentRevision ?? ""),
      enabled: e.enabled !== false,
    };
  }
  return { plugins, unreproducible };
}

async function dirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (err: any) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    throw err;
  }
}

export async function scanSettings(home: string): Promise<Record<SettingsKey, LocalDoc>> {
  const root = join(home, "plugin-settings");
  const out: Record<SettingsKey, LocalDoc> = {};
  for (const plugin of await dirs(root)) {
    if (plugin === SELF_ID) continue;
    const entries = await readdir(join(root, plugin), { withFileTypes: true });
    for (const f of entries) {
      if (!f.isFile() || !f.name.endsWith(".json")) continue;
      const p = join(root, plugin, f.name);
      const [bytes, st] = await Promise.all([readFile(p), stat(p)]);
      out[`${plugin}/${f.name}`] = {
        hash: createHash("sha256").update(bytes).digest("hex"),
        mtimeMs: st.mtimeMs,
        bytes,
      };
    }
  }
  return out;
}
