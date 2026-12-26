import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../core";
import {
  beginImplementRun,
  getPlanProposalSteps,
  getWorkItem,
  insertQueuedItem,
  itemFiledIssuesSteps,
  listOutbox,
  listWorkGroupChildrenSteps,
  saveTaskModeSteps,
} from "../db";
import { answerSteps, findOpenQuestion } from "../questions";
import { parsePlanResult, pawsPlanPrompt, PLAN_PROMPT } from "./plan-proposal";
import { proposePlanSteps } from "./plan-steps";
import { questionEffects } from "./question-effects";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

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
  const item = await insertQueuedItem(db, { id: "W-1", sessionKey: "ses", now: clock.now() });
  await seed(
    db,
    (q) =>
      q.orm.update(q.t.workItem).set({ linearIssueId: null }).where(eq(q.t.workItem.id, item.id)),
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "ws",
        userId: "ada",
        role: "admin",
        source: "linear",
        active: 1,
        checkedAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.workStart).values({
        itemId: item.id,
        workspaceId: "ws",
        idempotencyKey: "origin",
        mode: "plan",
        repository: "acme/widgets",
        proposedBy: "ada",
        proposedAt: 1,
        startedBy: "ada",
        startedAt: 2,
      }),
  );
  await db.transaction((q) => saveTaskModeSteps(q, item.id, "plan"));
  const { run } = await beginImplementRun(db, item.id, clock.now());
  const current = (await getWorkItem(db, item.id))!;
  const plan = parsePlanResult(PLAN);
  await db.transaction((q) =>
    proposePlanSteps(q, current, run.id, "ses", null, null, plan, () => clock.now()),
  );
  return { db, item: current };
}

test("Create on a plan for work in Paws saves its steps as proposed work items in its group", async () => {
  const clock = new FakeClock(20_000);
  const { db, item } = await nativePlanItem(clock);
  const asked = (await findOpenQuestion(db, "ses"))!;
  expect(asked.body).toContain("Create saves the steps as work in Paws");
  const proposal = await db.run((q) => getPlanProposalSteps(q, asked.id));
  expect(proposal?.parentIssueId).toBeNull();
  const answer = () =>
    db.transaction((q) =>
      answerSteps(
        q,
        {
          sessionId: "ses",
          deliveryId: "reply",
          body: "Create",
          answeredBy: "ada",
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
  const [, ...rules] = PLAN_PROMPT.split("\n\n");
  expect(rules[0]).toStartWith("Read the repository first, including its Closeout policy");
  expect(pawsPlanPrompt(true).split("\n\n").slice(1)).toEqual(rules);
  expect(pawsPlanPrompt(false)).not.toMatch(/repository|closeout/i);
  expect(pawsPlanPrompt(false)).toEndWith(rules.at(-1)!);
});
