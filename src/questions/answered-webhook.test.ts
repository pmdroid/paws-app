import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  changeWorkspaceWebhooksSteps,
  insertQueuedItem,
  listOutbox,
  type WebhookDelivery,
} from "../db";
import { tempStore } from "../../test/pglite";
import { answerQuestionSteps, askSteps } from "./lifecycle";
import { openLinkAskSteps } from "./link-ask";
import { ASK_TEAM_REASON } from "./store";

const NOW = 1_700_000_000_000;
const ISSUE = "22222222-2222-4222-8222-000000000001";

test("answering a blocking question queues question.answered once, and other question kinds queue nothing", async () => {
  const { db, close } = await tempStore();
  try {
    const workspaceId = randomUUID();
    await insertQueuedItem(db, { id: "item-1", sessionKey: "ses-1" });
    await db.transaction(function* (q) {
      const { workspace, linearSession, workItem } = q.t;
      yield* q.exec(
        q.orm
          .insert(workspace)
          .values({ id: workspaceId, linearOrganizationId: "o1", name: "w1", createdAt: 0 }),
      );
      yield* q.exec(
        q.orm
          .insert(linearSession)
          .values({
            sessionId: "ses-1",
            issueId: ISSUE,
            organizationId: "o1",
            teamId: "t1",
            createdAt: 1,
          })
          .onConflictDoUpdate({
            target: linearSession.sessionId,
            set: { issueId: ISSUE, organizationId: "o1", teamId: "t1" },
          }),
      );
      yield* q.exec(
        q.orm
          .update(workItem)
          .set({ linearIdentifier: "EX-1", linearIssueId: ISSUE })
          .where(eq(workItem.id, "item-1")),
      );
      // A verified, enabled subscription with no project, as the settings page stores it.
      yield* changeWorkspaceWebhooksSteps(q, workspaceId, () => ({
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
      }));
    });
    const asker = { itemId: "item-1", runId: "run-1", sessionId: "ses-1" };
    const webhooks = async () =>
      (await listOutbox(db))
        .filter((row) => row.target === "webhook")
        .map((row) => ({ op: row.op, event: (row.payload as WebhookDelivery).event }));

    const asked = await db.transaction((q) =>
      askSteps(q, asker, "agent", "Private question text", { reason: ASK_TEAM_REASON, now: NOW }),
    );
    expect((await webhooks()).map((row) => row.op)).toEqual(["question.opened"]);

    const answer = () =>
      db.transaction((q) =>
        answerQuestionSteps(q, asked.question.id, {
          answer: "Private answer text",
          answeredBy: "linear-user-1",
          now: NOW + 10,
        }),
      );
    expect((await answer())?.status).toBe("answered");
    expect(await answer()).toBeNull();

    const rows = await webhooks();
    expect(rows.map((row) => row.op)).toEqual(["question.opened", "question.answered"]);
    expect(rows[1]!.event).toEqual({
      version: 1,
      id: expect.stringMatching(/^[0-9a-f]{64}$/),
      type: "question.answered",
      occurred_at: new Date(NOW + 10).toISOString(),
      workspace_id: workspaceId,
      project_id: null,
      data: {
        item_id: "item-1",
        item_key: "EX-1",
        item_url: "/dashboard/issues/item-1",
        issue_id: ISSUE,
        issue_key: "EX-1",
        question_id: asked.question.id,
        url: "https://linear.app/issue/EX-1",
      },
    });
    expect(rows[1]!.event.id).not.toBe(rows[0]!.event.id);
    expect(JSON.stringify(rows)).not.toContain("Private");

    // A wait that never announced question.opened does not announce an answer either.
    const wait = await db.transaction((q) =>
      askSteps(q, asker, "time-limit", "Keep going?", { now: NOW + 20 }),
    );
    await db.transaction((q) =>
      answerQuestionSteps(q, wait.question.id, {
        answer: "yes",
        answeredBy: "linear-user-1",
        now: NOW + 30,
      }),
    );
    expect(await webhooks()).toHaveLength(2);
  } finally {
    await close();
  }
});

test("a blocked Closeout and spent review rounds use the same waiting event; other link asks don't", async () => {
  const { db, close } = await tempStore();
  try {
    const workspaceId = randomUUID();
    for (const [id, session, issue, key] of [
      ["item-1", "ses-1", ISSUE, "EX-1"],
      ["item-2", "ses-2", "22222222-2222-4222-8222-000000000002", "EX-2"],
      ["item-3", "ses-3", "22222222-2222-4222-8222-000000000003", "EX-3"],
    ] as const) {
      await insertQueuedItem(db, { id, sessionKey: session });
      await db.transaction(function* (q) {
        const { linearSession, workItem } = q.t;
        yield* q.exec(
          q.orm
            .insert(linearSession)
            .values({
              sessionId: session,
              issueId: issue,
              organizationId: "o1",
              teamId: "t1",
              createdAt: 1,
            })
            .onConflictDoUpdate({
              target: linearSession.sessionId,
              set: { issueId: issue, organizationId: "o1", teamId: "t1" },
            }),
        );
        yield* q.exec(
          q.orm
            .update(workItem)
            .set({ linearIdentifier: key, linearIssueId: issue })
            .where(eq(workItem.id, id)),
        );
      });
    }
    await db.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: workspaceId, linearOrganizationId: "o1", name: "w1", createdAt: 0 }),
      );
      yield* changeWorkspaceWebhooksSteps(q, workspaceId, () => ({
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
      }));
    });
    const webhooks = async () =>
      (await listOutbox(db))
        .filter((row) => row.target === "webhook")
        .map((row) => ({ op: row.op, event: (row.payload as WebhookDelivery).event }));
    const help = await db.transaction((q) =>
      askSteps(
        q,
        { itemId: "item-1", runId: null, sessionId: "ses-1" },
        "closeout-help",
        "Closeout recovery is spent. How should Paws go on?",
        { options: ["Try again", "Stop"], now: NOW },
      ),
    );
    const link = (itemId: string, sessionId: string, kind: "rounds" | "bypass") =>
      db.transaction((q) =>
        openLinkAskSteps(q, {
          asker: { itemId, runId: null, sessionId },
          kind,
          head: "4b317d5aa",
          link: `https://paws.example/dashboard/issues/${itemId}`,
          detail: "Decide in Paws.",
          answerers: [],
          now: NOW + 1,
        }),
      );
    const rounds = await link("item-2", "ses-2", "rounds");
    await link("item-3", "ses-3", "bypass");
    const opened = await webhooks();
    expect(opened.map((row) => [row.op, row.event.data.item_id])).toEqual([
      ["question.opened", "item-1"],
      ["question.opened", "item-2"],
    ]);
    expect(opened[0]!.event.data).toMatchObject({
      question_id: help.question.id,
      answer_url: `/dashboard/questions/${help.question.id}`,
    });
    expect(opened[1]!.event.data.question_id).toBe(rounds.question.id);

    // Deciding the rounds sends its clear once, and no second opening.
    for (let attempt = 0; attempt < 2; attempt++)
      await db.transaction((q) =>
        answerQuestionSteps(q, rounds.question.id, {
          answer: "Stop",
          answeredBy: "linear-user-1",
          now: NOW + 5,
        }),
      );
    expect((await webhooks()).map((row) => [row.op, row.event.data.item_id])).toEqual([
      ["question.opened", "item-1"],
      ["question.opened", "item-2"],
      ["question.answered", "item-2"],
    ]);
  } finally {
    await close();
  }
});
