import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  beginImplementRun,
  getWorkItem,
  itemFiledIssuesSteps,
  listItemBlockerNodesSteps,
  listWorkGroupChildrenSteps,
  saveTaskModeSteps,
} from "../src/db";
import { parsePlanResult } from "../src/loop/plan-proposal";
import { proposePlanSteps } from "../src/loop/plan-steps";
import { questionEffects } from "../src/loop/question-effects";
import { findOpenQuestion, pawsAnswererId } from "../src/questions";
import { tempStore } from "./pglite";
import { answerPg } from "./questions";
import { insertSavedWork } from "./saved-work-item";
import { postedTexts, seedTestWorkspace, TEST_STARTER } from "./start-work";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MOCK = "https://uploads.example/mock.png";

const issue = (title: string) => ({
  title,
  problem: `${title} is missing.`,
  evidence: "The idea in W-1.",
  change: [`decided: ${title}.`],
  hardCases: "A retried filing.",
  acceptance: ["Closeout test passes"],
  leaveAlone: "Everything else.",
  sizeBudget: 200,
});

const issues = [issue("Add the board"), issue("Add the cards"), issue("Add the filters")];

const block = (entries: unknown[]) =>
  `A board in three steps.\n\n\`\`\`json\n${JSON.stringify({
    subIssues: entries.map((entry, index) => ({
      ...(entry as object),
      blockedBy: index ? [index - 1] : [],
    })),
  })}\n\`\`\``;

const PROJECT = { name: "Team board", description: "A board for the team.", mocks: [MOCK] };

/* Why: Work whose saved plan proposes a project and waits for its answer. */
async function setup() {
  const clock = new FakeClock(20_000);
  const { db, close } = await tempStore();
  cleanups.push(close);
  await seedTestWorkspace(db, [
    { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" },
  ]);
  const { id, sessionId } = await insertSavedWork(db, {
    id: "W-1",
    now: clock.now(),
    start: { mode: "plan", repository: "acme/app" },
  });
  await db.transaction((q) => saveTaskModeSteps(q, id, "plan"));
  const { item, run } = await beginImplementRun(db, id, clock.now());
  await db.transaction((q) =>
    proposePlanSteps(q, item, run.id, sessionId, null, null, parsePlanResult(block(issues)), () =>
      clock.now(),
    ),
  );
  const question = (await findOpenQuestion(db, sessionId))!;
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.planProposal)
        .set({ project: PROJECT })
        .where(eq(q.t.planProposal.questionId, question.id)),
    ),
  );
  const reply = async (deliveryId: string, body: string) =>
    (
      await answerPg(
        db,
        {
          sessionId,
          deliveryId,
          body,
          answeredBy: pawsAnswererId(TEST_STARTER),
          now: clock.now(),
        },
        questionEffects(db, { now: clock.now() }),
      )
    ).status;
  const responses = async () => (await postedTexts(db, "response")).map(({ body }) => body);
  return {
    db,
    id,
    question,
    reply,
    responses,
    state: async () => (await getWorkItem(db, id))?.state,
  };
}

test("Create on a saved project proposal saves a group in Paws in blocks order", async () => {
  const { db, id, question, reply, responses, state } = await setup();
  expect(question.kind).toBe("plan-approval");
  expect(await state()).toBe("awaiting_input");

  expect(await reply("create", "Create project with 3 issues")).toBe("answered");
  expect(await state()).toBe("completed");
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, id));
  expect(children).toHaveLength(3);
  expect((await db.run((q) => itemFiledIssuesSteps(q, id))).map((c) => c.title)).toEqual(
    issues.map((i) => i.title),
  );
  for (const [index, child] of children.entries()) {
    const blockers = await db.run((q) => listItemBlockerNodesSteps(q, child));
    expect(blockers.map((b) => b.ref)).toEqual(index ? [children[index - 1]!.id] : []);
  }
  expect(await responses()).toHaveLength(1);
  expect((await responses())[0]).toContain("Saved 3 steps under W-1");
});

test("an old delegate answer saves the plan once and starts none of its steps", async () => {
  const { db, id, reply, responses, state } = await setup();
  expect(await reply("create", "Create and delegate the first issue")).toBe("answered");
  expect(await state()).toBe("completed");
  expect(await reply("create", "Create and delegate the first issue")).toBe("duplicate");
  expect((await db.run((q) => listWorkGroupChildrenSteps(q, id))).map((c) => c.state)).toEqual([
    "proposed",
    "proposed",
    "proposed",
  ]);
  expect(await responses()).toHaveLength(1);
});

test("Discard files no project and completes the item", async () => {
  const { db, id, reply, responses, state } = await setup();
  expect(await reply("discard", "Discard")).toBe("answered");
  expect(await state()).toBe("completed");
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, id))).toEqual([]);
  expect(await responses()).toEqual(["Discarded the proposal. Nothing was filed."]);
});
