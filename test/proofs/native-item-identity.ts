import { widgetAgent } from "./fixtures/widget-agent";
import { getWorkItemSteps, insertStartedRunSteps } from "../../src/db";
import { askSteps } from "../../src/loop";
import { findOpenQuestionSteps, getQuestionSteps } from "../../src/questions";
import type { Proof } from "./harness";
import { answerOpenSteps } from "../questions";

const NATIVE_ID = "01JZNATIVE0000000000000001";

export default {
  covers: [
    "test/proofs/harness.ts",
    "src/core/identity.ts",
    "src/core/question-owner.ts",
    "src/db/item-key.ts",
    "src/db/items.ts",
    "src/db/intake.ts",
    "src/db/linear-sessions.ts",
    "src/db/schema-pg/items.ts",
    "src/questions/**",
    "src/loop/operations.ts",
  ],
  summary:
    "Work taken in from another source gets its own Paws session: its question is stored, found and answered by that session and nothing is posted to Linear, while a Linear-delegated issue beside it still merges.",
  agent: widgetAgent,
  async run(proof) {
    await proof.start();
    await proof.waitFor(
      "the first item is merged",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect("the first item merged", (await proof.itemState()) === "merged", {
      state: await proof.itemState(),
    });

    await proof.store.transaction(function* (q) {
      yield* q.exec(
        q.orm.insert(q.t.workItem).values({
          id: NATIVE_ID,
          delegationId: `native-${NATIVE_ID}`,
          issueProvider: "fixture",
          issueExternalId: "fixture-issue-1",
          issueKey: "FX-1",
          issueUrl: "https://issues.example.test/FX-1",
          title: "Sort widgets by colour",
          state: "awaiting_input",
          position: 0,
          branchName: "paws/fx-1",
          createdAt: Date.now(),
        }),
      );
      yield* insertStartedRunSteps(q, NATIVE_ID, Date.now());
    });
    const item = (await proof.store.run((q) => getWorkItemSteps(q, NATIVE_ID)))!;
    proof.expect(
      "the synthetic item has its own Paws session, no Linear ids and its source's issue reference",
      item.sessionId.length === 26 &&
        item.sessionKey === null &&
        item.linearIssueId === null &&
        item.linearIdentifier === null &&
        item.key === "FX-1" &&
        item.issue?.provider === "fixture" &&
        item.issue.url === "https://issues.example.test/FX-1",
      {
        sessionId: item.sessionId,
        sessionKey: item.sessionKey,
        linearIssueId: item.linearIssueId,
        key: item.key,
        issue: item.issue,
      },
    );

    const asked = await proof.store.transaction((q) =>
      askSteps(
        q,
        { itemId: item.id, runId: null, sessionId: item.sessionId },
        "clarification",
        "Should grey count as a colour?",
      ),
    );
    const found = await proof.store.run((q) => findOpenQuestionSteps(q, item.sessionId));
    proof.expect(
      "the question is stored under the item's Paws session and found by it",
      asked.status === "asked" && found?.id === asked.question.id && found.itemId === item.id,
      { asked: asked.status, found: found?.id ?? null },
    );

    const answered = await proof.store.transaction((q) =>
      answerOpenSteps(q, {
        sessionId: item.sessionId,
        deliveryId: "fixture-answer-1",
        body: "Yes",
        answeredBy: "fixture-user",
      }),
    );
    const stored = await proof.store.run((q) => getQuestionSteps(q, asked.question.id));
    proof.expect(
      "an answer sent to the Paws session settles the question",
      answered.status !== "unasked" && stored?.status === "answered" && stored.answer === "Yes",
      { answered: answered.status, status: stored?.status, answer: stored?.answer },
    );

    await proof.flushPosts();
    proof.expect(
      "nothing about the synthetic item was posted to Linear",
      (await proof.rowsForLinear()).length === 0,
      await proof.rowsForLinear(),
    );
  },
} satisfies Proof;
