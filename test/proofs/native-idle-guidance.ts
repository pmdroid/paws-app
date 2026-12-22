import { getWorkItemSteps, listWorkItemEventRows, sessionActivitySteps } from "../../src/db";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof, ProofContext } from "./harness";

const delivered: { itemId: string; body: string }[] = [];
let activeProof: ProofContext | null = null;
let deliveredOutsideRunning: string | null = null;

export default {
  covers: [
    "src/session-controls/**",
    "src/db/session-messages.ts",
    "src/db/schema-pg/session-messages.ts",
    "src/loop/orchestrator.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Guidance written on work with no issue while it is queued survives a restart, waits until its native agent is available, and reaches it once in order without resuming or answering anything.",
  linearTaskModes: true,
  remoteFollowUp: async (itemId, body) => {
    delivered.push({ itemId, body });
    const item = activeProof
      ? await activeProof.store.run((q) => getWorkItemSteps(q, itemId))
      : null;
    if (item?.state !== "running") deliveredOutsideRunning = item?.state ?? "missing";
    return true;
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
    await seedStandaloneWorkspace(proof);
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
