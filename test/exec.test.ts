import { describe, expect, it } from "vitest";
import { realExec } from "../server/exec";

const node = process.execPath;

describe("realExec", () => {
  it("closes stdin so readers finish", async () => {
    const t = Date.now();
    const r = await realExec(node, ["-e", "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log('done'+d.length))"], {
      timeoutMs: 10_000,
    });
    expect(r.stdout.trim()).toBe("done0");
    expect(Date.now() - t).toBeLessThan(5000);
  });
  it("rejects with stderr on non-zero exit", async () => {
    await expect(
      realExec(node, ["-e", "console.error('bad thing');process.exit(3)"], { timeoutMs: 10_000 }),
    ).rejects.toThrow(/bad thing/);
  });
  it("rejects on timeout", async () => {
    await expect(realExec(node, ["-e", "setTimeout(()=>{},60000)"], { timeoutMs: 300 })).rejects.toThrow(/timed out/);
  });
  it("honors env and cwd", async () => {
    const r = await realExec(node, ["-e", "console.log(process.env.FOO+process.cwd())"], {
      env: { ...process.env, FOO: "x" },
      cwd: "/tmp",
    });
    expect(r.stdout.trim()).toBe("x/tmp");
  });
});
