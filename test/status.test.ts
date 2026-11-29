import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHosts, sanitize, scrubView, StatusStore, type StatusConfig } from "../server/status";

const cfg: StatusConfig = {
  serverId: "srv-a",
  config: { repo: "git@x:me/r.git", branch: "main", intervalMinutes: 5, dryRun: true, paused: false, active: true },
};

describe("StatusStore", () => {
  it("starts idle with no last run", () => {
    const v = new StatusStore().snapshot(cfg, []);
    expect(v.running).toBe(false);
    expect(v.lastRun).toBeUndefined();
    expect(v.nextRunAt).toBeUndefined();
    expect(v.lastLog).toEqual([]);
    expect(v.serverId).toBe("srv-a");
    expect(v.config).toEqual(cfg.config);
    expect(v.hosts).toEqual([]);
  });

  it("begin marks running; end records the last run with its times", () => {
    const s = new StatusStore();
    s.begin(new Date("2026-11-29T10:00:00.000Z"));
    expect(s.snapshot(cfg, []).running).toBe(true);
    s.end({ status: "error", actions: 2, error: "boom" }, new Date("2026-11-29T10:00:05.000Z"));
    const v = s.snapshot(cfg, []);
    expect(v.running).toBe(false);
    expect(v.lastRun).toEqual({
      startedAt: "2026-11-29T10:00:00.000Z",
      finishedAt: "2026-11-29T10:00:05.000Z",
      status: "error",
      actions: 2,
      error: "boom",
    });
  });

  it("omits error from lastRun when there is none", () => {
    const s = new StatusStore();
    s.begin(new Date(0));
    s.end({ status: "ok", actions: 0 }, new Date(1));
    expect(s.snapshot(cfg, []).lastRun).not.toHaveProperty("error");
  });

  it("keeps at most 200 log lines (the latest) and resets them on each begin", () => {
    const s = new StatusStore();
    s.begin(new Date(0));
    for (let i = 0; i < 250; i++) s.log(`line ${i}`);
    const log = s.snapshot(cfg, []).lastLog;
    expect(log).toHaveLength(200);
    expect(log[0]).toBe("line 50");
    expect(log[199]).toBe("line 249");
    s.end({ status: "ok", actions: 0 }, new Date(1));
    expect(s.snapshot(cfg, []).lastLog).toHaveLength(200);
    s.begin(new Date(2));
    expect(s.snapshot(cfg, []).lastLog).toEqual([]);
  });

  it("keeps pendingDeletions from the last cycle; an error cycle without them keeps the previous ones", () => {
    const s = new StatusStore();
    const pending = { plugins: ["a", "b"], settings: ["a/x.json"] };
    s.end({ status: "ok", actions: 0, pendingDeletions: pending }, new Date(1));
    expect(s.snapshot(cfg, []).pendingDeletions).toEqual(pending);
    expect(s.pendingDeletions()).toEqual(pending);
    s.end({ status: "error", actions: 0, error: "x" }, new Date(2));
    expect(s.snapshot(cfg, []).pendingDeletions).toEqual(pending);
    s.end({ status: "ok", actions: 0 }, new Date(3));
    expect(s.snapshot(cfg, []).pendingDeletions).toBeUndefined();
    expect(s.pendingDeletions()).toBeUndefined();
  });

  it("confirmDeletions arms a one-shot copy of the pending deletions; nothing to arm without them", () => {
    const s = new StatusStore();
    expect(s.confirmDeletions()).toBe(false);
    expect(s.takeConfirmed()).toBeUndefined();
    const pending = { plugins: ["a"], settings: [] };
    s.end({ status: "ok", actions: 0, pendingDeletions: pending }, new Date(1));
    expect(s.confirmDeletions()).toBe(true);
    pending.plugins.push("mutated-later");
    expect(s.takeConfirmed()).toEqual({ plugins: ["a"], settings: [] });
    expect(s.takeConfirmed()).toBeUndefined();
  });

  it("setNext sets and clears nextRunAt", () => {
    const s = new StatusStore();
    s.setNext(new Date("2026-11-29T10:05:00.000Z"));
    expect(s.snapshot(cfg, []).nextRunAt).toBe("2026-11-29T10:05:00.000Z");
    s.setNext(null);
    expect(s.snapshot(cfg, []).nextRunAt).toBeUndefined();
  });

  it("snapshot is a copy: later logs don't mutate it", () => {
    const s = new StatusStore();
    s.begin(new Date(0));
    s.log("a");
    const v = s.snapshot(cfg, []);
    s.log("b");
    expect(v.lastLog).toEqual(["a"]);
  });
});

