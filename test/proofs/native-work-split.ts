import { join } from "node:path";
import { itemIssueSplitsSteps, getWorkItemSteps, listWorkGroupChildrenSteps } from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const part = (title: string) => ({
  title,
  problem: `${title} is half of a change too big for one pull request.`,
  evidence: "The last review rounds ran at 900 changed lines.",
  change: [`decided: Only ${title.toLowerCase()}.`],
  hardCases: "n/a, because the halves touch different files.",
  acceptance: ["The closeout check passes"],
  leaveAlone: "The other half.",
  sizeBudget: 500,
});

let parentId: string | null = null;
let written = 0;

export default {
  covers: [
    "src/loop/issue-split.ts",
    "src/follow-ups/save.ts",
    "src/db/issue-splits.ts",
    "src/db/items.ts",
    "src/work-start/**",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Work started in Paws with no issue asks to split into two chained children. Approval on its Paws session creates and starts both native children, the second waits for the first to merge, and the parent completes only after both merge, with nothing sent to Linear.",
  agent(input) {
    if (input.purpose !== "implement") return [];
    if (
      parentId !== null &&
      (input.itemId === parentId || input.prompt.includes("two smaller changes"))
    )
      return [
        {
          type: "host_tool",
          name: "propose_split",
          arguments: {
            sameFiles: true,
            subIssues: [part("Add the sort key"), part("Sort the list")],
          },
        },
      ];
    const file = `part-${++written}.txt`;
    return [
      { type: "fs_write", path: join(input.worktree, file), content: `${written}\n` },
      { type: "terminal", command: "git", args: ["add", file], cwd: input.worktree },
      {
        type: "terminal",
        command: "git",
        args: ["commit", "-q", "-m", `Add ${file}`],
        cwd: input.worktree,
      },
    ];
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-split",
        title: "Count widgets",
        brief: "Split the widget count into two smaller changes.",
        repository: "acme/widgets",
        mode: "code",
      }),
    );
    proof.expect("the work starts on the connected repository", started.ok, started);
    if (!started.ok) return;
    parentId = started.item.id;
    const parent = started.item;
    await proof.dispatch();
    await proof.waitFor(
      "the split is asked on the Paws session",
      async () => (await findOpenQuestion(proof.store, parent.sessionId)) !== null,
      120_000,
    );
    const question = (await findOpenQuestion(proof.store, parent.sessionId))!;
    const launch = proof.launches.find(
      (entry) => entry.purpose === "implement" && entry.prompt.includes("two smaller changes"),
    );
    proof.expect(
      "the native agent was offered propose_split without naming Linear",
      launch !== undefined &&
        proof.hostTools(launch).includes("propose_split") &&
        proof.toolResults(launch).some((result) => result.name === "propose_split" && result.ok),
      {
        tools: launch ? proof.hostTools(launch) : [],
        results: launch ? proof.toolResults(launch) : [],
      },
    );
    proof.expect(
      "the split question is a Paws question with the real approval options and drafts",
      question.kind === "split" &&
        question.options.includes("Split into 2 sub-issues") &&
        question.options.includes("Keep as one issue") &&
        question.body.includes("creates them as work in Paws") &&
        !question.body.includes("Linear"),
      question,
    );
    const answered = await proof.answerQuestionInPaws({
      questionId: question.id,
      answer: "Split into 2 sub-issues",
      answeredBy: `paws:${ADMIN}`,
      answeredByName: "Ada",
    });
    proof.expect("the approver accepts the split on the Paws session", answered === "answered", {
      answered,
    });
    await proof.waitFor(
      "both native children are created",
      async () =>
        (await proof.store.run((q) => listWorkGroupChildrenSteps(q, parent.id))).length === 2,
      60_000,
    );
    const children = await proof.store.run((q) => listWorkGroupChildrenSteps(q, parent.id));
    const records = await Promise.all(
      children.map((child) => proof.store.run((q) => getWorkItemSteps(q, child.id))),
    );
    proof.expect(
      "both children are native work items started under the parent",
      records.length === 2 &&
        records.every(
          (record) =>
            record !== null &&
            record.linearIssueId === null &&
            record.sessionKey === null &&
            record.state !== "proposed" &&
            record.state !== "cancelled",
        ),
      records,
    );
    await proof.waitFor(
      "every child merged and the parent split closed",
      async () => {
        const split = (await proof.store.run((q) => itemIssueSplitsSteps(q, parent.id))).at(-1);
        return split?.closedAt != null;
      },
      150_000,
    );
    const split = (await proof.store.run((q) => itemIssueSplitsSteps(q, parent.id))).at(-1)!;
    proof.expect(
      "the parent split closed only after both required children merged",
      split.closedAt !== null && split.drafts[1]!.blockedBy[0] === 0,
      split,
    );
    await proof.flushLinear();
    proof.expect(
      "nothing was posted to Linear",
      proof.linear.questions.length === 0 && proof.linear.progress.length === 0,
      { progress: proof.linear.progress, questions: proof.linear.questions },
    );
  },
} satisfies Proof;
