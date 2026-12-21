import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  changeWorkspaceWebhooksSteps,
  enqueueWorkspaceWebhookSteps,
  insertQueuedItem,
  listOutbox,
  syncWorkspaceMember,
  type Db,
  type WebhookDelivery,
} from "../src/db";
import { remindLinkAsk } from "../src/loop";
import {
  NEEDS_INPUT_PATH,
  answerQuestionSteps,
  askSteps,
  handleNeedsInput,
  openLinkAskSteps,
  type NeedsInputList,
} from "../src/questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const NOW = 1_700_000_000_000;

async function workspace(db: Db) {
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-1", linearUserId: "linear-1", name: "Sam", email: "sam@example.com" }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId: "user-1",
    role: "member",
    active: true,
    teamIds: [],
    now: NOW,
  });
  await db.transaction((q) =>
    changeWorkspaceWebhooksSteps(q, "ws", () => ({
      rows: [
        {
          id: "sub-1",
          url: "https://hooks.example/paws",
          projectId: null,
          events: ["question.opened", "question.answered"],
          revision: 1,
          verified: true,
          enabled: true,
          encryptedSecret: "sealed",
        },
      ],
      value: null,
    })),
  );
}

/** Work with no issue that Sam started. */
async function item(db: Db, id: string) {
  await insertQueuedItem(db, { id, title: `Work ${id}`, sessionKey: `ses-${id}` });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ ownerUserId: "user-1", linearIssueId: null, linearIdentifier: null, sessionKey: null })
      .where(eq(q.t.workItem.id, id)),
  );
  const row = await db.run((q) =>
    q.one(
      q.orm
        .select({ sessionId: q.t.workItem.sessionId })
        .from(q.t.workItem)
        .where(eq(q.t.workItem.id, id)),
    ),
  );
  return { itemId: id, runId: null, sessionId: row!.sessionId };
}

const webhooks = async (db: Db) =>
  (await listOutbox(db))
    .filter((row) => row.target === "webhook")
    .map((row) => ({ op: row.op, event: (row.payload as WebhookDelivery).event }));

const needsInput = async (db: Db) => {
  const response = (await handleNeedsInput(new Request(`https://paws.example${NEEDS_INPUT_PATH}`), {
    store: db,
    principal: { workspaceId: "ws", userId: "user-1" },
    sessionIds: [],
  }))!;
  return (await response.json()) as NeedsInputList;
};

test("a risk approval before the merge announces one waiting event and shows once in Needs your input", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const asker = await item(db, "native-1");
    const risk = await db.transaction((q) =>
      openLinkAskSteps(q, {
        asker,
        kind: "risk",
        head: "4b317d5aa",
        link: "https://paws.example/dashboard/issues/native-1#risk",
        detail: "A high-risk path changed.",
        answerers: [],
        now: NOW,
      }),
    );
    // The same opening queued again, as a retried step does, is still one event.
    await db.transaction((q) =>
      enqueueWorkspaceWebhookSteps(q, {
        type: "question.opened",
        itemId: "native-1",
        questionId: risk.question.id,
        now: NOW + 1,
      }),
    );
    const opened = await webhooks(db);
    expect(opened.map((row) => row.op)).toEqual(["question.opened"]);
    expect(opened[0]!.event.data).toMatchObject({
      item_id: "native-1",
      question_id: risk.question.id,
      answer_url: "/dashboard/issues/native-1#risk",
    });

    expect(await needsInput(db)).toEqual({
      count: 1,
      items: [
        {
          questionId: risk.question.id,
          itemId: "native-1",
          itemKey: "native-1",
          title: "Work native-1",
          wait: "risk",
          askedAt: NOW,
        },
      ],
    });

    // The 24-hour reminder notifies nobody new: work with no Linear session gets no Linear
    // reminder at all, and no second waiting event.
    expect(await remindLinkAsk(db, risk.question.id, NOW + 86_400_000)).toBe(false);
    expect(await webhooks(db)).toHaveLength(1);

    // Approving sends the clear once and no second opening, and the wait leaves the list.
    for (let attempt = 0; attempt < 2; attempt++)
      await db.transaction((q) =>
        answerQuestionSteps(q, risk.question.id, {
          answer: "Approve 4b317d5",
          answeredBy: "paws:user-1",
          now: NOW + 5,
        }),
      );
    expect((await webhooks(db)).map((row) => row.op)).toEqual([
      "question.opened",
      "question.answered",
    ]);
    expect(await needsInput(db)).toEqual({ count: 0, items: [] });
  } finally {
    await close();
  }
});

test("push and policy outages and a GitHub sign-in send no waiting event and are not listed", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    for (const [id, kind] of [
      ["native-1", "push-outage"],
      ["native-2", "policy-outage"],
      ["native-3", "github-auth"],
    ] as const) {
      const asker = await item(db, id);
      await db.transaction((q) => askSteps(q, asker, kind, "Paws waits.", { now: NOW }));
    }
    expect(await webhooks(db)).toEqual([]);
    expect(await needsInput(db)).toEqual({ count: 0, items: [] });
  } finally {
    await close();
  }
});
