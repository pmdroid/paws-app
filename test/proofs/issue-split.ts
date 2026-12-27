import { followUpMember } from "../follow-up-member";
import { listWorkItemsSteps, listItemBlockerNodesSteps, workStartSteps } from "../../src/db";
import type { Proof } from "./harness";

const part = (title: string) => ({
  title,
  problem: `${title} is half of a change too big for one pull request.`,
  evidence: "The last review rounds ran at 900 changed lines.",
  change: [`decided: Only ${title.toLowerCase()}.`],
  acceptance: ["bun run check passes"],
  leaveAlone: "The other half.",
  sizeBudget: 500,
});

const first = part("Count widgets per shelf");
const second = { ...part("Count widgets per aisle"), hardCases: "Include empty aisles." };
const propose = (subIssues: (ReturnType<typeof part> & { hardCases?: string })[]) => ({
  type: "host_tool" as const,
  name: "propose_split",
  arguments: { sameFiles: true, subIssues },
});

export default {
  covers: [
    "src/core/sub-issue-format.ts",
    "src/loop/issue-split.ts",
    "src/loop/dispatch.ts",
    "src/loop/question-effects.ts",
    "packages/plugin-linear/src/linear/agent-issues.ts",
    "src/db/issue-splits.ts",
  ],
  summary:
    "The agent corrects a split with missing hard cases in the same turn. After approval in Linear, Paws starts both children in the parent group and stops work on the parent.",
  agent: (input) =>
    input.purpose === "implement"
      ? [
          propose([first, second]),
          propose([{ ...first, hardCases: "Include empty shelves." }, second]),
        ]
      : [],
  async run(proof) {
    await proof.delegate();
    await proof.waitFor(
      "the split is asked in Linear",
      async () =>
        (await proof.itemState()) === "awaiting_input" &&
        proof.linear.questions.some((question) => question.body.includes("proposes splitting")),
    );
    const results = proof.toolResults(proof.launches[0]!);
    proof.expect(
      "the first call names the missing field and the corrected call succeeds in the same turn",
      results[0]?.ok === false &&
        results[0].error?.includes("Sub-issue 1: hardCases") === true &&
        results[1]?.ok === true,
      results,
    );
    await followUpMember(proof.store, "acme-user", proof.origin, "widgets");
    await proof.answerInLinear("Split into 2 sub-issues");
    const parts = async () =>
      (await proof.store.run(listWorkItemsSteps)).filter((row) => !row.linearIssueId);
    await proof.waitFor(
      "both parts start in Paws",
      async () => (await parts()).length === 2,
      150_000,
    );
    const children = await parts();
    const one = children.find((row) => row.title === first.title)!;
    const two = children.find((row) => row.title === second.title)!;
    const draft = one.brief?.issue;
    proof.expect(
      "the saved child reads the corrected description and separate acceptance criteria from storage",
      JSON.stringify(draft?.description?.match(/^## .+$/gm)) ===
        JSON.stringify([
          "## Problem",
          "## Evidence",
          "## Change",
          "## Hard cases",
          "## Leave alone",
        ]) &&
        draft?.description?.includes("Include empty shelves.") === true &&
        draft.description.endsWith("- Size budget: under 500 changed lines.") &&
        draft.acceptanceCriteria?.includes("bun run check passes") === true,
      draft,
    );
    const blockers = await proof.store.run((q) => listItemBlockerNodesSteps(q, { id: two.id }));
    const started = await Promise.all(
      children.map((c) => proof.store.run((q) => workStartSteps(q, c.id))),
    );
    proof.expect(
      "Paws starts the chain without filing or delegating issues",
      started.every((start) => !!start?.startedAt) &&
        blockers.some((b) => b.ref === one.id) &&
        !("createSubIssues" in proof.linear) &&
        !proof.linear.issueSessions.length,
      { blockers },
    );
    const state = await proof.itemState();
    proof.expect("the parent stops its own work", state === "completed", { state });
  },
} satisfies Proof;
