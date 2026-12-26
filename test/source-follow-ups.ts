import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, ulid } from "../src/core";
import {
  beginImplementRun,
  getWorkItem,
  insertIssueSplitSteps,
  ISSUE_SOURCE_TARGET,
  listItemBlockerNodesSteps,
  listOutbox,
  listWorkGroupChildrenSteps,
  OutboxDispatcher,
  savePlanProposalSteps,
  sessionActivitySteps,
  workStartSteps,
  type Db,
} from "../src/db";
import { askSteps, questionEffects } from "../src/loop";
import { answerSteps } from "../src/questions";
import { seed } from "./pglite-fixtures";
import type { wireSources } from "./wire-sources";

export const sourceCases = [
  "plan",
  "split",
  "plan without a member",
  "split without a member",
] as const;

export async function checkSourceFollowUps(
  db: Db,
  scenario: (typeof sourceCases)[number],
  deliver: Awaited<ReturnType<typeof wireSources>>["deliverIssueUpdate"],
) {
  const plan = scenario.startsWith("plan");
  const orphaned = scenario.endsWith("without a member");
  const drafts = ["Add the sort key", "Sort the list"].map((title, i) => ({
    title,
    description: "Use the widget name.",
    acceptanceCriteria: ["The list is ordered."],
    blockedBy: i ? [0] : [],
  }));
  const now = Date.now();
  const [source] = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  const itemId = source!.id;
  expect(source?.issueInstance).toBeTruthy();
  const origin = (await db.run((q) => workStartSteps(q, itemId)))!;
  if (plan)
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItemTask)
        .set({ mode: "plan" })
        .where(eq(q.t.workItemTask.itemId, itemId)),
    );
  const { item, run } = await beginImplementRun(db, itemId, now);
  const { sessionId, version } = item;
  await db.transaction(function* (q) {
    const { question } = yield* askSteps(
      q,
      { itemId, version, runId: run.id, sessionId },
      plan ? "plan-approval" : "split",
      "Approve both steps?",
      { now },
    );
    const proposal = { itemId, drafts, repository: origin.repository, questionId: question.id };
    if (plan) yield* savePlanProposalSteps(q, { ...proposal, parentIssueId: null, now });
    else
      yield* insertIssueSplitSteps(q, {
        ...proposal,
        id: ulid(now),
        parentIssueId: itemId,
        parentIdentifier: item.key,
        workspaceId: origin.workspaceId,
        status: "asked",
        createdAt: now,
      });
  });
  if (orphaned) await seed(db, (q) => q.orm.update(q.t.workspaceMember).set({ active: 0 }));
  const reply = {
    sessionId,
    deliveryId: "approval",
    body: plan ? "Create" : "Split",
    answeredBy: "paws:" + origin.startedBy,
    now,
  };
  const approve = () => db.transaction((q) => answerSteps(q, reply, questionEffects(db, { now })));
  expect((await approve()).status).toBe("answered");
  expect((await approve()).status).toBe("duplicate");
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, itemId));
  expect(children).toHaveLength(orphaned ? 0 : 2);
  const items = await db.run((q) =>
    q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
  );
  expect(items).toHaveLength(1 + children.length);
  const replies = await db.run((q) => sessionActivitySteps(q, { itemId, sessionIds: [] }));
  const saved = replies.filter((r) => r.kind === "response" && r.body.includes(drafts[0]!.title));
  expect(saved).toHaveLength(1);
  for (const [index, draft] of drafts.entries()) {
    expect(saved[0]!.body).toContain(draft.title);
    if (orphaned) {
      expect(saved[0]!.body).toContain(draft.description);
      expect(saved[0]!.body).toContain(draft.acceptanceCriteria[0]!);
      continue;
    }
    const id = children[index]!.id;
    const child = (await getWorkItem(db, id))!;
    expect(child).toMatchObject({
      title: draft.title,
      state: plan ? "proposed" : "queued",
      issue: null,
      linearIssueId: null,
    });
    expect(saved[0]!.body).toContain("/dashboard/issues/" + child.key);
    expect(await db.run((q) => workStartSteps(q, id))).toMatchObject({
      proposedBy: origin.startedBy,
      repository: origin.repository,
    });
    if (index)
      expect(await db.run((q) => listItemBlockerNodesSteps(q, { id }))).toEqual([
        { kind: "item", ref: children[0]!.id },
      ]);
  }
  const clock = new FakeClock(now);
  const outbox = new OutboxDispatcher(db, clock, { claims: true });
  outbox.setHandler(async () => {});
  outbox.setTargetHandler(ISSUE_SOURCE_TARGET, deliver);
  for (let i = 0; i < 6; i++) {
    clock.advance(60000);
    await outbox.tick();
    await outbox.idle();
  }
  const outgoing = await listOutbox(db);
  expect(
    outgoing.filter((r) =>
      ["follow_ups", "linear.plan_project", "linear.sub_issues", "linear.split"].includes(r.op),
    ),
  ).toEqual([]);
  const updates = outgoing.filter((r) => r.target === ISSUE_SOURCE_TARGET);
  expect(updates.length).toBeGreaterThan(0);
  expect(updates.every((r) => r.status === "sent")).toBe(true);
}
