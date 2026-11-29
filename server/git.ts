import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Exec } from "./exec";

const NET_TIMEOUT_MS = 120_000;
const LOCAL_TIMEOUT_MS = 30_000;
const REJECTED_RE = /\[rejected\]|non-fast-forward|fetch first/i;
/**
 * Prepended to every git invocation: settings bytes must stay verbatim, whatever the user's
 * config says (Git for Windows defaults to core.autocrlf=true).
 */
const NO_EOL_CONVERSION = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.safecrlf=false"];
/** Committed in the sync repo as a second guard: no file is ever treated as text. */
const GITATTRIBUTES = "* -text\n";

/** Local checkout of the sync repo. Never writes git config; identity is passed per commit. */
export class GitRepo {
  constructor(
    private readonly exec: Exec,
    readonly dir: string,
    private readonly url: string,
    private readonly branch: string,
    private readonly serverId: string,
  ) {}

  private netEnv(): NodeJS.ProcessEnv {
    // Never prompt: no terminal prompt, and Git Credential Manager must not open dialogs.
    return { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C" };
  }

  private git(args: string[], net = false) {
    return this.exec("git", [...NO_EOL_CONVERSION, ...args], {
      cwd: this.dir,
      timeoutMs: net ? NET_TIMEOUT_MS : LOCAL_TIMEOUT_MS,
      ...(net ? { env: this.netEnv() } : {}),
    });
  }

  private async ok(args: string[]): Promise<boolean> {
    try {
      await this.git(args);
      return true;
    } catch {
      return false;
    }
  }

  /** Makes the working tree exactly equal to origin/<branch> (discarding local changes). */
  async sync(): Promise<void> {
    if (existsSync(this.dir) && readdirSync(this.dir).length > 0) {
      if (!existsSync(`${this.dir}/.git`)) {
        throw new Error(`${this.dir} exists and is not a git repository; refusing to use it`);
      }
      let origin = "";
      try {
        origin = (await this.git(["remote", "get-url", "origin"])).stdout.trim();
      } catch {
        // no origin: handled below
      }
      if (origin !== this.url) {
        throw new Error(
          `${this.dir} is a git repository whose origin is "${origin}", expected "${this.url}"; refusing to use it`,
        );
      }
    } else {
      mkdirSync(dirname(this.dir), { recursive: true });
      await this.exec("git", [...NO_EOL_CONVERSION, "clone", this.url, this.dir], {
        timeoutMs: NET_TIMEOUT_MS,
        env: this.netEnv(),
      });
    }

    await this.git(["fetch", "origin"], true);
    const remoteRef = `refs/remotes/origin/${this.branch}`;
    if (await this.ok(["rev-parse", "--verify", "--quiet", remoteRef])) {
      await this.git(["checkout", "-f", "-B", this.branch, `origin/${this.branch}`]);
      await this.git(["reset", "--hard", `origin/${this.branch}`]);
      await this.git(["clean", "-fd"]);
    } else {
      // Empty remote: the checkout is only a cache, so unpushed local commits are dropped and we
      // start from a clean orphan branch (otherwise "nothing to commit" could hide "never pushed").
      if (await this.ok(["rev-parse", "--verify", "--quiet", `refs/heads/${this.branch}`])) {
        await this.git(["checkout", "-f", "--detach"]);
        await this.git(["update-ref", "-d", `refs/heads/${this.branch}`]);
      }
      await this.git(["checkout", "--orphan", this.branch]);
      await this.ok(["rm", "-rf", "--cached", "."]);
      await this.git(["clean", "-fd"]);
    }
  }

  /** Stages everything and commits. Returns false when there is nothing to commit. */
  async commitAll(message: string): Promise<boolean> {
    const attrs = join(this.dir, ".gitattributes");
    if (!existsSync(attrs)) writeFileSync(attrs, GITATTRIBUTES);
    await this.git(["add", "-A"]);
    const { stdout } = await this.git(["status", "--porcelain"]);
    if (stdout.trim() === "") return false;
    await this.git([
      "-c",
      "user.name=paseo-sync",
      "-c",
      `user.email=paseo-sync@${this.serverId}.local`,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "-m",
      message,
    ]);
    return true;
  }

  async push(): Promise<"ok" | "rejected"> {
    try {
      await this.git(["push", "--no-verify", "origin", `HEAD:${this.branch}`], true);
      return "ok";
    } catch (e) {
      const err = e as Error & { stderr?: string };
      if (REJECTED_RE.test(err.stderr ?? err.message)) return "rejected";
      throw e;
    }
  }
}
