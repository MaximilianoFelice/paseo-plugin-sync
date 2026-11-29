import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSafeKey, type PluginsFile, type SettingsIndex } from "./model";

async function readJson<T>(path: string, name: string, empty: T): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return empty;
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch (err: any) {
    throw new Error(`Invalid JSON in ${name}: ${err?.message ?? err}`);
  }
}

export async function readRepoState(dir: string): Promise<{ plugins: PluginsFile; index: SettingsIndex }> {
  const plugins = await readJson<PluginsFile>(join(dir, "plugins.json"), "plugins.json", { plugins: {} });
  const index = await readJson<SettingsIndex>(join(dir, "settings-index.json"), "settings-index.json", {});
  return { plugins, index };
}

export async function writeRepoState(dir: string, plugins: PluginsFile, index: SettingsIndex): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugins.json"), JSON.stringify(plugins, null, 2) + "\n");
  await writeFile(join(dir, "settings-index.json"), JSON.stringify(index, null, 2) + "\n");
}

function docPath(dir: string, key: string): string {
  if (!isSafeKey(key)) throw new Error(`Unsafe settings key: ${key}`);
  return join(dir, "settings", ...key.split("/"));
}

export async function readRepoDoc(dir: string, key: string): Promise<Buffer> {
  return readFile(docPath(dir, key));
}

export async function writeRepoDoc(dir: string, key: string, bytes: Buffer): Promise<void> {
  const p = docPath(dir, key);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, bytes);
}

export async function deleteRepoDoc(dir: string, key: string): Promise<void> {
  await rm(docPath(dir, key), { force: true });
}
