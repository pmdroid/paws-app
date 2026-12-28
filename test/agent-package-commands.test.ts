import { runnerAgentRules } from "../src/plugins";
import { expect, test } from "bun:test";
import {
  commandAgent,
  RunnerCommandSchema,
  runnerCommandEnvelope,
  checkRunnerCommand,
  type RunnerInstalledAgent,
} from "../src/runner-protocol";
import { packaged, withReview } from "./agent-package";
import { RUNNER_ACCOUNT } from "./runner-account-home";

const NOW = 1_000;
const target = withReview(packaged("codex"));
const common = {
  id: "command-1",
  runnerId: "runner",
  workspaceId: "acme",
  issuedAt: NOW,
  expiresAt: NOW + 60_000,
  account: RUNNER_ACCOUNT,
};
const profile = { agent: "codex", model: "review-model" };
const run = { runId: "run", itemId: "item", generation: 1 };
const commands = {
  review: {
    ...common,
    ...run,
    type: "review",
    profile,
    repository: { id: "acme/repo", baseSha: "a".repeat(40) },
    prompt: "Review",
    reviewCommand: { base: "b".repeat(40) },
  },
  helper: {
    ...common,
    type: "helper",
    sessionId: "session",
    sessionGeneration: 1,
    purpose: "classify",
    profile,
    prompt: "Classify",
  },
  probe: { ...common, type: "probe", profile },
  login_check: { ...common, type: "login_check", agent: "codex" },
};
const installed: RunnerInstalledAgent = {
  agent: "codex",
  version: target.version,
  status: "current",
  target: target.id,
};

test.each(Object.entries(commands))(
  "a %s names its agent, and the runner starts whatever version it installed",
  (_n, base) => {
    const verify = (value: unknown, installedPrograms: RunnerInstalledAgent[]) =>
      checkRunnerCommand(runnerCommandEnvelope(RunnerCommandSchema.parse(value)), {
        agentRules: runnerAgentRules,
        runnerId: "runner",
        workspaceId: "acme",
        now: NOW,
        accountBindings: new Set([RUNNER_ACCOUNT.bindingId]),
        installedPrograms,
        claimCommand: () => true,
      });
    const accepted = verify(base, [installed]);
    expect(accepted.ok && commandAgent(accepted.command)).toBe("codex");
    // Why: The worker says that the program is missing, so Paws hears why nothing started.
    for (const rows of [[], [{ ...installed, version: "2.0.0" }]])
      expect(verify(base, rows).ok).toBe(true);
    // Security: A job can't say which program or version to start.
    for (const extra of [{ program: target }, { version: "2.0.0" }])
      expect(RunnerCommandSchema.safeParse({ ...base, ...extra }).success).toBe(false);
  },
);