describe("readHosts", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "paseo-sync-status-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("reads valid heartbeats and skips corrupt ones", async () => {
    mkdirSync(join(dir, "hosts"));
    writeFileSync(join(dir, "hosts", "a.json"), JSON.stringify({
      unreproducible: { "p1": "local path" }, updatedAt: "2026-11-29T10:00:00.000Z",
    }));
    writeFileSync(join(dir, "hosts", "b.json"), JSON.stringify({
      unreproducible: {}, lastError: "push rejected", updatedAt: "2026-11-29T09:00:00.000Z",
    }));
    writeFileSync(join(dir, "hosts", "c.json"), "{not json");
    writeFileSync(join(dir, "hosts", "notes.txt"), "ignored");
    const hosts = await readHosts(dir);
    expect(hosts).toEqual([
      { serverId: "a", updatedAt: "2026-11-29T10:00:00.000Z", unreproducible: { p1: "local path" } },
      { serverId: "b", updatedAt: "2026-11-29T09:00:00.000Z", lastError: "push rejected", unreproducible: {} },
    ]);
  });

  it("skips non-object JSON and tolerates missing fields", async () => {
    mkdirSync(join(dir, "hosts"));
    writeFileSync(join(dir, "hosts", "x.json"), "[1,2]");
    writeFileSync(join(dir, "hosts", "y.json"), "null");
    writeFileSync(join(dir, "hosts", "z.json"), "{}");
    expect(await readHosts(dir)).toEqual([{ serverId: "z", unreproducible: {} }]);
  });

  it("returns [] when the checkout or hosts dir is missing", async () => {
    expect(await readHosts(join(dir, "nope"))).toEqual([]);
    expect(await readHosts(dir)).toEqual([]);
  });
});

describe("sanitize / scrubView", () => {
  const repo = "https://user:token@github.com/x/y.git";

  it("strips URL userinfo anywhere in a git error line", () => {
    const line = "fatal: unable to access 'https://user:token@github.com/x/y.git/': Could not resolve host";
    const out = sanitize(line, []);
    expect(out).toBe("fatal: unable to access 'https://***@github.com/x/y.git/': Could not resolve host");
    expect(out).not.toContain("token");
  });

  it("replaces the configured repo literal in a log line", () => {
    const secretRepo = "https://oauth2:ghp_SECRET123@github.com/me/r.git";
    const out = sanitize(`[paseo-sync] push to ${secretRepo} rejected`, [secretRepo]);
    expect(out).toBe("[paseo-sync] push to https://***@github.com/me/r.git rejected");
    expect(sanitize(`cloning ${repo} failed`, [repo, ""])).toBe("cloning https://***@github.com/x/y.git failed");
  });

  it("scrubs every string of a StatusView that reaches the client", () => {
    const s = new StatusStore();
    s.begin(new Date(0));
    s.log(`git clone ${repo} failed`);
    s.end({ status: "error", actions: 0, error: `push ${repo}: denied` }, new Date(1));
    const view = s.snapshot(
      { serverId: "a", config: { ...cfg.config, repo, active: false, inactiveReason: `bad ${repo}` } },
      [{ serverId: "b", lastError: `fetch ${repo} failed`, unreproducible: { p: `from ${repo}` } }],
    );
    const json = JSON.stringify(scrubView(view, repo));
    expect(json).not.toContain("token");
    expect(json).toContain("https://***@github.com/x/y.git");
  });
});
