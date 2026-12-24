import assert from "node:assert/strict";
import { beginImplementRun, insertQueuedItem } from "../../src/db";
import { askSteps, installStage } from "../../src/loop";
import { answerSteps, findOpenQuestion } from "../../src/questions";
import { attempt, stage, stageFixture } from "../stage-fixture";
import type { Proof } from "./harness";

function build() {
  return installStage(
    stage(["launchTrustedCandidate", "runIndependentVerifier"], async (input, ctx) => {
      const { findings } = await ctx.runIndependentVerifier(await ctx.launchTrustedCandidate());
      if (input.answer?.text === "continue") return { kind: "pass", evidence: [] };
      switch (input.handoff) {
        case "wait":
          return { kind: "blocked", reason: "Unavailable" };
        case "reject":
          return { kind: "fail", code: "rejected" };
        case "fix":
          return { kind: "send_back", findings, evidence: [] };
        default:
          return { kind: "needs_input", question: { body: "Allow this order?" } };
      }
    }),
  );
}

export default {
  covers: ["src/plugins/stage-api.ts", "src/loop/stage-context.ts", "test/stage-fixture.ts"],
  summary: "A verifier runs again after restart and receives an answer to a durable question.",
  agent: () => [],
  async run(proof) {
    const item = await insertQueuedItem(proof.store, {
      id: attempt.itemId,
      sessionKey: "session-stage",
    });
    const { run } = await beginImplementRun(proof.store, item.id, Date.now());
    const input = { ...attempt, attemptId: run.id };
    const f = stageFixture();
    const verdict = await build()(input, f.host);
    assert(verdict.kind === "needs_input");
    const owner = { itemId: item.id, sessionId: item.sessionId, runId: run.id };
    const { question } = await proof.store.transaction((q) =>
      askSteps(q, owner, "agent", verdict.question.body, { options: verdict.question.options }),
    );
    await proof.restart();
    const open = await findOpenQuestion(proof.store, item.sessionId);
    proof.expect("the original question survives restart", open?.id === question.id);
    const resumed = build();
    const replay = await resumed(input, f.host);
    proof.expect(
      "a fresh invocation still needs input",
      replay.kind === "needs_input" && replay.question.body === open?.body,
    );
    const response = await proof.store.transaction((q) =>
      answerSteps(q, {
        sessionId: item.sessionId,
        expectedQuestionId: question.id,
        deliveryId: "reply",
        body: "continue",
        answeredBy: "test",
      }),
    );
    assert(response.status === "answered");
    const done = await resumed(
      { ...input, answer: { questionId: question.id, text: response.question.answer! } },
      f.host,
    );
    proof.expect("the answer allows the next invocation to pass", done.kind === "pass");
    for (const [handoff, expected] of [
      ["wait", "blocked"],
      ["reject", "fail"],
      ["fix", "send_back"],
    ]) {
      const result = await resumed({ ...input, handoff }, f.host);
      proof.expect("the stage can return " + expected, result.kind === expected);
    }
    proof.expect(
      "each invocation launches, verifies and cleans up",
      f.commands.length === 6 && f.turns.length === 6 && f.closed() === 6,
    );
  },
} satisfies Proof;
