import { eq } from "drizzle-orm";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import {
  applyWorkItemEvent,
  getRun,
  recordAgentUsageSteps,
  syncWorkspaceMember,
  workItemForSessionSteps,
  type Db,
} from "../../src/db";
import { cloneRunnerPg } from "../e2e-harness";
import { runnerCheckout } from "../helpers";
import { seed } from "../pglite-fixtures";
import fixRound from "./closeout-fix-round";
import { ACME, type ProofContext, type Proof } from "./harness";

let current: ProofContext | null = null;
let turns = 0;

async function spendDuringTurn(proof: ProofContext) {
  const user = { id: "pascal", name: "Pascal", email: "pascal@example.test" };
  await seed(proof.store, (q) =>
    q.orm.insert(q.t.workspaceUser).values({ ...user, linearUserId: "acme-user" }),
  );
  await syncWorkspaceMember(proof.store, {
    ...{ workspaceId: "workspace", userId: "pascal", active: true, role: "member" },
    ...{ teamIds: ["team"], now: Date.now() },
  });
  const item = (await proof.store.run((q) => workItemForSessionSteps(q, ACME.sessionId)))!;
  await seed(proof.store, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ delegatedBy: "acme-user" })
      .where(eq(q.t.workItem.id, item.id)),
  );
  const runId = await proof.itemRunId();
  for (const [agent, amount] of [
    ["claude", 59],
    ["codex", 1],
  ] as const)
    await proof.store.transaction((q) =>
      recordAgentUsageSteps(q, () => {}, {
        ...{ runId, generation: null, commandId: `proof-${agent}`, itemId: item.id, agent },
        ...{ workspaceId: "proof-workspace", repository: ACME.repository, model: null },
        ...{ accountId: null, observedAt: Date.now() },
        usage: { cost: { amount, currency: "USD" } },
      }),
    );
}

function runner(db: Db) {
  return async (options: RunAgentOptions): Promise<RunAgentResult> => {
    if (options.checkpoint === false) {
      const session = createCloseoutSession(options.worktreePath, {
        policy: async () => workspacePolicyFiles(options.worktreePath),
        carried: options.carried,
      });
      await session.runRemaining();
      const closeoutReport = await session.report();
      return {
        ...{ role: options.role, stopReason: "end_turn", authRequired: false },
        ...{ agentExited: true, cancelled: false, timedOut: false, closeoutReport },
      };
    }
    const run = options.prepareOnly ? null : await getRun(db, options.runId);
    if (run) await applyWorkItemEvent(db, run.itemId, "dispatched");
    const result = await runAgent(options);
    if (run && options.role === "implementer" && turns++ === 0 && current)
      await spendDuringTurn(current);
    return result;
  };
}

const asked = (body: string) => body.includes("agent spend budget");

export default {
  ...fixRound,
  covers: ["src/loop/spend-budget.ts", "src/loop/link-ask.ts", "src/db/agent-usage.ts"],
  summary:
    "On a runner, the implement turn records $59 and $1 from two agents. At $60 the queued fix turn is held and Linear asks to keep going or stop. Keep going (+$60) runs the held fix with its findings, and the item merges without asking again.",
  remoteExecution: (db) => ({
    dispatchOnAssignment: true,
    agentForSession: () => runAgent,
    agentForItem: () => cloneRunnerPg({ owner: "acme", repo: "widgets" }, runner(db), db),
  }),
  agent: (input) =>
    fixRound.agent({ ...input, worktree: runnerCheckout(process.env.PAWS_HOME!, input.itemId) }),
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
    const options = question?.options?.map((o) => (typeof o === "string" ? o : o.label));
    proof.expect(
      "at $60 from two agents Paws asked with Keep going and Stop and started no fix turn",
      held &&
        proof.launches.map((launch) => launch.purpose).join() === "implement" &&
        question?.body.includes("Agent spend so far is $60") === true &&
        Bun.deepEquals(options, ["Keep going (+$60)", "Stop"]),
      { launches: proof.launches.map((launch) => launch.purpose), question },
    );
    await proof.answerInLinear("Keep going (+$60)");
    await proof.waitFor(
      "the item settles",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    const purposes = proof.launches.map((launch) => launch.purpose);
    proof.expect(
      "Keep going ran the held fix with the Closeout findings and the item merged without a second spend question",
      purposes.join() === "implement,fix" &&
        proof.launches[1]!.prompt.includes("widgets.txt is missing the line") &&
        (await proof.itemState()) === "merged" &&
        proof.linear.questions.filter(({ body }) => asked(body)).length === 1,
      { purposes, state: await proof.itemState(), transitions: await proof.transitions() },
    );
  },
} satisfies Proof;
