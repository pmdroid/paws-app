import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markRunnerAccountSignedIn, openRunnerAccountHome } from "../src/runner-execution";
import {
  RunnerCommandSchema,
  sameProvider,
  signRunnerCommand,
  verifyRunnerCommand,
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
    openRunnerAccountHome(home, RUNNER_ACCOUNT, "codex", { provider, signIn });
  const folder = open(plugin("1.0.0"), true);
  const mark = (provider: ProviderCapability) =>
    markRunnerAccountSignedIn(folder, RUNNER_ACCOUNT, "codex", undefined, provider);
  mark(plugin("1.0.0"));
  expect(open(plugin("2.0.0"))).toBe(folder);
  mark(plugin("2.0.0"));
  expect(() => open(plugin("1.0.0", "other-agent"))).toThrow("belongs to another account");
  expect(() => open(undefined)).toThrow("belongs to another account");
});

test("an updated plugin starts only its installed program", () => {
  const now = 1_000;
  const keys = generateKeyPairSync("ed25519");
  const { implementation: _implementation, ...base } = packaged("sample-agent");
  const version = "2.0.0";
  const target = {
    ...base,
    version,
    packages: [{ ...base.packages[0]!, version }],
  };
  const { implementation: _package, ...provider } = launchOf(target as ReturnType<typeof packaged>);
  const envelope = signRunnerCommand({
    keyId: "key",
    privateKey: keys.privateKey,
    command: RunnerCommandSchema.parse({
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
  });
  const verify = (held: ProviderCapability, installed: string) =>
    verifyRunnerCommand(
      { ...envelope, credential: { version: 1, sealed: "sealed" } },
      {
        trustedKeys: new Map([["key", keys.publicKey]]),
        runnerId: "runner",
        workspaceId: "acme",
        now,
        providerBindings: [
          { bindingId: RUNNER_ACCOUNT.bindingId, agent: "sample-agent", provider: held },
        ],
        installedPrograms: [
          { agent: "sample-agent", version: installed, status: "current", target: target.id },
        ],
        claimCommand: () => true,
      },
    );
  expect(verify(plugin("1.0.0"), version)).toMatchObject({ ok: true });
  expect(verify(plugin("1.0.0"), "1.0.0")).toEqual({ ok: false, reason: "unknown_agent" });
});

test("a built-in integration and another package stay separate", () => {
  const codex = (implementationVersion: string) =>
    ({ providerId: "sample", implementationVersion, runnerIntegrationId: "codex" }) as const;
  expect(sameProvider(codex("1.0.0"), codex("1.0.0"))).toBe(true);
  expect(sameProvider(codex("1.0.0"), codex("2.0.0"))).toBe(false);
  expect(sameProvider(plugin("1.0.0"), undefined)).toBe(false);
  expect(sameProvider(undefined, undefined)).toBe(true);
});
