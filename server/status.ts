import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CycleResult, PendingDeletions } from "./cycle";

export type StatusView = {
  running: boolean;
  lastRun?: {
    startedAt: string;
    finishedAt: string;
    status: "ok" | "dry-run" | "error";
    actions: number;
    error?: string;
  };
  nextRunAt?: string;
  lastLog: string[];
  config: {
    repo: string;
    branch: string;
    intervalMinutes: number;
    dryRun: boolean;
    paused: boolean;
    active: boolean;
    inactiveReason?: string;
  };
  serverId: string;
  hosts: { serverId: string; updatedAt?: string; lastError?: string; unreproducible: Record<string, string> }[];
  /** Local deletions held back by the mass-deletion breaker, awaiting confirmation. */
  pendingDeletions?: PendingDeletions;
};

/** What `snapshot` needs besides the store's own state. */
export type StatusConfig = { config: StatusView["config"]; serverId: string };

export const MAX_LOG_LINES = 200;

/** Hides credentials embedded in a repo URL (https://user:token@host/...). */
export function redact(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i, "$1***@");
}

/** `scheme://userinfo@` anywhere in text (userinfo: no whitespace, slash, @ or quotes). */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^@/\s'"`<>]+@/gi;

/**
 * Makes text safe to show in the client: each non-empty `secrets` literal (e.g. the configured
 * repo URL) becomes its redacted form, then any URL userinfo left in the text is masked.
 */
export function sanitize(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.trim() !== "") out = out.split(secret).join(redact(secret));
  }
  return out.replace(URL_USERINFO, "$1***@");
}

/** Applies `sanitize` (with `repo` as the secret) to every free-text string of a StatusView. */
export function scrubView(v: StatusView, repo: string): StatusView {
  const s = (t: string) => sanitize(t, [repo, repo.trim()]);
  const { inactiveReason, ...config } = v.config;
  return {
    ...v,
    ...(v.lastRun
      ? { lastRun: { ...v.lastRun, ...(v.lastRun.error !== undefined ? { error: s(v.lastRun.error) } : {}) } }
      : {}),
    lastLog: v.lastLog.map(s),
    config: { ...config, repo: s(config.repo), ...(inactiveReason !== undefined ? { inactiveReason: s(inactiveReason) } : {}) },
    hosts: v.hosts.map((h) => ({
      ...h,
      ...(h.lastError !== undefined ? { lastError: s(h.lastError) } : {}),
      unreproducible: Object.fromEntries(Object.entries(h.unreproducible).map(([k, why]) => [k, s(why)])),
    })),
  };
}

/** In-memory status of this daemon's sync: last cycle result, its log, running flag, next run. */
export class StatusStore {
  private running = false;
  private startedAt: Date | null = null;
  private lastRun: StatusView["lastRun"];
  private nextRunAt: Date | null = null;
  private lines: string[] = [];
  private pending: PendingDeletions | undefined;
  private confirmed: PendingDeletions | undefined;

  begin(at: Date): void {
    this.running = true;
    this.startedAt = at;
    this.lines = [];
  }

  log(line: string): void {
    this.lines.push(line);
    if (this.lines.length > MAX_LOG_LINES) this.lines.splice(0, this.lines.length - MAX_LOG_LINES);
  }

  end(r: CycleResult, at: Date): void {
    this.running = false;
    this.lastRun = {
      startedAt: (this.startedAt ?? at).toISOString(),
      finishedAt: at.toISOString(),
      status: r.status,
      actions: r.actions,
      ...(r.error !== undefined ? { error: r.error } : {}),
    };
    this.startedAt = null;
    // An error cycle may not have got as far as the breaker: keep what we knew.
    if (r.pendingDeletions) this.pending = copyPending(r.pendingDeletions);
    else if (r.status !== "error") this.pending = undefined;
  }

  pendingDeletions(): PendingDeletions | undefined {
    return this.pending && copyPending(this.pending);
  }

  /** Arms a one-shot confirmation of the current pending deletions. False when there are none. */
  confirmDeletions(): boolean {
    if (!this.pending) return false;
    this.confirmed = copyPending(this.pending);
    return true;
  }

  /** Consumes the armed confirmation (for the next cycle), if any. */
  takeConfirmed(): PendingDeletions | undefined {
    const c = this.confirmed;
    this.confirmed = undefined;
    return c;
  }

  setNext(at: Date | null): void {
    this.nextRunAt = at;
  }

  snapshot(cfg: StatusConfig, hosts: StatusView["hosts"]): StatusView {
    return {
      running: this.running,
      ...(this.lastRun ? { lastRun: { ...this.lastRun } } : {}),
      ...(this.nextRunAt ? { nextRunAt: this.nextRunAt.toISOString() } : {}),
      lastLog: [...this.lines],
      config: { ...cfg.config },
      serverId: cfg.serverId,
      hosts,
      ...(this.pending ? { pendingDeletions: copyPending(this.pending) } : {}),
    };
  }
}

const copyPending = (p: PendingDeletions): PendingDeletions => ({ plugins: [...p.plugins], settings: [...p.settings] });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads `<repoDir>/hosts/*.json` heartbeats, sorted by server id. Missing or invalid files are skipped. Never throws. */
export async function readHosts(repoDir: string): Promise<StatusView["hosts"]> {
  const dir = join(repoDir, "hosts");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out: StatusView["hosts"] = [];
  for (const name of names) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(raw)) continue;
    const unreproducible: Record<string, string> = {};
    if (isRecord(raw.unreproducible)) {
      for (const [k, v] of Object.entries(raw.unreproducible)) if (typeof v === "string") unreproducible[k] = v;
    }
    out.push({
      serverId: name.slice(0, -".json".length),
      ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
      ...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
      unreproducible,
    });
  }
  return out;
}
