import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Snapshot } from "./reconcile";

const snapshotPath = (home: string) => join(home, "plugin-sync", "last-synced.json");

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export async function readSnapshot(home: string): Promise<Snapshot | null> {
  let text: string;
  try {
    text = await readFile(snapshotPath(home), "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: any) {
    throw new Error(`Invalid JSON in last-synced.json: ${err?.message ?? err}`);
  }
  // Anything but the expected shape is an error, never a first boot (which would re-seed blindly).
  if (!isObject(parsed) || !isObject(parsed.plugins) || !isObject(parsed.settings)) {
    throw new Error("Invalid last-synced.json: expected an object { plugins: {...}, settings: {...} }");
  }
  return { plugins: parsed.plugins as Snapshot["plugins"], settings: parsed.settings as Snapshot["settings"] };
}

/** Atomic: writes a temp file next to the snapshot and renames it over, so a crash never leaves partial JSON. */
export async function writeSnapshot(home: string, s: Snapshot): Promise<void> {
  await mkdir(join(home, "plugin-sync"), { recursive: true });
  const path = snapshotPath(home);
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, JSON.stringify(s, null, 2) + "\n");
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
