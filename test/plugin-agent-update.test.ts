import { runnerAgentRules } from "../src/plugins";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markRunnerAccountSignedIn, openRunnerAccountHome } from "../src/runner-execution";
import {
  RunnerCommandSchema,
  sameProvider,
  runnerCommandEnvelope,
  checkRunnerCommand,
  type ProviderCapability,
} from "../src/runner-protocol";
import { launchOf, packaged } from "./agent-package";
import { RUNNER_ACCOUNT } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const plugin = (implementationVersion: string, providerId = "sample-agent") =>
  ({
    providerId,
    implementationVersion,
    runnerIntegrationId: "plugin",
  }) satisfies ProviderCapability;

test("an account keeps working on its runner after its agent plugin is updated", () => {
  const home = mkdtempSync(join(tmpdir(), "paws-plugin-update-"));
  roots.push(home);
  const open = (provider: ProviderCapability | undefined, signIn = false) =>
    openRunnerAccountHome(home, RUNNER_ACCOUNT, "sample-agent", { provider, signIn });
  const folder = open(plugin("1.0.0"), true);
  const mark = (provider: ProviderCapability) =>
    markRunnerAccountSignedIn(folder, RUNNER_ACCOUNT, "sample-agent", provider);
  mark(plugin("1.0.0"));
  expect(open(plugin("2.0.0"))).toBe(folder);
  mark(plugin("2.0.0"));
  expect(() => open(plugin("1.0.0", "other-agent"))).toThrow("belongs to another account");
  expect(() => open(undefined)).toThrow("no isolated account support");
});

test("a job for an updated plugin starts whatever version its runner installed", () => {
  const now = 1_000;
  const provider = { ...launchOf(packaged("sample-agent")), implementationVersion: "2.0.0" };
  const envelope = runnerCommandEnvelope(
    RunnerCommandSchema.parse({
      id: "command-1",
      type: "run",
      runnerId: "runner",
      workspaceId: "acme",
      runId: "run",
      itemId: "item",
      generation: 1,
      issuedAt: now,
      expiresAt: now + 60_000,
      account: RUNNER_ACCOUNT,
      profile: { agent: "sample-agent", model: null },
      repository: { id: "acme/repo", baseSha: "a".repeat(40) },
      checkpoint: false,
      provider,
      prompt: "Work",
    }),
  );
  const verify = (installed?: string) =>
    checkRunnerCommand(
      {
        ...envelope,
        credential: { version: 1, files: [{ path: ".paws/agent-credential.json", data: "e30=" }] },
      },
      {
        agentRules: runnerAgentRules,
        runnerId: "runner",
        workspaceId: "acme",
        now,
        providerBindings: [
          { bindingId: RUNNER_ACCOUNT.bindingId, agent: "sample-agent", provider: plugin("1.0.0") },
        ],
        installedPrograms: installed
          ? [{ agent: "sample-agent", version: installed, status: "current" }]
          : [],
        claimCommand: () => true,
      },
    );
  for (const installed of ["1.0.0", "2.0.0"]) expect(verify(installed)).toMatchObject({ ok: true });
  expect(verify()).toEqual({ ok: false, reason: "unknown_agent" });
});

test("a built-in integration and another package stay separate", () => {
  const codex = (implementationVersion: string) =>
    ({ providerId: "sample", implementationVersion, runnerIntegrationId: "codex" }) as const;
  expect(sameProvider(codex("1.0.0"), codex("1.0.0"))).toBe(true);
  expect(sameProvider(codex("1.0.0"), codex("2.0.0"))).toBe(false);
  expect(sameProvider(plugin("1.0.0"), undefined)).toBe(false);
  expect(sameProvider(undefined, undefined)).toBe(true);
});
