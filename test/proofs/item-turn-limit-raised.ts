import * as db from "../../src/db";
import { findOpenQuestion, getQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import repositoryLimit from "./item-turn-limit";
import { ACME, type Proof } from "./harness";

const LEAD = { id: "lead", linearUserId: "acme-user", name: "Lea", email: "lea@example.test" };

const turnLimit = (turns: number) => (q: db.Q) =>
  db.updateSettingSectionsSteps(q, ["experimental", "item_limits"], () => ({
    experimental: { agent_turn_limit: true },
    item_limits: { turns },
  }));

export default {
  ...repositoryLimit,
  covers: ["src/loop/spend-budget.ts", "src/db/link-asks.ts", "src/db/settings.ts"],
  summary:
    "With the workspace turn limit at 1, a recovery after the first turn asks in Linear; saving the limit as 2 answers the question as Keep going without raising the allowance, runs one more turn and the item merges with no second question.",
  files: { "widgets.txt": "round 0\n" },
  async run(proof) {
    await seed(proof.store, (q) => q.orm.insert(q.t.workspaceUser).values(LEAD));
    await proof.store.transaction(turnLimit(1));
    await proof.delegate();
    await db.syncWorkspaceMember(proof.store, {
      ...{ workspaceId: "workspace", userId: "lead", active: true, role: "member" },
      ...{ teamIds: ["team"], now: Date.now() },
    });
    await seed(proof.store, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "acme-user" }));
    const asks = () =>
      proof.linear.questions.filter((ask) => ask.body.includes("turn limit")).length;
    const asked = await proof.waitFor("the turn question is asked", () => asks() > 0, 120_000);
    const question = (await findOpenQuestion(proof.store, ACME.sessionId))!;
    proof.expect("a recovery after one turn asks", asked);
    await proof.store.transaction(turnLimit(2));
    const done = async () =>
      ["merged", "failed", "cancelled"].includes(`${await proof.itemState()}`);
    const merged = await proof.waitFor("the item is merged", done, 120_000);
    const ask = await db.getLinkAsk(proof.store, question.id);
    proof.expect(
      "saving the higher limit answers the question as Keep going by Paws without raising the allowance",
      (await getQuestion(proof.store, question.id))?.status === "answered" &&
        ask?.decidedBy === "paws" &&
        ask.spend?.turns?.granted === 0,
    );
    proof.expect("no second question is asked", asks() === 1);
    proof.expect("the item is merged", merged && (await proof.itemState()) === "merged");
  },
} satisfies Proof;
