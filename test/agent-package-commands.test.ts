import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  commandAgentPackage,
  RunnerCommandSchema,
  signRunnerCommand,
  verifyRunnerCommand,
  type RunnerInstalledAgent,
} from "../src/runner-protocol";
import { packaged, withReview } from "./agent-package";
import { RUNNER_ACCOUNT } from "./runner-account-home";

const NOW = 1_000;
const keys = generateKeyPairSync("ed25519");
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
  task: {
    ...common,
    ...run,
    type: "task",
    sessionId: "session",
    sessionGeneration: 1,
    taskModeGeneration: 1,
    purpose: "answer",
    profile,
    prompt: "Answer",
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
  implementation: target.implementation,
  target: target.id,
};

test.each(Object.entries(commands))(
  "a %s starts only an installed, approved package",
  (_n, base) => {
    const verify = (value: unknown, installedPrograms: RunnerInstalledAgent[]) =>
      verifyRunnerCommand(
        signRunnerCommand({
          keyId: "key",
          privateKey: keys.privateKey,
          command: RunnerCommandSchema.parse(value),
        }),
        {
          trustedKeys: new Map([["key", keys.publicKey]]),
          runnerId: "runner",
          workspaceId: "acme",
          now: NOW,
          accountBindings: new Set([RUNNER_ACCOUNT.bindingId]),
          installedPrograms,
          claimCommand: () => true,
        },
      );
    const command = { ...base, agentPackage: target };
    expect(commandAgentPackage(RunnerCommandSchema.parse(base))).toBeUndefined();
    expect(verify(base, []).ok).toBe(true);
    const accepted = verify(command, [installed]);
    expect(accepted.ok && commandAgentPackage(accepted.command)?.id).toBe(target.id);
    for (const rows of [
      [],
      [{ ...installed, version: "2.0.0" }],
      [{ ...installed, status: "retired" as const }],
      [{ ...installed, target: "another" }],
      [{ ...installed, implementation: { ...target.implementation, sha256: "b".repeat(64) } }],
    ])
      expect(verify(command, rows as RunnerInstalledAgent[])).toEqual({
        ok: false,
        reason: "unknown_agent",
      });
    const { account: _account, ...signedOut } = command;
    for (const refused of [
      { ...command, agentPackage: withReview(packaged("claude")) },
      { ...command, agentPackage: { ...target, implementation: undefined } },
      signedOut,
    ])
      expect(RunnerCommandSchema.safeParse(refused).success).toBe(false);
  },
);
