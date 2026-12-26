import { getWorkItemSteps, sessionActivitySteps } from "../../src/db";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const draft = {
  title: "Count widgets per shelf",
  problem: "Shelf counts are missing.",
  evidence: "widgets.txt has no per-shelf totals.",
  change: ["decided: Write one total per shelf."],
  hardCases: "Include empty shelves.",
  acceptance: ["widgets.txt lists each shelf total."],
  leaveAlone: "Aisle counts.",
  sizeBudget: 100,
  blockedBy: [],
};
const plan = `Two steps: count, then report.\n\n\`\`\`json\n${JSON.stringify({
  subIssues: [draft, { ...draft, title: "Report empty shelves", blockedBy: [0] }],
})}\n\`\`\``;

export default {
  covers: [
    "src/work-start/**",
    "src/loop/orchestrator.ts",
    "src/loop/plan-proposal.ts",
    "src/db/tasks.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Work started in Paws with no issue, saved as a plan, runs one read-only plan turn on the connected repository. The plan is the response on its Paws session, nothing is filed and no pull request opens. A plan with no repository gets a prompt that mentions neither a repository nor Closeout.",
  linearTaskModes: true,
  agent(input) {
    if (input.purpose !== "plan") return [];
    return [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: plan } },
      },
    ];
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-plan",
        title: "Plan shelf counts",
        brief: "Plan how to add per-shelf widget counts.",
        repository: "acme/widgets",
        mode: "plan",
      }),
    );
    proof.expect("the work starts on the connected repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor("the plan settles", async () =>
      ["completed", "failed", "manual", "cancelled", "awaiting_input"].includes(
        (await state()) ?? "",
      ),
    );
    const item = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    proof.expect("the plan completed the work", item.state === "completed", {
      state: item.state,
    });
    const launches = proof.launches.filter((launch) => launch.purpose === "plan");
    proof.expect(
      "one plan turn ran, told that nothing is filed from it",
      launches.length === 1 &&
        launches[0]!.prompt.includes("nothing is filed from it") &&
        !launches[0]!.prompt.includes("Linear issue"),
      launches.map((launch) => launch.prompt.slice(0, 300)),
    );
    const activity = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId, sessionIds: [item.sessionId] }),
    );
    const response = activity.filter((entry) => entry.kind === "response");
    proof.expect(
      "the Paws session shows the plan, in order, as its response",
      response.length === 1 &&
        response[0]!.body.startsWith(`Proposed plan for ${item.key}:`) &&
        response[0]!.body.includes("**1. Count widgets per shelf**") &&
        response[0]!.body.includes("**2. Report empty shelves**") &&
        response[0]!.body.includes("Blocked by 1.") &&
        !response[0]!.body.includes("```"),
      activity,
    );
    const open = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-open-plan",
        title: "Plan the summer fair",
        brief: "Plan the work for a summer fair with ten stalls.",
        mode: "plan",
      }),
    );
    proof.expect("a plan starts with no repository", open.ok, open);
    if (!open.ok) return;
    const openState = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, open.item.id)))?.state;
    await proof.dispatch();
    await proof.waitFor(
      "the plan with no repository completes",
      async () => (await openState()) === "completed",
    );
    const openLaunch = proof.launches.find(
      (launch) => launch.purpose === "plan" && launch.prompt.includes("summer fair"),
    );
    proof.expect(
      "its prompt mentions neither a repository nor Closeout",
      openLaunch !== undefined && !/repository|closeout/i.test(openLaunch.prompt),
      openLaunch?.prompt,
    );
    proof.expect("no pull request opened", proof.github.opened.length === 0, proof.github.opened);
    await proof.flushLinear();
    proof.expect(
      "no question was asked and nothing was posted to Linear",
      proof.linear.questions.length === 0 && proof.linear.progress.length === 0,
      { progress: proof.linear.progress, questions: proof.linear.questions },
    );
  },
} satisfies Proof;
