import { serverIdentity } from "./local/runner-daemon";
import { AgentExitUnconfirmed } from "../src/process";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexAccountTurn, runnerAgentCredentials, type RunnerJob } from "../src/runner-execution";
import { executeRunnerCommand } from "../src/runner-worker";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

async function loginCheck(agent: "claude" | "codex", authenticated: boolean, rateLimits: unknown) {
  const root = mkdtempSync(join(tmpdir(), "paws-agent-usage-"));
  try {
    const home = join(root, "home");
    const outputDirectory = join(root, "output");
    for (const path of [home, join(root, "work"), outputDirectory]) mkdirSync(path);
    const script = join(root, "script.json");
    writeFileSync(script, JSON.stringify({ model: "fixture-model", steps: [{ type: "hang" }] }));
    const job: RunnerJob = {
      executionId: "01J00000000000000000000003",
      ...(rateLimits instanceof AgentExitUnconfirmed
        ? { credentials: { certificate: (await serverIdentity(join(root, "keys"))).cert } }
        : {}),
      command: {
        id: "check",
        runnerId: "runner",
        workspaceId: "workspace",
        issuedAt: 1,
        expiresAt: Date.now() + 60_000,
        type: "login_check",
        agent,
        account: RUNNER_ACCOUNT,
      },
    };
    const accountHome = signInRunnerAccount(home, agent);
    const reads: NodeJS.ProcessEnv[] = [];
    const fake = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
    const result = await executeRunnerCommand({
      job,
      outputDirectory,
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      launch: { command: process.execPath, args: [fake, join(root, "trace.json"), script] },
      loginCommand: async () => ({ exitCode: authenticated ? 0 : 1, stdout: "", stderr: "" }),
      async codexRateLimits(env) {
        reads.push(env);
        if (rateLimits instanceof Error) throw rateLimits;
        return rateLimits;
      },
      async claudeRateLimits(env) {
        reads.push(env);
        if (rateLimits instanceof Error) throw rateLimits;
        return rateLimits;
      },
    }).catch((error) => {
      if (error instanceof AgentExitUnconfirmed) {
        if (agent === "codex") codexAccountTurn(accountHome, job.executionId, true).close();
        expect(existsSync(join(outputDirectory, "credentials.json"))).toBe(false);
        expect(!!runnerAgentCredentials(home).readReturned?.(RUNNER_ACCOUNT, job.executionId)).toBe(
          false,
        );
      }
      throw error;
    });
    return { result, reads, accountHome };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a Codex sign-in check reads its rate limits with the agent's home", async () => {
  const { result, reads, accountHome } = await loginCheck("codex", true, {
    rateLimits: {
      primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1793082749 },
      secondary: null,
    },
  });
  expect(result.login?.authenticated).toBe(true);
  expect(result.run.agentLimits).toEqual([
    { window: "Weekly", usedPercent: 100, resetsAt: 1793082749_000 },
  ]);
  expect(reads).toHaveLength(1);
  expect(reads[0]!.HOME).toBe(accountHome);
  expect(reads[0]!.GH_TOKEN).toBeUndefined();
}, 20_000);

test("a signed-out or unreadable Codex check reports no usage and still finishes", async () => {
  const signedOut = await loginCheck("codex", false, { rateLimits: {} });
  expect(signedOut.reads).toHaveLength(0);
  expect(signedOut.result.run.agentLimits).toBeUndefined();
  const failed = await loginCheck("codex", true, new Error("codex app-server is missing"));
  expect(failed.result.login?.authenticated).toBe(true);
  expect(failed.result.run.agentLimits).toBeUndefined();
}, 20_000);

test("a Claude sign-in check reads the signed-in account's usage", async () => {
  const { result, reads, accountHome } = await loginCheck("claude", true, {
    limits: [
      { kind: "session", percent: 7, resets_at: "2026-10-30T19:09:59Z" },
      { kind: "weekly_all", percent: 6, resets_at: "2026-11-02T19:59:59Z" },
    ],
  });
  expect(result.login?.authenticated).toBe(true);
  expect(result.run.agentLimits).toEqual([
    { window: "5-hour", usedPercent: 7, resetsAt: Date.parse("2026-10-30T19:09:59Z") },
    { window: "Weekly", usedPercent: 6, resetsAt: Date.parse("2026-11-02T19:59:59Z") },
  ]);
  expect(reads).toHaveLength(1);
  expect(reads[0]!.HOME).toBe(accountHome);
}, 20_000);

test("a signed-out or unreadable Claude check reports no usage and still finishes", async () => {
  const signedOut = await loginCheck("claude", false, { limits: [] });
  expect(signedOut.reads).toHaveLength(0);
  expect(signedOut.result.run.agentLimits).toBeUndefined();
  const failed = await loginCheck("claude", true, new Error("claude is missing"));
  expect(failed.result.login?.authenticated).toBe(true);
  expect(failed.result.run.agentLimits).toBeUndefined();
}, 20_000);

test.each(["claude", "codex"] as const)(
  "missing %s exit confirmation cannot be treated as missing rate limits",
  async (agent) => {
    await expect(loginCheck(agent, true, new AgentExitUnconfirmed())).rejects.toBeInstanceOf(
      AgentExitUnconfirmed,
    );
  },
  20000,
);
