import { eq } from "drizzle-orm";
import { recordAgentUsageSteps, syncWorkspaceMember, workItemForSessionSteps } from "../../src/db";
import { seed } from "../pglite-fixtures";
import fixRound from "./closeout-fix-round";
import { ACME, type ProofContext, type Proof } from "./harness";

let usage: { proof: ProofContext; itemId: string; count: number } | null = null;

async function spend(agent: string, amount: number, review = false) {
  if (usage === null) return;
  const { proof, itemId } = usage;
  usage.count += 1;
  const commandId = `proof-usage-${usage.count}`;
  const runId = await proof.itemRunId();
  await proof.store.transaction((q) =>
    recordAgentUsageSteps(q, () => {}, {
      runId,
      generation: null,
      commandId,
      itemId,
      workspaceId: "proof-workspace",
      repository: ACME.repository,
      agent,
      model: null,
      accountId: null,
      observedAt: Date.now(),
      review,
      usage: { cost: { amount, currency: "USD" } },
    }),
  );
}

const asked = (body: string) => body.includes("agent spend budget");

export default {
  ...fixRound,
  covers: [
    "src/loop/spend-budget.ts",
    "src/loop/link-ask.ts",
    "src/loop/linear-link-ask.ts",
    "src/db/agent-usage.ts",
    "src/db/link-asks.ts",
  ],
  summary:
    "At $59 the first turn starts. Once spend reaches $60 the fix turn is held and Linear asks to keep going, split or stop. Keep going (+$60) runs the held fix with its findings, and the item merges without asking again.",
  agent: (input) => {
    if (input.purpose === "implement")
      void Promise.all([spend("codex", 1), spend("claude", 100, true)]);
    return fixRound.agent(input);
  },
  async run(proof) {
    await proof.delegate();
    await seed(proof.store, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "pascal",
        linearUserId: "acme-user",
        name: "Pascal",
        email: "pascal@example.test",
      }),
    );
    await syncWorkspaceMember(proof.store, {
      workspaceId: "workspace",
      userId: "pascal",
      active: true,
      role: "member",
      teamIds: ["team"],
      now: Date.now(),
    });
    await proof.waitFor("the item is recorded", async () => {
      const item = await proof.store.run((q) => workItemForSessionSteps(q, ACME.sessionId));
      if (item) usage ??= { proof, itemId: item.id, count: 0 };
      return item !== null;
    });
    await seed(proof.store, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegatedBy: "acme-user" })
        .where(eq(q.t.workItem.id, usage!.itemId)),
    );
    await spend("claude", 59);
    const held = await proof.waitFor(
      "the fix turn is held at $60",
      async () =>
        (await proof.itemState()) === "awaiting_input" &&
        proof.linear.questions.some(({ body }) => asked(body)),
      120_000,
    );
    const question = proof.linear.questions.find(({ body }) => asked(body));
    proof.expect(
      "at $59 the implement turn ran, and at $60 Paws asked with Keep going, Split and Stop and started no fix turn",
      held &&
        proof.launches.length === 1 &&
        proof.launches[0]!.purpose === "implement" &&
        question?.body.includes("Agent spend so far is $60") === true &&
        Bun.deepEquals(
          question.options?.map((option) => (typeof option === "string" ? option : option.label)),
          ["Keep going (+$60)", "Split the issue", "Stop"],
        ),
      { launches: proof.launches.map((launch) => launch.purpose), question },
    );
    await proof.answerInLinear("Keep going (+$60)");
    const merged = await proof.waitFor(
      "the item is merged",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    const turns = proof.launches.map((launch) => launch.purpose);
    proof.expect(
      "Keep going ran the held fix turn with the Closeout findings",
      turns.length === 2 &&
        turns[1] === "fix" &&
        proof.launches[1]!.prompt.includes("widgets.txt is missing the line"),
      turns,
    );
    proof.expect(
      "the item merged without a second spend question",
      merged &&
        (await proof.itemState()) === "merged" &&
        proof.linear.questions.filter(({ body }) => asked(body)).length === 1,
      await proof.itemState(),
    );
  },
} satisfies Proof;
