import {
  getWorkItemSteps,
  listWorkItemEventRows,
  runnerFollowUpsAfterSteps,
  sessionActivitySteps,
  syncSteps,
} from "../../src/db";
import { TASK_FOLLOW_UPS_RUNNER_VERSION, type RunnerCommand } from "../../src/runner-protocol";
import { createRunnerResults } from "../../src/runner-results";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof, ProofContext } from "./harness";

const RUNNER_ID = "proof-native-runner";
const delivered: { itemId: string; body: string; key?: string }[] = [];
let activeProof: ProofContext | null = null;
let deliveredOutsideRunning: string | null = null;
let deliveredRun: { runId: string; generation: number } | null = null;

export default {
  covers: [
    "src/session-controls/**",
    "src/db/session-messages.ts",
    "src/db/schema-pg/session-messages.ts",
    "src/loop/orchestrator.ts",
    "src/runner-protocol/**",
    "src/runner-results/**",
    "src/runner-runtime/**",
    "src/runner-worker/**",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Guidance written on work with no issue while it is queued survives a restart, waits until its native task agent is available, and reaches it once in order without resuming or answering anything.",
  linearTaskModes: true,
  remoteFollowUp: async (itemId, body, key) => {
    const proof = activeProof;
    if (!proof) return false;
    const item = await proof.store.run((q) => getWorkItemSteps(q, itemId));
    if (item?.state !== "running") {
      deliveredOutsideRunning = item?.state ?? "missing";
      return false;
    }
    const runId = item.currentRunId;
    if (!runId) {
      deliveredOutsideRunning = "no run";
      return false;
    }
    await proof.store.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .insert(q.t.runnerWork)
          .values({
            runId,
            runnerId: RUNNER_ID,
            workspaceId: WORKSPACE,
            generation: 1,
            runnerFence: 0,
            commandId: `proof-command:${runId}`,
            leaseUntil: Date.now() + 600_000,
          })
          .onConflictDoNothing(),
      );
    });
    const command = {
      type: "task",
      id: `proof-command:${runId}`,
      runId,
      itemId,
      generation: 1,
    } as unknown as RunnerCommand;
    const work = {
      currentSteps: () => syncSteps(() => ({ command })),
    } as unknown as Parameters<typeof createRunnerResults>[0]["work"];
    const results = createRunnerResults({
      store: proof.store,
      work,
      now: () => Date.now(),
    });
    const ok = await results.deliverFollowUp(itemId, body, key);
    if (ok) {
      delivered.push({ itemId, body, ...(key === undefined ? {} : { key }) });
      deliveredRun = { runId, generation: 1 };
    }
    return ok;
  },
  agent() {
    return [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      },
    ];
  },
  async run(proof) {
    activeProof = proof;
    deliveredOutsideRunning = null;
    deliveredRun = null;
    await seedStandaloneWorkspace(proof);
    await proof.store.transaction(function* (q) {
      yield* q.exec(
        q.orm.insert(q.t.runner).values({
          id: RUNNER_ID,
          workspaceId: WORKSPACE,
          ownerUserId: ADMIN,
          name: "Proof native runner",
          status: "active",
          createdAt: 1,
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.runnerHostStatus).values({
          runnerId: RUNNER_ID,
          runnerVersion: TASK_FOLLOW_UPS_RUNNER_VERSION.join("."),
          reportedAt: 1,
        }),
      );
    });
    delivered.length = 0;
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-idle-guidance",
        title: "Explain the retry policy",
        brief: "How often does Paws retry a failed check?",
        mode: "answer",
      }),
    );
    proof.expect("the work starts queued with no repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    const principal = { workspaceId: WORKSPACE, userId: ADMIN };
    const send = (message: string, requestId: string) =>
      proof.sendSessionMessage({ itemId, message, requestId, principal });

    const a1 = await send("A", "r-a");
    const a2 = await send("A", "r-a");
    const b = await send("B", "r-b");
    proof.expect(
      "A twice with one request id and B are accepted as queued",
      a1.status === 202 &&
        a2.status === 202 &&
        b.status === 202 &&
        JSON.stringify(await a1.json()) === '{"ok":true,"queued":true}',
      { a1: a1.status, a2: a2.status, b: b.status },
    );
    proof.expect("nothing reached an agent while the work was queued", delivered.length === 0, [
      ...delivered,
    ]);

    await proof.restart();
    await proof.dispatch();
    const received = await proof.waitFor(
      "the agent receives A then B once",
      async () => delivered.length === 2,
      60_000,
    );
    proof.expect(
      "the restarted worker delivers A then B exactly once while the agent runs",
      received &&
        delivered.length === 2 &&
        delivered[0]!.body === "A" &&
        delivered[1]!.body === "B" &&
        deliveredOutsideRunning === null,
      { delivered: [...delivered], deliveredOutsideRunning },
    );
    const followUps = deliveredRun
      ? await proof.store.run((q) => runnerFollowUpsAfterSteps(q, deliveredRun!, 0))
      : [];
    proof.expect(
      "the runner holds A then B once each for the running task",
      JSON.stringify(followUps) ===
        JSON.stringify([
          { sequence: 1, body: "A" },
          { sequence: 2, body: "B" },
        ]),
      followUps,
    );
    const activities = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId, sessionIds: [] }),
    );
    const bodies = activities.map((entry) => entry.body);
    proof.expect(
      "the timeline records queued and delivered messages once each",
      bodies.filter((body) => body === "Ada queued a message: A").length === 1 &&
        bodies.filter((body) => body === "Ada queued a message: B").length === 1 &&
        bodies.filter((body) => body === "Ada sent a message: A").length === 1 &&
        bodies.filter((body) => body === "Ada sent a message: B").length === 1,
      bodies,
    );
    const events = await listWorkItemEventRows(proof.store, itemId);
    proof.expect(
      "no message resumed, answered or restarted the work",
      !events.some((row) => row.event === "answer_received" || row.event === "restart"),
      events.map((row) => [row.event, row.toState]),
    );
    proof.expect(
      "nothing went to Linear",
      proof.linear.progress.length === 0,
      proof.linear.progress,
    );
  },
} satisfies Proof;
