import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { FakeClock, OUT_OF_MEMORY_REASON, RunnerCapacityWait } from "../src/core";
import { JobLoop, OutboxDispatcher, listJobs, listWorkItems, syncSteps, type Db } from "../src/db";
import { eq } from "drizzle-orm";
import { createFakeGitHub } from "../src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { signRunnerCommand } from "../src/runner-protocol";
import { generateKeyPairSync } from "node:crypto";
import {
  cloneRunnerPg,
  emptyReview,
  githubClient,
  repoLayout,
  stateOfPg,
  tickWithRestartsPg,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

const OOM_MESSAGE =
  "The runner stopped this run: the runner ran out of memory during phase mise (7.8 GB on this runner).";

const { privateKey: githubPrivateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const GB = 1024 ** 3;

type ChecksOutcome = "oom" | "pass" | "busy";

async function seedRunners(
  db: Db,
  runners: Array<{ id: string; name: string; memoryGb: number; status?: string; online?: boolean }>,
) {
  const now = Date.now();
  await db.transaction(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({
          id: "ws-1",
          linearOrganizationId: "org-1",
          name: "Workspace",
          createdAt: now,
        })
        .onConflictDoNothing(),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values({
          id: "user-1",
          linearUserId: "lin-user-1",
          name: "Alice",
          email: "alice@example.com",
        })
        .onConflictDoNothing(),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceMember)
        .values({
          workspaceId: "ws-1",
          userId: "user-1",
          role: "owner",
          source: "linear",
          active: 1,
          checkedAt: now,
        })
        .onConflictDoNothing(),
    );
    for (const runner of runners) {
      yield* q.exec(
        q.orm.insert(q.t.runner).values({
          id: runner.id,
          workspaceId: "ws-1",
          ownerUserId: "user-1",
          name: runner.name,
          status: runner.status ?? "active",
          lastSeenAt: runner.online === false ? now - 60 * 60_000 : now,
          createdAt: now,
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.runnerHostStatus).values({
          runnerId: runner.id,
          memoryTotalBytes: runner.memoryGb * GB,
          cpuCount: 4,
          reportedAt: now,
        }),
      );
    }
  });
}

