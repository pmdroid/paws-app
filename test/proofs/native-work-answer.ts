import { getTaskModeSteps, getWorkItemSteps, sessionActivitySteps } from "../../src/db";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const ANSWER = "Paws retries a failed check three times, then asks.";

export default {
  covers: [
    "src/work-start/**",
    "src/loop/orchestrator.ts",
    "src/db/tasks.ts",
    "src/db/session-activity.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Work started in Paws with no issue, saved as an answer, runs one answer turn. Its answer is the response on its Paws session, and no pull request opens.",
  linearTaskModes: true,
  agent(input) {
    if (input.purpose !== "answer") return [];
    return [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } },
      },
    ];
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-answer",
        title: "Explain the retry policy",
        brief: "How often does Paws retry a failed check?",
        mode: "answer",
      }),
    );
    proof.expect("the work starts with no repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor("the answer settles", async () =>
      ["completed", "failed", "manual", "cancelled", "awaiting_input"].includes(
        (await state()) ?? "",
      ),
    );
    const item = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    proof.expect("the answer completed the work", item.state === "completed", {
      state: item.state,
    });
    proof.expect(
      "the saved mode stayed answer",
      (await proof.store.run((q) => getTaskModeSteps(q, itemId))) === "answer",
    );
    const purposes = proof.launches.map((launch) => launch.purpose);
    proof.expect(
      "one answer turn ran, with no classification and no code turn",
      purposes.includes("answer") &&
        !purposes.includes("classify") &&
        !purposes.includes("implement"),
      purposes,
    );
    const activity = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId, sessionIds: [item.sessionId] }),
    );
    const responses = activity.filter((entry) => entry.kind === "response");
    proof.expect(
      "the Paws session shows the answer as its response",
      responses.length === 1 &&
        responses[0]!.body.includes(ANSWER) &&
        responses[0]!.sessionId === item.sessionId,
      activity,
    );
    proof.expect("no pull request opened", proof.github.opened.length === 0, proof.github.opened);
    await proof.flushLinear();
    proof.expect(
      "nothing was posted to Linear",
      proof.linear.progress.length === 0 && proof.linear.questions.length === 0,
      { progress: proof.linear.progress, questions: proof.linear.questions },
    );
  },
} satisfies Proof;
