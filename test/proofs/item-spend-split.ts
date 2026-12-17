import * as db from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import spendBudget from "./item-spend-budget";
import { ACME, type Proof } from "./harness";

const LEAD = { id: "lead", linearUserId: "acme-user", name: "Lea", email: "lea@example.test" };
const TITLE = "This item reached its agent spend budget.";
let staged = 0;
let redispatch: string | undefined;

export default {
  ...spendBudget,
  covers: ["src/loop/spend-budget.ts", "src/loop/link-ask.ts", "src/db/link-asks.ts"],
  summary:
    "Split on the spend question survives a staging failure, starts one split turn past the budget, and a failover after a tool call asks again instead of failing.",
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
            if (onDispatch && split) {
              const update = {
                sessionUpdate: "tool_call",
                toolCallId: "t",
                title: "Edit",
              } as const;
              await options.onEvent?.({ type: "session_update", sessionId: "s", update });
              redispatch = await dispatch().then(
                () => "assigned",
                (error: Error) => error.message,
              );
              await dispatch();
            }
          }
          return base.agentForItem()(options);
        },
    };
  },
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
    const again = await proof.waitFor("the spend question is asked again", () => asks().length > 1);
    const ask = await db.getLinkAsk(proof.store, question.id);
    proof.expect(
      "the retry after a staging failure uses the permission at assignment, a failover reassignment after a tool call is refused, and the item asks again instead of failing",
      again &&
        staged === 2 &&
        proof.launches.slice(before).every((launch) => !proof.toolResults(launch).length) &&
        typeof ask?.spend?.splitStartedAt === "number" &&
        redispatch === "The split turn already started past the agent spend budget." &&
        (await proof.itemState()) === "awaiting_input",
      { staged, redispatch, state: await proof.itemState(), spend: ask?.spend },
    );
  },
} satisfies Proof;