async function runCloseoutScenario(input: {
  runners: Array<{ id: string; name: string; memoryGb: number; status?: string; online?: boolean }>;
  outcomes: readonly ChecksOutcome[];
  /** Optional preview override to simulate runner-placement eligibility rejections. */
  previewCandidates?: readonly string[];
  /** When true, record each check command + result in Postgres like runner-backend does. */
  recordCheckResults?: boolean;
}) {
  const layout = await repoLayout("paws-closeout-oom-");
  const { db, close } = await tempStore();
  await seedRunners(db, input.runners);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-42",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const clock = new FakeClock(Date.now());
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const journalLines: string[] = [];
  const checkCalls: Array<{ runnerId: string; largerThan: string | undefined }> = [];
  const { privateKey } = generateKeyPairSync("ed25519");
  let sequence = 0;
  let checkIndex = 0;
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const smallRunnerId = input.runners[0]!.id;
  const largeRunnerId = input.runners[1]?.id;

  const github = createFakeGitHub();
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    tracker,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ ...repository, remoteUrl: layout.bare }],
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: githubPrivateKey as string,
      client: githubClient(layout.bare, github),
    }),
    retryBaseMs: 10,
    journal: (line) => journalLines.push(line),
    ...(input.previewCandidates !== undefined
      ? {
          intakePlacement: {
            previewSteps: (_q, request) =>
              syncSteps(() =>
                input
                  .previewCandidates!.filter(
                    (id) =>
                      id !== request.handedOverFrom && !request.excludeRunnerIds?.includes(id),
                  )
                  .map((id) => ({ id, workspaceId: "ws-1" })),
              ),
          },
        }
      : {}),
    remoteExecution: {
      agentForSession() {
        throw new Error("This fixture does not request a routing helper");
      },
      agentForItem() {
        return cloneRunnerPg(
          repository,
          async (options: RunAgentOptions): Promise<RunAgentResult> => {
            if (!options.checksCommand) return runAgent(options);
            const outcome = input.outcomes[checkIndex++] ?? "pass";
            const assignedRunner = options.checksLargerThanRunnerId
              ? (largeRunnerId ?? smallRunnerId)
              : smallRunnerId;
            checkCalls.push({
              runnerId: assignedRunner,
              largerThan: options.checksLargerThanRunnerId,
            });
            if (outcome === "busy") {
              throw new RunnerCapacityWait([assignedRunner]);
            }
            const item = (await listWorkItems(db))[0]!;
            const runId = item.currentRunId!;
            await options.testLane?.({
              runId,
              runnerId: assignedRunner,
              runner: assignedRunner,
              hold: async () => {},
            });
            const result: RunAgentResult =
              outcome === "oom"
                ? {
                    role: "implementer",
                    stopReason: "error",
                    errorMessage: OOM_MESSAGE,
                    failureReason: OUT_OF_MEMORY_REASON,
                    cancelled: false,
                    timedOut: false,
                    authRequired: false,
                    agentExited: true,
                  }
                : await (async () => {
                    const session = createCloseoutSession(options.worktreePath, {
                      policy: async () => workspacePolicyFiles(options.worktreePath),
                    });
                    const listed = JSON.parse(await session.report()) as { pending: string[] };
                    for (const id of listed.pending) await session.run(id);
                    return {
                      role: "implementer",
                      stopReason: "end_turn",
                      timedOut: false,
                      cancelled: false,
                      authRequired: false,
                      agentExited: true,
                      closeoutReport: await session.report({ probes: true }),
                    };
                  })();
            if (input.recordCheckResults) {
              const now = clock.now();
              const commandId = `cmd-check-${checkIndex}`;
              const generation = checkIndex;
              const checkedHead = Bun.spawnSync([
                "/usr/bin/git",
                "-C",
                options.worktreePath,
                "rev-parse",
                "HEAD",
              ])
                .stdout.toString()
                .trim();
              const envelope = signRunnerCommand({
                keyId: "test-key",
                privateKey,
                command: {
                  id: commandId,
                  runnerId: assignedRunner,
                  workspaceId: "ws-1",
                  issuedAt: now,
                  expiresAt: now + 60_000,
                  type: "checks",
                  runId,
                  itemId: item.id,
                  generation,
                  repository: {
                    owner: repository.owner,
                    repo: repository.repo,
                    remoteUrl: "https://github.com/pmdroid/paws-demo.git",
                    baseSha: checkedHead,
                  },
                  closeoutRulesFirst: true,
                  rulecheckMode: "shadow",
                },
              });
              await db.transaction(function* (q) {
                yield* q.exec(
                  q.orm.insert(q.t.runnerCommand).values({
                    id: commandId,
                    runnerId: assignedRunner,
                    runId,
                    generation,
                    kind: "check",
                    envelope,
                    expiresAt: now + 60_000,
                  }),
                );
                yield* q.exec(
                  q.orm
                    .insert(q.t.runnerWork)
                    .values({
                      runId,
                      runnerId: assignedRunner,
                      workspaceId: "ws-1",
                      generation,
                      runnerFence: 0,
                      commandId,
                      leaseUntil: now + 60_000,
                      endedAt: now,
                    })
                    .onConflictDoUpdate({
                      target: q.t.runnerWork.runId,
                      set: {
                        runnerId: assignedRunner,
                        generation,
                        commandId,
                        endedAt: now,
                      },
                    }),
                );
                yield* q.exec(
                  q.orm.insert(q.t.runnerResult).values({
                    runId,
                    generation,
                    commandId,
                    payload: {
                      executionId: `exec-${checkIndex}`,
                      commandId,
                      role: "implementer",
                      stopReason: result.stopReason,
                      timedOut: false,
                      cancelled: false,
                      authRequired: false,
                      agentExited: true,
                      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
                      ...(result.failureReason ? { failureReason: result.failureReason } : {}),
                    },
                    receivedAt: now,
                  }),
                );
              });
            }
            return result;
          },
          db,
        );
      },
    },
    launch(launchInput) {
      sequence += 1;
      const script = path.join(layout.root, `closeout-oom-${sequence}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model: launchInput.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps:
            launchInput.purpose === "review"
              ? emptyReview().steps
              : [
                  writeOk(runnerCheckout(layout.pawsRoot, launchInput.itemId)),
                  { type: "end", stopReason: "end_turn" },
                ],
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
    },
  });

  try {
    await orchestrator.onLinearEvent(createdEvent());
    await waitFor(
      async () => {
        await orchestrator.reconcileExecution();
        const job = await tickWithRestartsPg(jobs, orchestrator, db);
        if (job === null) {
          const pending = (await listJobs(db))
            .filter((entry) => entry.status === "pending")
            .sort((a, b) => a.runAt - b.runAt)[0];
          if (pending && pending.runAt > clock.now()) {
            clock.advance(pending.runAt - clock.now());
            await db.transaction(function* (q) {
              for (const r of input.runners)
                if (r.online !== false)
                  yield* q.exec(
                    q.orm
                      .update(q.t.runner)
                      .set({ lastSeenAt: clock.now() })
                      .where(eq(q.t.runner.id, r.id)),
                  );
            });
          }
          await outbox.tick();
        }
        const state = await stateOfPg(db, "ENG-42");
        return (
          state !== null &&
          ["accepted", "completed", "merged", "awaiting_input", "failed", "pr_open"].includes(state)
        );
      },
      {
        timeoutMs: 15_000,
        what: "ENG-42 to reach a terminal or awaiting_input state",
        observe: async () => ({
          state: await stateOfPg(db, "ENG-42"),
          checkCalls,
          progress: tracker.progress.map((u) => `${u.kind}: ${u.body}`),
          journal: journalLines.slice(-10),
        }),
      },
    );
    for (let index = 0; index < 20; index++) {
      const claimed = await outbox.tick();
      await outbox.idle();
      if (claimed.length === 0) break;
    }
    const item = (await listWorkItems(db))[0]!;
    const openQuestion = await findOpenQuestion(db, item.sessionKey!);
    return {
      state: await stateOfPg(db, "ENG-42"),
      checkCalls,
      journal: journalLines,
      questions: tracker.questions,
      openQuestion,
      detail: JSON.stringify(tracker.progress.map((update) => `${update.kind}: ${update.body}`)),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

function createdEvent(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:issue",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "issue",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}

test("first Closeout OOM retries automatically on a larger runner and succeeds without asking a person", async () => {
  const result = await runCloseoutScenario({
    runners: [
      { id: "runner-upcloud", name: "upcloud", memoryGb: 8 },
      { id: "runner-big", name: "bigbox", memoryGb: 32 },
    ],
    outcomes: ["oom", "pass"],
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.questions, result.detail).toEqual([]);
  expect(result.openQuestion, result.detail).toBeNull();
  expect(result.checkCalls).toEqual([
    { runnerId: "runner-upcloud", largerThan: undefined },
    { runnerId: "runner-big", largerThan: "runner-upcloud" },
  ]);
  expect(result.journal.filter((line) => line.startsWith("closeout oom auto-retry"))).toEqual([
    expect.stringMatching(/^closeout oom auto-retry item=\S+ run=\S+ runner=runner-upcloud$/),
  ]);
}, 90_000);

test("second Closeout OOM falls back cleanly to asking for help without looping", async () => {
  const result = await runCloseoutScenario({
    runners: [
      { id: "runner-upcloud", name: "upcloud", memoryGb: 8 },
      { id: "runner-big", name: "bigbox", memoryGb: 32 },
    ],
    outcomes: ["oom", "oom"],
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.checkCalls).toEqual([
    { runnerId: "runner-upcloud", largerThan: undefined },
    { runnerId: "runner-big", largerThan: "runner-upcloud" },
  ]);
  expect(result.openQuestion?.reason).toBe("blocked_check");
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]!.options).toEqual(["Retry Closeout"]);
}, 90_000);

test("Closeout OOM with no larger runner asks for help immediately without retrying", async () => {
  const result = await runCloseoutScenario({
    runners: [
      { id: "runner-upcloud", name: "upcloud", memoryGb: 8 },
      { id: "runner-peer", name: "peer", memoryGb: 8 },
    ],
    outcomes: ["oom"],
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.checkCalls).toEqual([{ runnerId: "runner-upcloud", largerThan: undefined }]);
  expect(result.openQuestion?.reason).toBe("blocked_check");
  expect(result.questions, result.detail).toHaveLength(1);
}, 90_000);

test("Closeout OOM when the only larger runner is ineligible asks for help without retrying", async () => {
  const result = await runCloseoutScenario({
    runners: [
      { id: "runner-upcloud", name: "upcloud", memoryGb: 8 },
      { id: "runner-big", name: "bigbox", memoryGb: 32 },
    ],
    outcomes: ["oom"],
    previewCandidates: ["runner-upcloud"],
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.checkCalls).toEqual([{ runnerId: "runner-upcloud", largerThan: undefined }]);
  expect(result.openQuestion?.reason).toBe("blocked_check");
  expect(result.questions, result.detail).toHaveLength(1);
}, 90_000);

test("Closeout OOM waking from RunnerCapacityWait on a busy larger runner retries on the larger runner without re-running on the small runner", async () => {
  const result = await runCloseoutScenario({
    runners: [
      { id: "runner-upcloud", name: "upcloud", memoryGb: 8 },
      { id: "runner-big", name: "bigbox", memoryGb: 32 },
    ],
    outcomes: ["oom", "busy", "pass"],
    recordCheckResults: true,
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.questions, result.detail).toEqual([]);
  expect(result.checkCalls).toEqual([
    { runnerId: "runner-upcloud", largerThan: undefined },
    { runnerId: "runner-big", largerThan: "runner-upcloud" },
    { runnerId: "runner-big", largerThan: "runner-upcloud" },
  ]);
}, 90_000);
