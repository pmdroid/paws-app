import { acceptedBundles } from "./run-bundle-fake";
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readRunnerJob } from "../src/runner-execution";
import { openRunnerRuntime } from "../src/runner-runtime";
import { RunnerRequestError } from "../src/runner-daemon";
import {
  isLeasedRunnerCommand,
  RUNNER_LEASE_MS,
  RunnerCommandSchema,
  type RunnerCommand,
  type RunnerResult,
} from "../src/runner-protocol";
import { waitFor } from "./wait-for";

test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "a queued checks command takes an available slot while another execution waits for an answer",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-runtime-delivery-"));
    let now = Date.now();
    const startedAt = now;
    const spool = {
      root: join(root, "spool"),
      runnerUid: process.getuid!(),
      agentGid: process.getgid!(),
    };
    const results = {
      root: join(root, "results"),
      agentUid: process.getuid!(),
      resultsGid: process.getgid!(),
    };
    for (const directory of [spool.root, results.root]) {
      mkdirSync(directory);
      chmodSync(directory, directory === results.root ? 0o770 : 0o750);
    }
    const task = (runId: string): RunnerCommand => ({
      id: `command-${runId}`,
      type: "task",
      runnerId: "runner",
      workspaceId: "workspace",
      runId,
      itemId: `item-${runId}`,
      generation: 1,
      sessionId: `session-${runId}`,
      sessionGeneration: 1,
      taskModeGeneration: 1,
      purpose: "answer",
      issuedAt: now,
      expiresAt: now + 600_000,
      profile: { agent: "claude", model: null },
      prompt: "signed prompt",
    });
    const paired = {
      phase: "paired" as const,
      runnerId: "runner",
      workspaceId: "workspace",
      fingerprint: "fixture",
      expiresAt: now + 3_600_000,
    };
    const source = join(root, "source");
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "-b", "main", source);
    git(
      "-C",
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    const checks: RunnerCommand = {
      id: "command-run-b",
      type: "checks",
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run-b",
      itemId: "item-checks",
      generation: 1,
      issuedAt: now,
      expiresAt: now + 600_000,
      repository: {
        owner: "fixture",
        repo: "repository",
        remoteUrl: "https://github.com/fixture/repository.git",
        baseSha: git("-C", source, "rev-parse", "HEAD"),
      },
      closeoutRulesFirst: true,
      rulecheckMode: "shadow",
    };
    let pending: RunnerCommand[] = [task("run-a"), checks];
    let limit = 1;
    const closeoutReport = '{"required":[],"pending":[],"blocked":null}';
    const checksReported: number[] = [];
    const progress = {
      type: "report",
      head: checks.repository.baseSha,
      maxAttempts: null,
      checks: [],
      blocked: null,
    };
    const reportedProgress: unknown[] = [];
    const executions = new Map<string, string>();
    const held = Promise.withResolvers<{ answers: [] }>();
    const answered: string[] = [];
    const acknowledged: string[] = [];
    const stopped: string[] = [];
    const discarded: string[] = [];
    const posted: { runId: string; result: RunnerResult }[] = [];
    const runtime = await openRunnerRuntime({
      root,
      spool,
      results,
      concurrency: () => limit,
      now: () => now,
      monotonic: () => now - startedAt,
      deliveryWaitMs: 20,
      networkGit: async (input) => {
        git("clone", "--mirror", source, input.dest!);
      },
      repositoryRoot: join(root, "repositories"),
      home: root,
      broker: {
        async start(id) {
          const command = readRunnerJob(spool, id).command;
          if (command.type !== "task" && command.type !== "checks")
            throw new Error("Unexpected command");
          executions.set(command.runId, id);
          if (command.type === "checks")
            expect(existsSync(join(spool.root, id, "repository.bundle"))).toBe(true);
          else writeFileSync(join(spool.root, id, "repository-blobs.pack"), "blobs");
          const directory = join(results.root, id);
          mkdirSync(directory);
          chmodSync(directory, 0o750);
          for (const [name, body] of [
            [
              "events.jsonl",
              command.type === "checks"
                ? JSON.stringify({ type: "closeout", progress }) + "\n"
                : "",
            ],
            [
              command.type === "checks" ? "held-result.json" : "result.json",
              JSON.stringify({
                executionId: id,
                commandId: command.id,
                run: {
                  role: "implementer",
                  stopReason: "end_turn",
                  timedOut: false,
                  cancelled: false,
                  authRequired: false,
                  agentExited: true,
                  ...(command.type === "checks" ? { closeoutReport } : {}),
                },
              }),
            ],
          ] as const) {
            writeFileSync(join(directory, name), body);
            chmodSync(join(directory, name), 0o640);
          }
          return { alreadyAdmitted: false };
        },
        async stop(id) {
          stopped.push(id);
        },
        discard(id) {
          discarded.push(id);
        },
        alive: () => true,
      },
      daemon: {
        ...acceptedBundles(),
        status: () => paired,
        async heartbeat(_skills, _runtimes, _agents, live) {
          const named = live?.some(
            ({ runId, generation, renew }) =>
              runId === checks.runId && generation === checks.generation && renew !== false,
          );
          if (named) checksReported.push(now);
          return {
            leases: ["run-a", ...(named || pending.includes(checks) ? ["run-b"] : [])].map(
              (runId) => ({
                runId,
                generation: 1,
                expiresAt: now + RUNNER_LEASE_MS,
              }),
            ),
            fenced: [],
          };
        },
        async pollCommands() {
          return { commands: pending, rejected: [], deniedRepositories: [] };
        },
        pendingCommands: () => pending,
        async acknowledgeCommand(id) {
          acknowledged.push(id);
          pending = pending.filter((command) => command.id !== id);
        },
        async issueRunGrant() {
          return { token: "token", expiresAt: now + 60_000 };
        },
        async sendEvent(event) {
          if (event.runId === checks.runId) reportedProgress.push(event.event);
          return { duplicate: false };
        },
        async answers(runId) {
          answered.push(runId);
          if (runId === checks.runId) throw new RunnerRequestError(409);
          return held.promise;
        },
        async postResult(runId, _generation, result) {
          posted.push({ runId, result });
          return { duplicate: false };
        },
        async repositoryCredential(runId, _generation, access) {
          expect(runId).toBe("run-b");
          expect(access).toBe("read");
          return {
            token: "fixture",
            expiresAt: now + 60_000,
            remoteUrl: checks.repository.remoteUrl,
            branch: null,
          };
        },
        async renewCertificate() {
          return paired;
        },
        async uploadArtifact() {
          return { ok: true };
        },
        async uploadTranscript(runId, chunk) {
          if (runId === checks.runId) throw new RunnerRequestError(409);
          return { offset: chunk.offset, duplicate: false };
        },
        async finishTranscript(runId) {
          if (runId === checks.runId) throw new RunnerRequestError(409);
          return { uri: "transcript" };
        },
      },
    });
    try {
      const tickUntil = (done: () => boolean) =>
        waitFor(async () => {
          await runtime.tick();
          return done();
        });
      await tickUntil(() => answered.includes("run-a"));
      expect(acknowledged).toEqual(["command-run-a"]);
      expect(executions.has("run-b")).toBe(false);
      limit = 2;
      await tickUntil(() => executions.has("run-b"));
      for (let beat = 0; beat < 14; beat++) {
        now += RUNNER_LEASE_MS / 2;
        await runtime.tick();
        expect(runtime.holds()).toContain(checks.runId);
        expect(checksReported.at(-1)).toBe(now);
      }
      const directory = join(results.root, executions.get("run-b")!);
      renameSync(join(directory, "held-result.json"), join(directory, "result.json"));
      await tickUntil(() => posted.length > 0);
      expect(posted[0]?.result.closeoutReport).toBe(closeoutReport);
      expect(reportedProgress).toEqual([{ type: "closeout", progress }]);
      expect(posted.map((entry) => entry.runId)).toEqual(["run-b"]);
      expect(answered.filter((runId) => runId === "run-a")).toEqual(["run-a"]);
      await tickUntil(() => !existsSync(join(spool.root, executions.get("run-b")!)));
      expect(discarded).toEqual([executions.get("run-b")!]);
      expect(existsSync(join(spool.root, executions.get("run-a")!, "repository-blobs.pack"))).toBe(
        true,
      );
      pending = [
        {
          id: "cancel-a",
          type: "cancel",
          runId: "run-a",
          generation: 1,
          runnerId: "runner",
          workspaceId: "workspace",
          issuedAt: now,
          expiresAt: now + 60_000,
        },
      ];
      await tickUntil(() => acknowledged.includes("cancel-a"));
      expect(acknowledged).toContain("cancel-a");
      expect(stopped).toContain(executions.get("run-a")!);
      expect(answered.filter((runId) => runId === "run-a")).toEqual(["run-a"]);
      held.resolve({ answers: [] });
      await runtime.tick();
      expect(posted.map((entry) => entry.runId)).toEqual(["run-b"]);
      expect(posted[0]!.result.executionId).toBe(executions.get("run-b")!);
      expect(posted[0]!.result.closeoutReport).toBe(closeoutReport);
      expect(discarded).toEqual([executions.get("run-b")!, executions.get("run-a")!]);
    } finally {
      held.resolve({ answers: [] });
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("every leased command enters the runtime that reports active work in heartbeats", () => {
  for (const { shape } of RunnerCommandSchema.options) {
    expect(isLeasedRunnerCommand({ type: shape.type.value })).toBe(
      "runId" in shape && "generation" in shape && "itemId" in shape,
    );
  }
});

test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "a task command polls follow-ups while its agent runs",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-runtime-task-follow-up-"));
    const now = Date.now();
    const spool = {
      root: join(root, "spool"),
      runnerUid: process.getuid!(),
      agentGid: process.getgid!(),
    };
    const results = {
      root: join(root, "results"),
      agentUid: process.getuid!(),
      resultsGid: process.getgid!(),
    };
    for (const directory of [spool.root, results.root]) {
      mkdirSync(directory);
      chmodSync(directory, directory === results.root ? 0o770 : 0o750);
    }
    const command: Extract<RunnerCommand, { type: "task" }> = {
      id: "command-task",
      type: "task",
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run-task",
      itemId: "item-task",
      generation: 1,
      sessionId: "session-task",
      sessionGeneration: 1,
      taskModeGeneration: 1,
      purpose: "answer",
      issuedAt: now,
      expiresAt: now + 600_000,
      profile: { agent: "claude", model: null },
      prompt: "Explain the retry policy",
    };
    const paired = {
      phase: "paired" as const,
      runnerId: "runner",
      workspaceId: "workspace",
      fingerprint: "fixture",
      expiresAt: now + 3_600_000,
    };
    let pending: RunnerCommand[] = [command];
    const followUps: { runId: string; generation: number; after: number }[] = [];
    const errors: string[] = [];
    const runtime = await openRunnerRuntime({
      root,
      spool,
      results,
      repositoryRoot: join(root, "repositories"),
      home: root,
      onError: (error) => errors.push(error.message),
      broker: {
        async start(id) {
          const directory = join(results.root, id);
          mkdirSync(directory);
          chmodSync(directory, 0o750);
          writeFileSync(join(directory, "events.jsonl"), "");
          chmodSync(join(directory, "events.jsonl"), 0o640);
          return { alreadyAdmitted: false };
        },
        async stop() {},
        alive: () => true,
      },
      daemon: {
        ...acceptedBundles(),
        status: () => paired,
        async heartbeat() {
          return {
            leases: [{ runId: command.runId, generation: 1, expiresAt: now + 60_000 }],
            fenced: [],
          };
        },
        async pollCommands() {
          return { commands: pending, rejected: [], deniedRepositories: [] };
        },
        pendingCommands: () => pending,
        async acknowledgeCommand(id) {
          pending = pending.filter((entry) => entry.id !== id);
        },
        async issueRunGrant() {
          return { token: "token", expiresAt: now + 60_000 };
        },
        async sendEvent() {
          return { duplicate: false };
        },
        async answers() {
          return { answers: [] };
        },
        async followUps(runId, generation, after) {
          followUps.push({ runId, generation, after });
          return { followUps: [] };
        },
        async postResult() {
          return { duplicate: false };
        },
        async repositoryCredential() {
          throw new Error("Repository-free task");
        },
        async renewCertificate() {
          return paired;
        },
        async uploadArtifact() {
          return { ok: true };
        },
        async uploadTranscript(_runId, chunk) {
          return { offset: chunk.offset, duplicate: false };
        },
        async finishTranscript() {
          return { uri: "transcript" };
        },
      },
    });
    try {
      await waitFor(async () => {
        await runtime.tick();
        return followUps.length > 0;
      });
      expect(followUps[0]).toEqual({ runId: command.runId, generation: 1, after: 0 });
      expect(errors).toEqual([]);
    } finally {
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
