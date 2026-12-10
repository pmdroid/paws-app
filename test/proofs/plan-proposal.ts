import { eq } from "drizzle-orm";
import { getPlanProposal } from "../../src/db";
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
  covers: ["src/loop/plan-proposal.ts", "src/loop/orchestrator.ts"],
  summary:
    "Paws asks the agent to fix an invalid plan once per turn and still files stored drafts.",
  linearTaskModes: true,
  agent(input) {
    if (input.purpose !== "classify" && input.purpose !== "plan") return [];
    const body =
      input.purpose === "classify"
        ? JSON.stringify({ mode: "plan" })
        : JSON.stringify({ subIssues: [first, [2, 5].includes(++plans) ? second : invalid] });
    return [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } },
      },
    ];
  },
  async run(proof) {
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
      proposal?.options?.includes("Create 2 sub-issues") === true,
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
    await proof.waitFor(
      "the stored proposal is filed",
      () => proof.linear.subIssueRequests.length === 1,
    );
    const request = proof.linear.subIssueRequests[0];
    const filed = request?.drafts[0];
    proof.expect(
      "Create files the recovered legacy draft",
      request?.drafts.length === 1 &&
        filed?.title === legacy.title &&
        filed.description === legacy.description &&
        filed.acceptanceCriteria[0] === legacy.acceptanceCriteria[0],
      request,
    );
  },
} satisfies Proof;
