import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunnerSystemctl } from "../src/runner-execution";

function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2)[0]!);
  } catch {
    return false;
  }
}

export function agentSystemctl(
  agentEnvRoot: string,
  launch: (
    executionId: string,
    env: Record<string, string>,
  ) => { pid?: number | undefined; unref(): void },
): RunnerSystemctl {
  const mains = new Map<string, number>();
  return async (args) => {
    const id = /^paws-agent@(.+)\.service$/.exec(args.at(-1)!)?.[1];
    if (!id) return { code: 1, output: "unexpected unit" };
    if (args[0] === "start") {
      const env = Object.fromEntries(
        readFileSync(join(agentEnvRoot, `${id}.env`), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
      try {
        const child = launch(id, env);
        child.unref();
        mains.set(id, child.pid!);
      } catch (error) {
        return { code: 1, output: (error as Error).message };
      }
      return { code: 0, output: "" };
    }
    const pid = mains.get(id);
    if (args[0] === "show") return { code: 0, output: `${pid && running(pid) ? pid : 0}\n` };
    if (args[0] !== "stop") return { code: 1, output: "unexpected command" };
    if (pid && running(pid)) {
      process.kill(pid, "SIGKILL");
      while (running(pid)) await new Promise((resolve) => setImmediate(resolve));
    }
    return { code: 0, output: "" };
  };
}
