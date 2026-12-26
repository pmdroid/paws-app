import { eq } from "drizzle-orm";
import { getPlanProposal, listWorkItems } from "../../src/db";
import { subIssueDescription } from "../../src/linear";
import { findOpenQuestion } from "../../src/questions";
import { ACME, type Proof } from "./harness";

const first = {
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
const second = { ...first, title: "Report empty shelves", blockedBy: [0] };
const invalid = { ...second, hardCases: undefined };
const problem = "Sub-issue 2: hardCases must be non-empty text.";
let plans = 0;

export default {
  covers: [
    "src/loop/plan-proposal.ts",
    "src/loop/plan-steps.ts",
    "src/loop/question-effects.ts",
    "src/loop/orchestrator.ts",
    "src/follow-ups/save.ts",
  ],
  summary:
    "Paws asks the agent to fix an invalid plan once per turn and replies with the stored steps when the approver has no Paws account.",
  linearTaskModes: true,
  intakeHelper: async ({ purpose }) => (purpose === "classify" ? { mode: "plan" } : null),
  agent(input) {
    if (input.purpose !== "plan") return [];
    const body = JSON.stringify({
      subIssues: [first, [2, 5].includes(++plans) ? second : invalid],
    });
    return [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } },
      },
    ];
  },
  async run(proof) {
    plans = 0;
    const open = () => findOpenQuestion(proof.store, ACME.sessionId);
    const prompts = () => proof.launches.filter(({ purpose }) => purpose === "plan");
    await proof.delegate();
    const settled = () =>
      proof.itemState().then((state) => state === "awaiting_input" || state === "failed");
    await proof.waitFor("the first plan settles", settled);
    const proposal = await open();
    const retryPrompt = prompts()[1]?.prompt;
    proof.expect(
      "one restart names sub-issue 2",
      prompts().length === 2 && !!retryPrompt?.includes(problem),
      retryPrompt?.includes(problem),
    );
    proof.expect(
      "the corrected plan offers Create",
      proposal?.options?.includes("Create 2 steps in Paws") === true,
      proposal?.body,
    );
    if (proposal?.kind !== "plan-approval") return;
    const draft = (await getPlanProposal(proof.store, proposal.id))?.drafts[1];
    const headings = draft && subIssueDescription(draft).match(/^## .+$/gm);
    proof.expect(
      "the Linear description for the corrected draft contains all six headings",
      JSON.stringify(headings) ===
        JSON.stringify([
          "## Problem",
          "## Evidence",
          "## Change",
          "## Hard cases",
          "## Leave alone",
          "## Acceptance criteria",
        ]),
      headings,
    );

    const change = "Edit the empty shelf report.";
    await proof.answerInLinear(change);
    await proof.waitFor("Paws asks after the edited plan fails twice", settled);
    const clarification = await open();
    const editRetry = prompts()[3]?.prompt;
    proof.expect(
      "the edit gets one restart with its original instructions, then asks the person",
      prompts().length === 4 &&
        !!editRetry?.includes(problem) &&
        editRetry.includes(change) &&
        clarification?.kind === "clarification" &&
        clarification.body.includes(problem),
      { planTurns: prompts().length, question: clarification?.body },
    );
    if (clarification?.kind !== "clarification") return;
    await proof.answerInLinear("Include empty shelves in the second sub-issue.");
    await proof.waitFor("the new proposal awaits approval", settled);
    const approval = await open();
    if (approval?.kind !== "plan-approval") throw new Error("Expected another plan proposal");
    const legacy = {
      title: "Count shelves",
      description: "Legacy scope.",
      acceptanceCriteria: ["Count every shelf."],
      blockedBy: [],
    };
    await proof.store.run((q) =>
      q.exec(
        q.orm
          .update(q.t.planProposal)
          .set({ drafts: [legacy] })
          .where(eq(q.t.planProposal.questionId, approval.id)),
      ),
    );
    await proof.restart();
    await proof.answerInLinear("Create");
    const reply = () =>
      proof.linear.progress.find(
        ({ kind, body, sessionId }) =>
          sessionId === ACME.sessionId && kind === "response" && body.includes(legacy.title),
      );
    await proof.waitFor("the original session receives the recovered draft", () => !!reply());
    const body = reply()?.body;
    const work = await listWorkItems(proof.store);
    proof.expect(
      "Create replies with the recovered draft when no member can take the work",
      body?.includes("No workspace member") === true &&
        body.includes(legacy.description) &&
        body.includes(legacy.acceptanceCriteria[0]!) &&
        work.length === 1 &&
        work[0]?.state === "completed",
      { body, items: work.map((item) => item.key) },
    );
    proof.expect(
      "the answer creates no issue, project or child session in Linear",
      !proof.linear.subIssueRequests.length &&
        !proof.linear.planProjectRequests.length &&
        !proof.linear.issueSessions.length,
      proof.linear.subIssueRequests.length,
    );
  },
} satisfies Proof;
