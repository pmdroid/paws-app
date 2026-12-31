import { join } from "node:path";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../../src/acp";
import { cloneRunnerPg } from "../e2e-harness";
import { runnerCheckout } from "../helpers";
import stop from "./closeout-rulecheck-stop";
import type { Proof } from "./harness";
import { checksOf } from "../closeout-runner";

const shadow = "version: 1\nrulecheck: { mode: shadow }\n";

async function runner(input: RunAgentOptions): Promise<RunAgentResult> {
  if (!checksOf(input)) {
    if (input.role === "implementer" && !input.readOnly && !input.prepareOnly) {
      const policy = await input.closeoutPolicy?.();
      if (!policy || !("rulecheckMode" in policy) || policy.rulecheckMode !== "enforce")
        throw new Error("The implementer must receive enforce mode from main");
    }
    return runAgent(input);
  }
  const config = await Bun.$`git -C ${input.worktreePath} show HEAD:.agents/paws.yaml`.text();
  if (config !== shadow) throw new Error("The candidate must commit shadow mode");
  return {
    role: input.role,
    stopReason: "end_turn",
    authRequired: false,
    agentExited: true,
    cancelled: false,
    timedOut: false,
    closeoutReport: JSON.stringify({
      rulecheck: { outcome: "unjudged", findings: [], version: null, stderrTail: "" },
    }),
  };
}

export default {
  ...stop,
  closeoutGate: undefined,
  covers: ["src/loop/orchestrator.ts", "src/repository-config/**"],
  summary:
    "Agent turns and Closeout enforce Rulecheck from main even when the candidate requests shadow mode.",
  files: {
    ".agents/paws.yaml": "version: 1\nrulecheck: { mode: enforce }\n",
    ".rulecheck/rules/test.rule.ts": "export {};\n",
  },
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: () => cloneRunnerPg({ owner: "acme", repo: "widgets" }, runner, db),
  }),
  agent(input) {
    if (input.purpose !== "implement") return [];
    const cwd = runnerCheckout(process.env.PAWS_HOME!, input.itemId);
    return [
      {
        type: "fs_write",
        path: join(cwd, ".agents/paws.yaml"),
        content: shadow,
      },
    ];
  },
} satisfies Proof;
