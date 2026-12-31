import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerRequestError } from "../runner-daemon";
import type { RunnerBrokerClient } from "../runner-execution";
import {
  runnerLookLifetime,
  type RunnerCommand,
  type RunnerHelperResult,
} from "../runner-protocol";
import { openRunnerHealthRuntime } from ".";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const form = {
  type: "object",
  properties: { found: { enum: ["a_bug", "not_a_bug"] } },
  required: ["found"],
};

async function runner(changes: { commit?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paws-health-look-"));
  roots.push(root);
  const source = join(root, "source");
  const git = async (...args: string[]) =>
    (await Bun.$`git -c user.name=t -c user.email=t@example.com -C ${source} ${args}`.quiet())
      .text()
      .trim();
  for (const name of ["source", "health", "spool", "results"])
    mkdirSync(join(root, name), { mode: 0o700 });
  await git("init", "-q", "-b", "main");
  writeFileSync(join(source, "app.txt"), "first\n");
  await git("add", ".");
  await git("commit", "-qm", "first");
  const commit = changes.commit ?? (await git("rev-parse", "HEAD"));
  const now = Date.now();
  const command: RunnerCommand = {
    id: randomUUID(),
    type: "helper",
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: now,
    expiresAt: now + runnerLookLifetime(20),
    purpose: "look",
    profile: { agent: "codex", model: "fixture-model" },
    prompt: "Does the bug happen?",
    account: { accountId: "01JACCOUNTA000000000000000", bindingId: "01JBINDINGA000000000000000" },
    look: { repository: "acme/app", commit, minutes: 20, answer: form },
  };
  const paws = {
    answer: (): Promise<void> => Promise.resolve(),
    acknowledged: false,
    posted: [] as RunnerHelperResult[],
    asked: [] as string[],
  };
  const worker = { alive: true, started: [] as string[], stopped: [] as string[] };
  const broker: RunnerBrokerClient = {
    async start(id) {
      worker.started.push(id);
      return { alreadyAdmitted: false };
    },
    async stop(id) {
      worker.stopped.push(id);
    },
    alive: () => worker.alive,
  };
  const open = () =>
    openRunnerHealthRuntime({
      root: join(root, "health"),
      broker,
      spool: { root: join(root, "spool"), runnerUid: process.getuid!() },
      results: { root: join(root, "results"), runnerUid: process.getuid!() },
      async networkGit(input) {
        await Bun.$`git --git-dir ${input.dest} fetch -q ${source} ${"refspec" in input ? input.refspec : ""}`.quiet();
      },
      daemon: {
        status: () => ({
          phase: "paired",
          runnerId: "runner",
          workspaceId: "workspace",
          fingerprint: "fixture",
          expiresAt: Date.now() + 3_600_000,
        }),
        pendingCommands: () => (paws.acknowledged ? [] : [command]),
        pollCommands: async () => ({ commands: [], rejected: [] }),
        pollHelperCommands: async () => ({ commands: [command], rejected: [] }),
        gitRelay: {
          async open(input: { repository: string }) {
            paws.asked.push(input.repository);
            return { url: "http://127.0.0.1:1/acme/app.git", close: async () => {} };
          },
        } as never,
        async helperLease() {
          await paws.answer();
          return { expiresAt: command.expiresAt };
        },
        async acknowledgeCommand() {
          paws.acknowledged = true;
        },
        async postHelperResult(result) {
          await paws.answer();
          paws.posted.push(result);
          return { duplicate: false };
        },
        async postHealth() {
          throw new Error("A look posts no health");
        },
        async heartbeat() {
          throw new Error("A look uses no run heartbeat");
        },
      },
    });
  return {
    open,
    paws,
    worker,
    command,
    commit,
    answer(id: string, look: unknown) {
      const directory = join(root, "results", id);
      mkdirSync(directory, { mode: 0o700, recursive: true });
      const run = {
        ...{ role: "implementer", stopReason: "end_turn", cancelled: false, timedOut: false },
        ...{ authRequired: false, agentExited: true },
      };
      writeFileSync(
        join(directory, "result.json"),
        JSON.stringify({ executionId: id, commandId: command.id, run, text: "", look }),
        { mode: 0o600 },
      );
    },
  };
}

test("a look gets its commit from main and hands its answer to Paws", async () => {
  const { open, paws, worker, command, commit, answer } = await runner();
  const health = await open();
  try {
    await health.tick();
    expect(worker.started).toHaveLength(1);
    expect(paws.asked).toEqual(["acme/app"]);
    const look = { answer: { found: "a_bug" }, commands: ["bun test"], commit };
    answer(worker.started[0]!, look);
    await health.tick();
    expect(paws.posted).toEqual([
      expect.objectContaining({ commandId: command.id, stopReason: "end_turn", look }),
    ]);
    expect(health.status().active).toBeNull();
  } finally {
    await health.stop();
  }
});

test("a look whose commit left main tells Paws why, without starting an agent", async () => {
  const { open, paws, worker } = await runner({ commit: "f".repeat(40) });
  const health = await open();
  try {
    await health.tick();
    await health.tick();
    expect(worker.started).toEqual([]);
    expect(paws.posted[0]?.errorMessage).toBe("The commit fffffff isn't on main any more.");
  } finally {
    await health.stop();
  }
});

test("a look whose agent dies without a result tells Paws", async () => {
  const { open, paws, worker } = await runner();
  const health = await open();
  try {
    await health.tick();
    worker.alive = false;
    await health.tick();
    await health.tick();
    expect(paws.posted).toEqual([
      expect.objectContaining({ errorMessage: "The agent stopped without a result." }),
    ]);
  } finally {
    await health.stop();
  }
});

test("a runner restart ends a look, and Paws hears it once", async () => {
  const { open, paws, worker } = await runner();
  const before = await open();
  await before.tick();
  await before.stop();
  expect(worker.stopped).toEqual(worker.started);
  const after = await open();
  try {
    await after.tick();
    await after.tick();
    expect(worker.started).toHaveLength(1);
    expect(paws.posted).toEqual([
      expect.objectContaining({ errorMessage: "The runner restarted while the agent worked." }),
    ]);
  } finally {
    await after.stop();
  }
});

test("a stopped look ends its agent and posts nothing", async () => {
  const { open, paws, worker, commit, answer } = await runner();
  const health = await open();
  try {
    await health.tick();
    paws.answer = () => Promise.reject(new RunnerRequestError(409));
    answer(worker.started[0]!, { answer: { found: "a_bug" }, commands: [], commit });
    await health.tick();
    await health.tick();
    expect(worker.stopped).toContain(worker.started[0]!);
    expect(paws.posted).toEqual([]);
    expect(health.status().active).toBeNull();
  } finally {
    await health.stop();
  }
});

test("a look goes on while Paws is away, and its answer still counts", async () => {
  const { open, paws, worker, commit, answer } = await runner();
  const health = await open();
  try {
    await health.tick();
    paws.answer = () => Promise.reject(new Error("connect ECONNREFUSED"));
    await health.tick();
    expect(worker.stopped).toEqual([]);
    answer(worker.started[0]!, { answer: { found: "a_bug" }, commands: [], commit });
    await health.tick();
    paws.answer = () => Promise.resolve();
    await health.tick();
    expect(paws.posted).toEqual([
      expect.objectContaining({ look: { answer: { found: "a_bug" }, commands: [], commit } }),
    ]);
  } finally {
    await health.stop();
  }
});
