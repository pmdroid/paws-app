import { agentCommandDeadline } from "../process";
import type { AgentCliLimits } from "../plugins";

export type RateLimitReader = (env: NodeJS.ProcessEnv, executable: string) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/* Why: `executable` is the agent's own CLI. The commands in `limits` spend no tokens. */
export async function readRateLimits(
  limits: Pick<AgentCliLimits, "args" | "input" | "pick">,
  env: NodeJS.ProcessEnv,
  executable: string,
  timeoutMs = 15_000,
): Promise<unknown> {
  const child = Bun.spawn([executable, ...limits.args], {
    env: Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const finish = agentCommandDeadline(child, timeoutMs);
  try {
    void child.stdin.write(limits.input);
    await child.stdin.flush();
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.length > 1_000_000) break;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try {
          message = record(JSON.parse(line));
        } catch {
          throw new Error("Invalid usage response");
        }
        const picked = message && limits.pick(message);
        if (picked !== undefined) return picked;
      }
    }
    return null;
  } finally {
    await finish();
  }
}
