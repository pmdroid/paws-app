import type { AgentLimit } from "./agent-runner-api";

export function agentLimit(window: string, percent: number, resetsAt: unknown): AgentLimit {
  return {
    window,
    usedPercent: Math.min(100, Math.max(0, percent)),
    resetsAt:
      typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0
        ? Math.round(resetsAt * 1000)
        : null,
  };
}
