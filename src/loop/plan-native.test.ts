import { afterEach, expect, test } from "bun:test";
import { FakeClock } from "../core";
import {
  beginImplementRun,
  getPlanProposalSteps,
  getWorkItem,
  itemFiledIssuesSteps,
  listOutbox,
  listWorkGroupChildrenSteps,
  saveTaskModeSteps,
} from "../db";
import { answerSteps, findOpenQuestion, pawsAnswererId } from "../questions";
import { parsePlanResult, pawsPlanPrompt } from "./plan-proposal";
import { proposePlanSteps } from "./plan-steps";
import { questionEffects } from "./question-effects";
import { tempStore } from "../../test/pglite";
import { insertSavedWork } from "../../test/saved-work-item";
import { seedTestWorkspace, TEST_STARTER } from "../../test/start-work";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const step = (title: string, blockedBy: number[]) => ({
  title,
  problem: `${title} is missing.`,
  evidence: "The widget list has no colour sort.",
  change: [`decided: ${title}.`],
  hardCases: "Widgets with no colour.",
  acceptance: ["Closeout test passes"],
  leaveAlone: "The widget page layout.",
  sizeBudget: 100,
  blockedBy,
});
const PLAN = `Two steps.\n\n\`\`\`json\n${JSON.stringify({
  subIssues: [step("Add the sort key", []), step("Sort the list", [0])],
})}\n\`\`\``;

async function nativePlanItem(clock: FakeClock) {
  const { db, close } = await tempStore();
  open.push(close);
  await seedTestWorkspace(db, [
    { owner: "acme", repo: "widgets", remoteUrl: "https://github.com/acme/widgets.git" },
  ]);
  const item = await insertSavedWork(db, {
    id: "W-1",
    now: clock.now(),
    start: { mode: "plan", repository: "acme/widgets" },
  });
  await db.transaction((q) => saveTaskModeSteps(q, item.id, "plan"));
  const { run } = await beginImplementRun(db, item.id, clock.now());
  const current = (await getWorkItem(db, item.id))!;
  const plan = parsePlanResult(PLAN);
  await db.transaction((q) =>
    proposePlanSteps(q, current, run.id, item.sessionId, null, null, plan, () => clock.now()),
  );
  return { db, item: current };
}

test("Create on a plan for work in Paws saves its steps as proposed work items in its group", async () => {
  const clock = new FakeClock(20_000);
  const { db, item } = await nativePlanItem(clock);
  const asked = (await findOpenQuestion(db, item.sessionId))!;
  expect(asked.body).toContain("Create saves the steps as work in Paws");
  const proposal = await db.run((q) => getPlanProposalSteps(q, asked.id));
  expect(proposal?.parentIssueId).toBeNull();
  const answer = () =>
    db.transaction((q) =>
      answerSteps(
        q,
        {
          sessionId: item.sessionId,
          deliveryId: "reply",
          body: "Create",
          answeredBy: pawsAnswererId(TEST_STARTER),
          now: clock.now(),
        },
        questionEffects(db, { now: clock.now() }),
      ),
    );
  expect((await answer()).status).toBe("answered");
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, item.id));
  expect(children.map((child) => child.state)).toEqual(["proposed", "proposed"]);
  const filed = await db.run((q) => itemFiledIssuesSteps(q, item.id));
  expect(filed.map((row) => [row.sourceKind, row.title])).toEqual([
    ["item", "Add the sort key"],
    ["item", "Sort the list"],
  ]);
  const outbox = await listOutbox(db);
  expect(outbox.some((row) => row.op === "linear.sub_issues")).toBe(false);
  const saved = outbox.find((row) => row.idempotencyKey === `plan-filed:${asked.id}`);
  expect((saved!.payload as { body: string }).body).toContain("Saved 2 steps under W-1");
  await answer();
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(3);
});

test("a plan prompt reads the repository first only when the work has one", () => {
  const [, ...rules] = pawsPlanPrompt(true).split("\n\n");
  expect(rules[0]).toStartWith("Read the repository first, including its Closeout policy");
  expect(pawsPlanPrompt(false)).not.toMatch(/repository|closeout/i);
  expect(pawsPlanPrompt(false)).toEndWith(rules.at(-1)!);
});
