import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunAgentOptions, RunAgentResult } from "../src/acp";
import type { RunnerCommand } from "../src/runner-protocol";
import { executeRunnerCommand, runWithFollowUps } from "../src/runner-worker";
import { sourceRepository } from "./local/source-repository";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const finished = (cancelled: boolean): RunAgentResult => ({
  role: "implementer",
  stopReason: cancelled ? "cancelled" : "end_turn",
  cancelled,
  timedOut: false,
  authRequired: false,
  agentExited: true,
});

test("a follow-up interrupts the running turn and continues in the same workspace", async () => {
  const prompts: string[] = [];
  const worktrees = new Set<string>();
  let started = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  const result = await runWithFollowUps(
    {
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "item",
      runId: "run",
      prompt: "Build the gallery",
      worktreePath: "/work/tree",
      pawsRoot: "/nonexistent-follow-up",
    },
    async (sequence, signal) => {
      if (sequence === 1) {
        await running;
        return "Also cover the empty state";
      }
      return new Promise<string>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    },
    async (options: RunAgentOptions) => {
      prompts.push(options.prompt);
      worktrees.add(options.worktreePath);
      if (prompts.length > 1) return finished(false);
      started();
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { ...finished(true), stopReason: "error", interrupted: true, errorMessage: "Error." };
    },
  );
  expect(result.stopReason).toBe("end_turn");
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toBe("Build the gallery");
  expect(prompts[1]).toContain("Also cover the empty state");
  expect(prompts[1]).toContain("Build the gallery");
  expect([...worktrees]).toEqual(["/work/tree"]);
});

test("without a follow-up the run finishes with its first turn", async () => {
  let calls = 0;
  const result = await runWithFollowUps(
    {
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "item",
      runId: "run",
      prompt: "Build the gallery",
      worktreePath: "/work/tree",
      pawsRoot: "/nonexistent-follow-up",
    },
    (_sequence, signal) =>
      new Promise<string>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
    async () => {
      calls++;
      return finished(false);
    },
  );
  expect(result.stopReason).toBe("end_turn");
  expect(calls).toBe(1);
});

for (const emptyDelivery of [true, false])
  test(`follow-up handling continues safely with empty delivery: ${emptyDelivery}`, async () => {
    let calls = 0;
    let deliveries = 0;
    const result = await runWithFollowUps(
      {
        profile: { agent: "claude", model: null },
        role: "implementer",
        itemId: "item",
        runId: "run",
        prompt: "Continue the repair",
        worktreePath: "/work/tree",
        pawsRoot: "/nonexistent-follow-up",
      },
      async (_sequence, signal) => {
        if (emptyDelivery && deliveries++ === 0) return "  ";
        return new Promise<string>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
      async (options) => {
        calls++;
        if (emptyDelivery) {
          await Bun.sleep(10);
          expect(options.signal?.aborted).toBe(false);
        } else if (calls === 1) {
          return { ...finished(true), stopReason: "error", interrupted: true };
        }
        expect(options.prompt).toContain("Continue the repair");
        return finished(false);
      },
    );
    expect(result.stopReason).toBe("end_turn");
    expect(calls).toBe(emptyDelivery ? 1 : 2);
  });

test("an unsolicited cancelled stop leaves retry decisions to the backend", async () => {
  let calls = 0;
  const result = await runWithFollowUps(
    {
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "item",
      runId: "run",
      prompt: "Repair",
      worktreePath: "/work/tree",
      pawsRoot: "/nonexistent-follow-up",
    },
    (_sequence, signal) =>
      new Promise<string>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
    async () => {
      calls++;
      return { ...finished(true), interrupted: true };
    },
  );
  expect(calls).toBe(1);
  expect(result).toMatchObject({ stopReason: "cancelled", cancelled: true, interrupted: true });
});

test("check results that finished by the turn's end go into one follow-up prompt", async () => {
  const prompts: string[] = [];
  const carries: unknown[] = [];
  let interrupted = false;
  const result = await runWithFollowUps(
    {
      profile: { agent: "claude", model: null },
      role: "implementer",
      itemId: "item",
      runId: "run",
      prompt: "Build the gallery",
      worktreePath: "/work/tree",
      pawsRoot: "/nonexistent-follow-up",
      closeoutCheckResults: "notify",
    },
    (_sequence, signal) =>
      new Promise<string>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
    async (options: RunAgentOptions) => {
      prompts.push(options.prompt);
      carries.push(options.closeoutCarry);
      options.signal?.addEventListener("abort", () => (interrupted = true), { once: true });
      return prompts.length === 1
        ? {
            ...finished(false),
            checkResults:
              'test passed.\nlint failed: lint failed (exit 1).\n\nlist_checks:\n{"pending":[]}',
          }
        : finished(false);
    },
  );
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("test passed.\nlint failed: lint failed (exit 1).");
  expect(interrupted).toBe(false);
  expect(carries[0]).toBeDefined();
  expect(carries[1]).toBe(carries[0]);
  expect(result.stopReason).toBe("end_turn");
  expect(result.checkResults).toBeUndefined();
});

test("a run command receives a follow-up while it is running", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-run-follow-up-"));
  const executionId = "0".repeat(26);
  try {
    const workRoot = join(root, "work");
    const worktree = join(workRoot, executionId);
    const outputDirectory = join(root, "output");
    const home = join(root, "home");
    for (const directory of [worktree, outputDirectory, home])
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    signInRunnerAccount(home, "claude");
    chmodSync(worktree, 0o700);
    const { repository, bundle } = sourceRepository(root);
    const command: Extract<RunnerCommand, { type: "run" }> = {
      id: "command",
      type: "run",
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run",
      itemId: "item",
      generation: 1,
      repository,
      checkpoint: false,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      profile: { agent: "claude", model: "fixture-model" },
      account: RUNNER_ACCOUNT,
      prompt: "Build the gallery",
    };
    const prompts: string[] = [];
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    let interrupted = false;
    const result = await executeRunnerCommand({
      job: { executionId, command },
      repositoryBundle: bundle,
      outputDirectory,
      workRoot,
      home,
      followUp: async (sequence, signal) => {
        if (sequence === 1) {
          await running;
          return "Use the blue palette for empty shelves.";
        }
        return new Promise<string>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
      runAgent: async (options) => {
        prompts.push(options.prompt);
        if (prompts.length > 1) return finished(false);
        started();
        return await new Promise<RunAgentResult>((resolve) => {
          options.signal!.addEventListener(
            "abort",
            () => {
              interrupted = true;
              resolve({ ...finished(true), stopReason: "error", interrupted: true });
            },
            { once: true },
          );
        });
      },
    });
    expect(result.run.stopReason).toBe("end_turn");
    expect(result.run.errorMessage).toBeUndefined();
    expect(interrupted).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Use the blue palette for empty shelves.");
    expect(prompts[1]).toContain("Build the gallery");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
