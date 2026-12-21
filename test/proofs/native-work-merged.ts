import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import { widgetAgent } from "./fixtures/widget-agent";
import { getWorkItemSteps, itemVisibleWith, workspaceSessionIdsSteps } from "../../src/db";
import { saveAndStartWorkSteps } from "../../src/work-start";
import type { Proof } from "./harness";

export default {
  covers: [
    "test/proofs/harness.ts",
    "src/work-start/**",
    "src/db/work-start.ts",
    "src/db/workspace.ts",
    "src/db/visible-items.ts",
    "src/db/workspace-scope.ts",
    "src/db/intake.ts",
    "src/db/readiness-inputs.ts",
    "src/db/item-dependencies.ts",
    "src/intake/readiness.ts",
    "test/fake-workspace.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "An admin of a workspace with no Linear organization, as a GitHub sign-in makes it, starts work in Paws on a connected repository. The scheduler admits it, and it is built, verified and merged, shown to the workspace's members, with nothing posted to Linear.",
  agent: widgetAgent,
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-merged",
        title: "Sort widgets by colour",
        brief: "Sort the widget list by colour.",
        repository: "acme/widgets",
        mode: "code",
      }),
    );
    proof.expect("the work starts on the connected repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    // The scheduler's pass that places queued work, as Paws runs it after a start.
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor(
      "the work started in Paws is merged",
      async () => ["merged", "failed", "manual", "cancelled"].includes((await state()) ?? ""),
      120_000,
    );
    const item = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    proof.expect("the work started in Paws merged", item.state === "merged", {
      state: item.state,
    });
    proof.expect(
      "it has a Paws key and no Linear issue or session",
      item.linearIssueId === null && item.sessionKey === null,
      { key: item.key, linearIssueId: item.linearIssueId, sessionKey: item.sessionKey },
    );
    const visible = await proof.store.run((q) => workspaceSessionIdsSteps(q, WORKSPACE, ADMIN, ""));
    proof.expect(
      "the dashboard shows the work to a member of its workspace",
      itemVisibleWith(item, visible),
      { visible },
    );
    await proof.flushLinear();
    proof.expect("nothing was posted to Linear", proof.linear.questions.length === 0, {
      questions: proof.linear.questions,
    });
  },
} satisfies Proof;
