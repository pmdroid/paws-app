import { eq } from "drizzle-orm";
import { recordAgentUsageSteps, syncWorkspaceMember, workItemForSessionSteps } from "../../src/db";
import { createCloseoutGate } from "../../src/closeout";
import { seed } from "../pglite-fixtures";
import fixRound from "./closeout-fix-round";
import { ACME, type ProofContext, type Proof } from "./harness";

let current: ProofContext | null = null;
let recorded: Promise<unknown> = Promise.resolve();

async function spendDuringTurn(proof: ProofContext) {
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
  const item = await proof.store.run((q) => workItemForSessionSteps(q, ACME.sessionId));
  await seed(proof.store, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ delegatedBy: "acme-user" })
      .where(eq(q.t.workItem.id, item!.id)),
  );
  const runId = await proof.itemRunId();
  for (const [agent, amount, review] of [
    ["claude", 59, false],
    ["codex", 1, false],
    ["claude", 100, true],
  ] as const)
    await proof.store.transaction((q) =>
      recordAgentUsageSteps(q, () => {}, {
        runId,
        generation: null,
        commandId: `proof-usage-${agent}-${amount}`,
        itemId: item!.id,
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
    "The implement turn records $59 and $1 from two agents and $100 of reviewer spend before Closeout. At $60 the fix turn is held and Linear asks to keep going, split or stop. Keep going (+$60) runs the held fix with its findings, and the item merges without asking again.",
  agent: (input) => {
    if (input.purpose === "implement" && current) recorded = spendDuringTurn(current);
    return fixRound.agent(input);
  },
  closeoutGate: (options) => {
    const gate = createCloseoutGate(options);
    return { ...gate, run: async (input) => (await recorded, gate.run(input)) };
  },
  async run(proof) {
    current = proof;
    await proof.delegate();
    const held = await proof.waitFor(
      "the fix turn is held at $60",
      async () =>
        (await proof.itemState()) === "awaiting_input" &&
        proof.linear.questions.some(({ body }) => asked(body)),
      120_000,
    );
    const question = proof.linear.questions.find(({ body }) => asked(body));
    proof.expect(
      "at $60 from two agents, with reviewer spend left out, Paws asked with Keep going, Split and Stop and started no fix turn",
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
