export type PluginSource = {
  kind: "git" | "npm";
  registry?: { url: string; id: string };
  remote?: string;
  packageName?: string;
  pluginPath: string;
};
export type LivePlugin = { source: PluginSource; revision: string; enabled: boolean };
export type PluginEntry = ((LivePlugin & { removed?: false }) | { removed: true }) & {
  updatedAt: string;
  updatedBy: string;
};
export type PluginsFile = { plugins: Record<string, PluginEntry> };
/** "<plugin>/<doc>.json", always with "/" */
export type SettingsKey = string;
export type LocalDoc = { hash: string; mtimeMs: number; bytes: Buffer };
export type SettingsIndexEntry = ({ hash: string; deleted?: false } | { deleted: true }) & {
  updatedAt: string;
  updatedBy: string;
};
export type SettingsIndex = Record<SettingsKey, SettingsIndexEntry>;
export type LocalInventory = {
  plugins: Record<string, LivePlugin>;
  unreproducible: Record<string, string>;
  settings: Record<SettingsKey, LocalDoc>;
};
export const SELF_ID = "paseo-sync";

export function sourceSpec(s: PluginSource): string {
  if (s.registry) return s.registry.id;
  if (s.kind === "git") {
    return `git:${s.remote}` + (s.pluginPath !== "." ? `:${s.pluginPath}` : "");
  }
  return `npm:${s.packageName}`;
}

export function isSafeKey(key: string): boolean {
  if (typeof key !== "string") return false;
  const parts = key.split("/");
  if (parts.length !== 2) return false;
  const [dir, file] = parts;
  const ok = (s: string) => s.length > 0 && s !== "." && s !== ".." && !/[\\:\0]/.test(s) && !s.includes("..");
  return ok(dir) && ok(file) && file.endsWith(".json") && file.length > ".json".length;
}
