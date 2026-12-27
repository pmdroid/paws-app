import { join } from "node:path";
import { createCloseoutGate } from "../../src/closeout";
import { getLinkAsk, listCloseoutBypassChecks } from "../../src/db";
import { pawsAnswererId } from "../../src/questions";
import { ACME, ACME_B, STARTER, type Proof } from "./harness";

const ANSWER = "Keep screenshots local";
const REASON = "I kept the screenshots local as requested.";
const CHECK = "visual-proof";
let fixTurns = 0;

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/closeout-help.ts", "src/closeout/bypass.ts"],
  summary:
    "After a person keeps screenshots local, two unchanged turns lead to a single bypass question. A changed check gets another fix turn. Approval re-verifies and Stop ends the item.",
  publicUrl: "https://paws.example",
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
    for (const [issue, decision, fixes] of [
      [ACME, "approve", 1],
      [ACME_B, "stop", 2],
    ] as const) {
      fixTurns = 0;
      const ask = () => proof.openQuestion(issue);
      await proof.start(issue);
      await proof.waitFor("the upload question", async () => (await ask())?.kind === "agent");
      await proof.answer(ANSWER, issue);
      const questions = async () =>
        (await proof.questions(issue)).filter((q) => q.body.includes(REASON));
      if (
        !(await proof.waitFor(
          "the bypass question with the agent's reason",
          async () => (await questions()).length > 0,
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
          (await questions()).length === 1 &&
          checks.length === 1 &&
          checks[0]?.checkId === CHECK &&
          checks[0].approvedAt === null,
        { fixTurns, link, checks },
      );
      let answer: "answered" | "forbidden" | "rejected" | undefined;
      if (decision === "approve") {
        if (!link) throw new Error("Missing link ask");
        const bypass = (checkId: string) => ({
          note: null,
          bypasses: [{ checkId, reason: ANSWER }],
        });
        const other = await proof.decide("approve", { issue, ...bypass("other-check") });
        proof.expect(
          "A bypass of a check that isn't asked about is rejected and leaves the ask open",
          other === "rejected" && (await getLinkAsk(proof.store, question.id))?.closedAt === null,
          other,
        );
        await proof.restart();
        answer = await proof.decide("approve", { issue, ...bypass(CHECK) });
        const [check] = await listCloseoutBypassChecks(proof.store, question.id);
        proof.expect(
          "The selected check stores who bypassed it and why",
          check?.approvedBy === pawsAnswererId(STARTER.userId) && check.reason === ANSWER,
          check,
        );
      } else {
        answer = await proof.decide(decision, { issue });
      }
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
