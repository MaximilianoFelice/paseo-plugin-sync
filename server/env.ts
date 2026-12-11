import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** PASEO_HOME, else the parent of "plugins" in moduleDir (posix or windows), else <homedir>/.paseo. */
export function resolvePaseoHome(env: NodeJS.ProcessEnv, moduleDir: string | undefined, homedir: string): string {
  if (env.PASEO_HOME) return env.PASEO_HOME;
  const m = moduleDir ? /^(.*)[\\/]plugins[\\/]/.exec(moduleDir) : null;
  if (m && m[1]) return m[1];
  const sep = homedir.includes("\\") && !homedir.includes("/") ? "\\" : "/";
  return homedir.replace(/[\\/]+$/, "") + sep + ".paseo";
}

export async function readServerId(home: string): Promise<string> {
  return (await readFile(join(home, "server-id"), "utf8")).trim();
}
