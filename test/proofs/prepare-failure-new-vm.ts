import { runAgent } from "../../src/acp";
import { applyWorkItemEvent, getRun, latestItemIssueVmSteps, listWorkItems } from "../../src/db";
import { RemotePreparationTimeout } from "../../src/runner-backend";
import { cloneRunnerPg } from "../e2e-harness";
import { insertTestVmSteps, placeTestVmSteps, seedTestAccounts } from "../issue-vm-place";
import { seedTestWorkspace } from "../start-work";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";

let brokenRunner: string | undefined;

export default {
  covers: ["src/issue-vm/replace.ts", "src/loop/orchestrator.ts"],
  summary:
    "Queued work whose agent can't be prepared on its issue VM gets one new VM, and its turn runs there without a question.",
  retryBaseMs: 10,
  files: { ".agents/skills/acme-review/SKILL.md": "Review the change.\n" },
  // Why: Paws prepares the agents before the turn only when a review needs to know their models.
  policy: `specVersion: "0.1"
retry: { maxFailedAttemptsPerItem: 3, scope: task }
items:
  - id: independent-review
    kind: review
    gate: beforePR
    skill: .agents/skills/acme-review/SKILL.md
    failOn: P1
    independence: { differentSession: true, differentModel: true }
`,
  runnerSetup: () => ({ issueVm: placeTestVmSteps }),
  remoteExecution: (db) => ({
    dispatchOnAssignment: true,
    agentForItem: () =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (input) => {
          if (input.prepareOnly) {
            const [item] = await listWorkItems(db);
            const runnerId = (await db.run((q) => latestItemIssueVmSteps(q, item!.id)))!.runnerId!;
            brokenRunner ??= runnerId;
            if (runnerId === brokenRunner) throw new RemotePreparationTimeout(runnerId);
          } else {
            const run = await getRun(db, input.runId);
            await applyWorkItemEvent(db, run!.itemId, "dispatched");
          }
          return runAgent(input);
        },
        db,
      ),
  }),
  agent: widgetAgent,
  async run(proof) {
    await seedTestWorkspace(proof.store);
    await seedTestAccounts(proof.store);
    const item = await proof.start();
    await proof.store.transaction((q) => insertTestVmSteps(q, item.id));
    await proof.waitFor(
      "the turn ends or the item stops",
      async () =>
        ["failed", "cancelled", "awaiting_input"].includes((await proof.itemState()) ?? "") ||
        (await proof.transitions()).some((row) => row.event === "turn_ended"),
      120_000,
    );
    const transitions = (await proof.transitions()).map((row) => row.event);
    proof.expect(
      "the work stays queued until the new VM takes it, and its turn ends without a question",
      transitions.join().startsWith("work_started,dispatched,turn_ended") &&
        (await proof.questions()).length === 0,
      transitions,
    );
    const made = await proof.store.run((q) =>
      q.all(
        q.orm
          .select({ state: q.t.issueVm.state })
          .from(q.t.issueVm)
          .orderBy(q.t.issueVm.createdAt, q.t.issueVm.id),
      ),
    );
    proof.expect(
      "the first VM is gone and one new VM took its place",
      made.length === 2 && made[0]!.state === "deleted" && made[1]!.state === "awake",
      made,
    );
  },
} satisfies Proof;
