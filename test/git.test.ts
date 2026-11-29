import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realExec, type Exec } from "../server/exec";
import { GitRepo } from "../server/git";

const execWith =
  (globalConfig: string): Exec =>
  (cmd, args, opts = {}) =>
  realExec(cmd, args, {
    timeoutMs: 30_000,
    ...opts,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      ...opts.env,
    },
  });
const exec = execWith("/dev/null");

let root: string;
let remote: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "paseo-git-"));
  remote = join(root, "remote.git");
  await exec("git", ["init", "--bare", "-b", "main", remote]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const mk = (name: string) => new GitRepo(exec, join(root, name), remote, "main", "srv");

describe("GitRepo", () => {
  it("empty remote: sync, commit and push creates main", async () => {
    const a = mk("a");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    expect(await a.commitAll("first")).toBe(true);
    expect(await a.push()).toBe("ok");
    const { stdout } = await exec("git", ["--git-dir", remote, "rev-parse", "--verify", "main"]);
    expect(stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    const log = await exec("git", ["--git-dir", remote, "log", "-1", "--format=%an <%ae>"]);
    expect(log.stdout.trim()).toBe("paseo-sync <paseo-sync@srv.local>");
  });

  it("commitAll without changes returns false", async () => {
    const a = mk("a");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    await a.commitAll("first");
    expect(await a.commitAll("again")).toBe(false);
  });

  it("non-fast-forward push is rejected; sync + recommit then ok", async () => {
    const a = mk("a");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    await a.commitAll("first");
    await a.push();
    const b = mk("b");
    await b.sync();
    expect(readFileSync(join(root, "b", "f.txt"), "utf8")).toBe("1");
    writeFileSync(join(root, "a", "f.txt"), "from-a");
    await a.commitAll("a2");
    writeFileSync(join(root, "b", "f.txt"), "from-b");
    await b.commitAll("b2");
    expect(await a.push()).toBe("ok");
    expect(await b.push()).toBe("rejected");
    await b.sync();
    expect(readFileSync(join(root, "b", "f.txt"), "utf8")).toBe("from-a");
    writeFileSync(join(root, "b", "g.txt"), "g");
    expect(await b.commitAll("b3")).toBe(true);
    expect(await b.push()).toBe("ok");
  });

  it("empty remote: sync drops unpushed local commits (the checkout is a cache)", async () => {
    const a = mk("a");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    expect(await a.commitAll("never pushed")).toBe(true);
    await a.sync();
    expect(existsSync(join(root, "a", "f.txt"))).toBe(false);
    writeFileSync(join(root, "a", "g.txt"), "2");
    expect(await a.commitAll("fresh")).toBe(true);
    expect(await a.push()).toBe("ok");
    const log = await exec("git", ["--git-dir", remote, "log", "--format=%s", "main"]);
    expect(log.stdout.trim()).toBe("fresh");
    await a.sync(); // remote has main now: stays usable
    expect(readFileSync(join(root, "a", "g.txt"), "utf8")).toBe("2");
  });

  it("sync discards local changes and untracked files", async () => {
    const a = mk("a");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    await a.commitAll("first");
    await a.push();
    writeFileSync(join(root, "a", "f.txt"), "dirty");
    writeFileSync(join(root, "a", "junk.txt"), "x");
    await a.sync();
    expect(readFileSync(join(root, "a", "f.txt"), "utf8")).toBe("1");
    expect(existsSync(join(root, "a", "junk.txt"))).toBe(false);
  });

  it("non-rejection push failure throws", async () => {
    const a = mk("a");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    await a.commitAll("first");
    rmSync(remote, { recursive: true, force: true });
    await expect(a.push()).rejects.toThrow();
  });

  it("refuses to sync into an unrelated directory", async () => {
    const dir = join(root, "other");
    mkdirSync(dir);
    writeFileSync(join(dir, "precious.txt"), "keep");
    await expect(new GitRepo(exec, dir, remote, "main", "srv").sync()).rejects.toThrow();
    expect(readFileSync(join(dir, "precious.txt"), "utf8")).toBe("keep");

    await exec("git", ["init", dir]);
    await exec("git", ["remote", "add", "origin", join(root, "elsewhere.git")], { cwd: dir });
    await expect(new GitRepo(exec, dir, remote, "main", "srv").sync()).rejects.toThrow(/origin/);
    expect(readFileSync(join(dir, "precious.txt"), "utf8")).toBe("keep");
  });

  it("push declined by a pre-receive hook throws instead of returning rejected", async () => {
    const hook = join(root, "remote.git", "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho nope >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const a = mk("a");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    await a.commitAll("first");
    await expect(a.push()).rejects.toThrow(/remote rejected|declined|nope/);
  });

  it("commit ignores user signing configuration", async () => {
    const cfg = join(root, "gitconfig");
    writeFileSync(cfg, "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/bogus-gpg\n");
    const a = new GitRepo(execWith(cfg), join(root, "a"), remote, "main", "srv");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    expect(await a.commitAll("first")).toBe(true);
  });

  it("commit and push skip hooks (unattended runs never block on them)", async () => {
    const a = mk("a");
    await a.sync();
    for (const name of ["pre-commit", "commit-msg", "pre-push"]) {
      const hook = join(root, "a", ".git", "hooks", name);
      writeFileSync(hook, "#!/bin/sh\necho blocked-by-hook >&2\nexit 1\n");
      chmodSync(hook, 0o755);
    }
    writeFileSync(join(root, "a", "f.txt"), "1");
    expect(await a.commitAll("first")).toBe(true);
    expect(await a.push()).toBe("ok");
  });

  it("network commands run with GCM_INTERACTIVE=never and no terminal prompt", async () => {
    const seen: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    const spy: Exec = (cmd, args, opts = {}) => {
      seen.push({ args, env: opts.env });
      return exec(cmd, args, opts);
    };
    const a = new GitRepo(spy, join(root, "a"), remote, "main", "srv");
    await a.sync();
    writeFileSync(join(root, "a", "f.txt"), "1");
    await a.commitAll("first");
    await a.push();
    const net = seen.filter((c) => c.args.some((x) => ["clone", "fetch", "push"].includes(x)));
    expect(net.length).toBeGreaterThanOrEqual(3);
    for (const c of net) {
      expect(c.env?.GCM_INTERACTIVE).toBe("never");
      expect(c.env?.GIT_TERMINAL_PROMPT).toBe("0");
    }
  });

  it("core.autocrlf=true in the user's config never converts bytes; .gitattributes is seeded", async () => {
    const cfg = join(root, "gitconfig-crlf");
    writeFileSync(cfg, "[core]\n\tautocrlf = true\n");
    const crlfExec = execWith(cfg);
    const a = new GitRepo(crlfExec, join(root, "a"), remote, "main", "srv");
    await a.sync();
    writeFileSync(join(root, "a", "crlf.json"), '{\r\n  "a": 1\r\n}\r\n');
    writeFileSync(join(root, "a", "lf.json"), '{\n  "a": 1\n}\n');
    expect(await a.commitAll("first")).toBe(true);
    expect(await a.push()).toBe("ok");
    const blob = async (p: string) => (await exec("git", ["--git-dir", remote, "show", `main:${p}`])).stdout;
    expect(await blob("crlf.json")).toBe('{\r\n  "a": 1\r\n}\r\n');
    expect(await blob("lf.json")).toBe('{\n  "a": 1\n}\n');
    expect(await blob(".gitattributes")).toBe("* -text\n");

    const b = new GitRepo(crlfExec, join(root, "b"), remote, "main", "srv");
    await b.sync();
    expect(readFileSync(join(root, "b", "crlf.json"), "utf8")).toBe('{\r\n  "a": 1\r\n}\r\n');
    expect(readFileSync(join(root, "b", "lf.json"), "utf8")).toBe('{\n  "a": 1\n}\n');
  });
});
