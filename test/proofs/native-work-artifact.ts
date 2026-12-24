import { getWorkItemSteps, sessionActivitySteps } from "../../src/db";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const DELIVERABLE = "shelves.csv\n\n```csv\nshelf,widgets\nA,12\n```";

export default {
  covers: [
    "src/work-start/**",
    "src/loop/orchestrator.ts",
    "src/db/tasks.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Work started in Paws with no issue, saved as an artifact, runs one artifact turn. The Paws session can't host files, so the deliverable is written out in its response, and no pull request opens.",
  linearTaskModes: true,
  agent(input) {
    if (input.purpose !== "artifact") return [];
    return [
      {
        type: "update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: DELIVERABLE },
        },
      },
    ];
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-artifact",
        title: "Export shelf counts",
        brief: "Write the shelf counts as a CSV file.",
        mode: "artifact",
      }),
    );
    proof.expect("the work starts with no repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor("the artifact settles", async () =>
      ["completed", "failed", "manual", "cancelled", "awaiting_input"].includes(
        (await state()) ?? "",
      ),
    );
    const item = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    proof.expect("the artifact completed the work", item.state === "completed", {
      state: item.state,
    });
    const launch = proof.launches.find((entry) => entry.purpose === "artifact");
    proof.expect(
      "the artifact turn was told to write the deliverable in its final message",
      launch?.prompt.includes("put the complete deliverable in your final message") === true &&
        !launch.prompt.includes("publish_artifact"),
      launch?.prompt.slice(0, 400),
    );
    const activity = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId, sessionIds: [item.sessionId] }),
    );
    const responses = activity.filter((entry) => entry.kind === "response");
    proof.expect(
      "the Paws session shows the deliverable as its response",
      responses.length === 1 && responses[0]!.body.includes("shelf,widgets"),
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
