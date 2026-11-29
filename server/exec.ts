import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";

export type Exec = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const MAX_OUTPUT = 64 * 1024 * 1024;

/** Runs a command with stdin closed (no TTY, no prompts). Rejects on non-zero exit or timeout. */
export const realExec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawnProcess(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const fail = (message: string) =>
      Object.assign(new Error(message), { stdout, stderr });
    const cap = (s: string, c: Buffer | string) => (s.length < MAX_OUTPUT ? s + c.toString() : s);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c) => (stdout = cap(stdout, c)));
    child.stderr?.on("data", (c) => (stderr = cap(stderr, c)));
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        done(() => reject(fail(`${cmd} timed out after ${opts.timeoutMs}ms: ${stderr.trim()}`)));
        void terminateProcess(child).catch(() => {});
      }, opts.timeoutMs);
    }
    child.on("error", (e) => done(() => reject(fail(`${cmd} failed to start: ${e.message}`))));
    child.on("close", (code, signal) =>
      done(() =>
        code === 0
          ? resolve({ stdout, stderr })
          : reject(fail(`${cmd} exited with ${code ?? signal}: ${stderr.trim()}`)),
      ),
    );
  });
