import type { Exec } from "./exec";

const MUTATE_TIMEOUT_MS = 5 * 60_000;
const LS_TIMEOUT_MS = 30_000;

export class PaseoCli {
  constructor(
    private readonly exec: Exec,
    private readonly bin: string,
    private readonly home: string,
  ) {}

  private async run(sub: string, id: string, args: string[], timeoutMs: number): Promise<string> {
    try {
      const { stdout } = await this.exec(this.bin, ["--home", this.home, "plugin", sub, ...args], { timeoutMs });
      return stdout;
    } catch (e) {
      const err = e as { stderr?: unknown; message?: string };
      const detail = (typeof err.stderr === "string" && err.stderr.trim()) || err.message || String(e);
      throw new Error(`paseo plugin ${sub} ${id} failed: ${detail}`);
    }
  }

  async ls(): Promise<unknown[]> {
    const out = await this.run("ls", "", ["--json"], LS_TIMEOUT_MS);
    const parsed: unknown = JSON.parse(out);
    if (!Array.isArray(parsed)) throw new Error("paseo plugin ls --json: expected an array");
    return parsed;
  }

  async add(source: string, ref?: string): Promise<void> {
    await this.run("add", source, ref ? [source, "--ref", ref] : [source], MUTATE_TIMEOUT_MS);
  }

  async update(id: string, t: { ref?: string; version?: string } | "latest"): Promise<void> {
    const extra =
      t === "latest" ? ["--yes"] : t.ref ? ["--ref", t.ref] : t.version ? ["--version", t.version] : ["--yes"];
    await this.run("update", id, [id, ...extra], MUTATE_TIMEOUT_MS);
  }

  async remove(id: string): Promise<void> {
    await this.run("remove", id, [id], MUTATE_TIMEOUT_MS);
  }
  async enable(id: string): Promise<void> {
    await this.run("enable", id, [id], MUTATE_TIMEOUT_MS);
  }
  async disable(id: string): Promise<void> {
    await this.run("disable", id, [id], MUTATE_TIMEOUT_MS);
  }
  async reload(id: string): Promise<void> {
    await this.run("reload", id, [id], MUTATE_TIMEOUT_MS);
  }
}
