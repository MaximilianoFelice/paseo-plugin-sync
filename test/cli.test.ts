import { describe, expect, it } from "vitest";
import { PaseoCli } from "../server/cli";
import type { Exec } from "../server/exec";

function fake(stdout = "", fail?: string) {
  const calls: { cmd: string; args: string[] }[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (fail) throw Object.assign(new Error("boom"), { stderr: fail });
    return { stdout, stderr: "" };
  };
  return { calls, cli: new PaseoCli(exec, "paseo", "/H") };
}

describe("PaseoCli", () => {
  it("update with ref", async () => {
    const { calls, cli } = fake();
    await cli.update("x", { ref: "abc" });
    expect(calls[0]).toEqual({ cmd: "paseo", args: ["--home", "/H", "plugin", "update", "x", "--ref", "abc"] });
  });
  it("update version / latest", async () => {
    const { calls, cli } = fake();
    await cli.update("x", { version: "1.2.3" });
    await cli.update("x", "latest");
    expect(calls[0].args).toEqual(["--home", "/H", "plugin", "update", "x", "--version", "1.2.3"]);
    expect(calls[1].args).toEqual(["--home", "/H", "plugin", "update", "x", "--yes"]);
  });
  it("add with and without ref", async () => {
    const { calls, cli } = fake();
    await cli.add("a/b");
    await cli.add("github:a/b", "r1");
    expect(calls[0].args).toEqual(["--home", "/H", "plugin", "add", "a/b"]);
    expect(calls[1].args).toEqual(["--home", "/H", "plugin", "add", "github:a/b", "--ref", "r1"]);
  });
  it("simple subcommands", async () => {
    const { calls, cli } = fake();
    await cli.remove("x");
    await cli.enable("x");
    await cli.disable("x");
    await cli.reload("x");
    expect(calls.map((c) => c.args.slice(2))).toEqual([
      ["plugin", "remove", "x"],
      ["plugin", "enable", "x"],
      ["plugin", "disable", "x"],
      ["plugin", "reload", "x"],
    ]);
  });
  it("ls parses json", async () => {
    const { calls, cli } = fake('[{"id":"a"}]');
    expect(await cli.ls()).toEqual([{ id: "a" }]);
    expect(calls[0].args).toEqual(["--home", "/H", "plugin", "ls", "--json"]);
  });
  it("errors include subcommand, id and stderr", async () => {
    const { cli } = fake("", "nope");
    await expect(cli.remove("zed")).rejects.toThrow(/remove.*zed.*nope/s);
  });
});
