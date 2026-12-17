import * as db from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import spendBudget from "./item-spend-budget";
import { ACME, type Proof } from "./harness";

const LEAD = { id: "lead", linearUserId: "acme-user", name: "Lea", email: "lea@example.test" };
const TITLE = "This item reached its agent spend budget.";
const part = (title: string) => ({
  ...{ title, problem: `${title} is half the work.`, evidence: "The item spent $60." },
  ...{ change: [`decided: Only ${title.toLowerCase()}.`], hardCases: "n/a, because none." },
  ...{ acceptance: ["bun run check passes"], leaveAlone: "The other half.", sizeBudget: 200 },
});
let staged = 0;
let redispatch: string | undefined;

export default {
  ...spendBudget,
  covers: ["src/loop/spend-budget.ts", "src/loop/link-ask.ts", "src/db/link-asks.ts"],
  summary:
    "Split on the spend question starts one split turn past the budget, survives a staging failure before assignment, and the next turn asks again.",
  remoteExecution: (store) => {
    const base = spendBudget.remoteExecution(store)!;
    return {
      ...base,
      agentForItem:
        (_itemId: string, onDispatch?: (q: db.Q, runId: string, name: string) => db.Steps<void>) =>
        async (options) => {
          const [item] = await db.listWorkItems(store);
          const asks = await store.run((q) => db.listLinkAsksSteps(q, item!.id));
          const split = asks.some((ask) => ask.decision === "split");
          const work = options.role === "implementer" && !options.checksCommand;
          if (work && !options.prepareOnly) {
            if (split && !staged++) throw new Error("Input staging failed before assignment.");
            const dispatch = () =>
              store.transaction((q) => onDispatch!(q, item!.currentRunId!, "proof-runner"));
            if (onDispatch) await dispatch();
            if (onDispatch && split && redispatch === undefined)
              redispatch = await dispatch().then(
                () => "assigned",
                (error: Error) => error.message,
              );
          }
          return base.agentForItem()(options);
        },
    };
  },
  agent: (input) =>
    JSON.stringify(input).includes("propose_split with at most")
      ? [
          {
            type: "host_tool",
            name: "propose_split",
            arguments: {
              sameFiles: true,
              subIssues: [part("Count shelves"), part("Count aisles")],
            },
          },
        ]
      : spendBudget.agent(input),
  async run(proof) {
    await seed(proof.store, (q) => q.orm.insert(q.t.workspaceUser).values(LEAD));
    await proof.store.transaction((q) =>
      db.updateSettingSectionsSteps(q, ["experimental"], () => ({
        experimental: { item_spend_budget: true },
      })),
    );
    await proof.delegate();
    await db.syncWorkspaceMember(proof.store, {
      ...{ workspaceId: "workspace", userId: "lead", active: true, role: "member" },
      ...{ teamIds: ["team"], now: Date.now() },
    });
    await seed(proof.store, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "acme-user" }));
    const asks = () => proof.linear.questions.filter((ask) => ask.body.includes(TITLE));
    await proof.waitFor("the spend question is asked", () => asks().length > 0, 120_000);
    const question = (await findOpenQuestion(proof.store, ACME.sessionId))!;
    proof.expect(
      "the spend question offers Split the issue",
      asks()[0]?.options?.includes("Split the issue") === true,
      asks()[0]?.options,
    );
    const before = proof.launches.length;
    await proof.answerInLinear("Split the issue");
    const proposed = await proof.waitFor("the split is asked in Linear", () =>
      proof.linear.questions.some((asked) => asked.body.includes("proposes splitting")),
    );
    const ask = await db.getLinkAsk(proof.store, question.id);
    const ran = () => proof.launches.filter((launch) => proof.toolResults(launch).length > 0);
    const launched = proof.launches.length;
    proof.expect(
      "after one staging failure the retry keeps the permission, one split turn runs past the budget, its assignment uses the permission, and a second assignment is refused",
      proposed &&
        staged === 2 &&
        launched === before + 2 &&
        ran().length === 1 &&
        ask?.decision === "split" &&
        typeof ask.spend?.splitStartedAt === "number" &&
        redispatch === "The split turn already started past the agent spend budget.",
      {
        staged,
        redispatch,
        launches: proof.launches.map(({ purpose }) => purpose),
        spend: ask?.spend,
      },
    );
    await proof.answerInLinear("Keep as one issue");
    const again = await proof.waitFor("the spend question is asked again", () => asks().length > 1);
    proof.expect(
      "the next turn past the budget asks again and starts no agent",
      again && proof.launches.length === launched && (await proof.itemState()) === "awaiting_input",
    );
  },
} satisfies Proof;
