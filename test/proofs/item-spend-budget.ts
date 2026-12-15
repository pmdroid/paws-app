import { eq } from "drizzle-orm";
import { createCloseoutGate } from "../../src/closeout";
import { getLinkAsk, type Db } from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import closeoutFixRound from "./closeout-fix-round";
import { ACME, type Proof } from "./harness";

const ACTOR = { workspaceId: "workspace", userId: "pascal", name: "Pascal" };
let rounds = 0;
let store: Db | null = null;

export default {
  covers: [
    "src/loop/spend-budget.ts",
    "src/loop/link-ask.ts",
    "src/db/agent-usage.ts",
    "src/questions/link-ask.ts",
  ],
  summary:
    "Closeout sends the first commit back while the item's agent spend is $60. Paws asks to keep going, split or stop instead of starting the fix turn; Keep going starts it and the item merges.",
  publicUrl: "https://paws.example",
  policy: closeoutFixRound.policy,
  agent: closeoutFixRound.agent,
  closeoutGate(options) {
    const gate = createCloseoutGate(options);
    return {
      ...gate,
      async run(input) {
        const verdict = await gate.run(input);
        if (rounds++ > 0) return verdict;
        const item = await store!.run((q) =>
          q.one(
            q.orm
              .select({ id: q.t.workItem.id })
              .from(q.t.workItem)
              .where(eq(q.t.workItem.linearIdentifier, ACME.identifier)),
          ),
        );
        await seed(
          store!,
          (q) =>
            q.orm
              .update(q.t.workItem)
              .set({ delegatedBy: "acme-user" })
              .where(eq(q.t.workItem.id, item!.id)),
          (q) =>
            q.orm.insert(q.t.agentUsage).values({
              id: "proof-spend",
              commandId: "proof-spend",
              itemId: item!.id,
              workspaceId: ACTOR.workspaceId,
              agent: "claude",
              reported: true,
              observedAt: Date.now(),
              costMicros: 60_000_000n,
            }),
        );
        return verdict;
      },
    };
  },
  async run(proof) {
    store = proof.store;
    await seed(proof.store, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: ACTOR.userId,
        linearUserId: "acme-user",
        name: ACTOR.name,
        email: "pascal@example.test",
      }),
    );
    await proof.delegate();
    const ask = () => findOpenQuestion(proof.store, ACME.sessionId);
    const asked = await proof.waitFor(
      "the spend budget question",
      async () => (await ask())?.reason === "link:rounds",
      120_000,
    );
    const question = (await ask())!;
    const link = await getLinkAsk(proof.store, question.id);
    const turns = () => proof.launches.filter(({ purpose }) => purpose !== "review").length;
    proof.expect(
      "at $60 Paws asks to keep going, split or stop and starts no fix turn",
      asked &&
        link?.rounds?.spend?.budgetUsd === 60 &&
        question.options.includes("Keep going (+$60)") &&
        question.options.includes("Stop") &&
        turns() === 1 &&
        (await proof.itemState()) === "awaiting_input",
      { question, purposes: proof.launches.map(({ purpose }) => purpose) },
    );
    const answer = await proof.decideLinkAsk({
      questionId: question.id,
      decision: "continue",
      actor: ACTOR,
      answeredBy: "acme-user",
      note: null,
    });
    const merged = await proof.waitFor(
      "the item is merged",
      async () => ["merged", "failed"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "Keep going starts the held turn with the Closeout findings, and the item merges",
      answer === "answered" && merged && turns() === 2 && (await proof.itemState()) === "merged",
      { answer, state: await proof.itemState(), purposes: proof.launches.map((l) => l.purpose) },
    );
  },
} satisfies Proof;
