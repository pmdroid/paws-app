import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createCloseoutGate } from "../../src/closeout";
import { getLinkAsk, listCloseoutBypassChecks } from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import { ACME, ACME_B, type Proof } from "./harness";

const ANSWER = "Keep screenshots local";
const REASON = "I kept the screenshots local as requested.";
const CHECK = "visual-proof";
const ACTOR = { workspaceId: "workspace", userId: "pascal", name: "Pascal" };
let fixTurns = 0;

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/closeout-help.ts", "src/closeout/bypass.ts"],
  summary:
    "After a person keeps screenshots local, two unchanged turns lead to a single bypass question. A changed check gets another fix turn. Approval re-verifies and Stop ends the item.",
  publicUrl: "https://paws.example",
  secondIssue: true,
  policy: `specVersion: "0.1"
items:
  - { id: visual-proof, kind: evidence, gate: beforePR, media: [image], minimum: 1 }
`,
  closeoutGate(options) {
    const gate = createCloseoutGate(options);
    return {
      ...gate,
      async run(input) {
        const verdict = await gate.run(input);
        const item = verdict.result?.decision?.items.find(({ id }) => id === CHECK);
        if (input.taskLabel === ACME_B.identifier && fixTurns === 0 && item?.state === "failed")
          item.state = "missing";
        return verdict;
      },
    };
  },
  agent({ purpose, prompt, worktree }) {
    const message = {
      type: "update" as const,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: REASON },
      },
    };
    if (purpose === "fix") {
      fixTurns += 1;
      return [message];
    }
    if (purpose !== "implement") return [];
    if (!prompt.includes(ANSWER))
      return [
        {
          type: "ask_team",
          question: "May I upload fixture screenshots?",
          options: ["Approve upload", ANSWER],
        },
      ];
    return [{ type: "fs_write", path: join(worktree, "widgets.txt"), content: "12\n" }, message];
  },
  async run(proof) {
    await seed(proof.store, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: ACTOR.userId,
        linearUserId: "acme-user",
        name: ACTOR.name,
        email: "pascal@example.test",
      }),
    );
    for (const [issue, decision, fixes] of [
      [ACME, "approve", 1],
      [ACME_B, "stop", 2],
    ] as const) {
      fixTurns = 0;
      const ask = () => findOpenQuestion(proof.store, issue.sessionId);
      await proof.delegate(issue);
      await proof.waitFor("the upload question", async () => (await ask())?.kind === "agent");
      const original = (await ask())!;
      await seed(proof.store, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ delegatedBy: "acme-user" })
          .where(eq(q.t.workItem.id, original.itemId)),
      );
      await proof.answerInLinear(ANSWER, issue);
      const questions = () =>
        proof.linear.questions.filter(
          (q) => q.sessionId === issue.sessionId && q.body.includes(REASON),
        );
      if (
        !(await proof.waitFor(
          "the bypass question with the agent's reason",
          () => questions().length > 0,
        ))
      )
        throw new Error("Missing bypass question");
      const question = (await ask())!;
      const link = await getLinkAsk(proof.store, question.id);
      const checks = await listCloseoutBypassChecks(proof.store, question.id);
      proof.expect(
        `${issue.identifier} asks once after ${fixes} fix turn(s) and offers only the unfinished check`,
        fixTurns === fixes &&
          link?.kind === "bypass" &&
          questions().length === 1 &&
          checks.length === 1 &&
          checks[0]?.checkId === CHECK &&
          checks[0].approvedAt === null,
        { fixTurns, link, checks },
      );
      const answer = await proof.decideLinkAsk({
        questionId: question.id,
        decision,
        actor: ACTOR,
        answeredBy: "acme-user",
        note: null,
        ...(decision === "approve" ? { bypasses: [{ checkId: CHECK, reason: ANSWER }] } : {}),
      });
      const state = decision === "approve" ? "merged" : "failed";
      const event = decision === "approve" ? "reverify_requested" : "answer_stopped";
      const ended = await proof.waitFor(
        state,
        async () => (await proof.itemState(issue)) === state,
      );
      const events = (await proof.transitions()).map((row) => row.event);
      proof.expect(
        `${decision} records ${event} without another turn`,
        answer === "answered" && ended && fixTurns === fixes && events.includes(event),
        events,
      );
    }
  },
} satisfies Proof;
