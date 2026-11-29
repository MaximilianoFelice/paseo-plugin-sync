import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Snapshot } from "./reconcile";

const snapshotPath = (home: string) => join(home, "plugin-sync", "last-synced.json");

export async function readSnapshot(home: string): Promise<Snapshot | null> {
  let text: string;
  try {
    text = await readFile(snapshotPath(home), "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (err: any) {
    throw new Error(`Invalid JSON in last-synced.json: ${err?.message ?? err}`);
  }
  if (!parsed || typeof parsed.plugins !== "object" || typeof parsed.settings !== "object") {
    throw new Error("Invalid last-synced.json: expected { plugins, settings }");
  }
  return { plugins: parsed.plugins ?? {}, settings: parsed.settings ?? {} };
}

export async function writeSnapshot(home: string, s: Snapshot): Promise<void> {
  await mkdir(join(home, "plugin-sync"), { recursive: true });
  await writeFile(snapshotPath(home), JSON.stringify(s, null, 2) + "\n");
}
