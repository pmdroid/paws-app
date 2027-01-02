import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  isOver,
  isOverAt,
  whereOf,
  type Where,
  type WorkItemState,
  type WorkStep,
} from "../src/core";
import { getWorkItem } from "../src/db";
import { handleQuestionAnswer, QUESTION_ANSWER_PATH } from "../src/questions";
import { handleSessionMessage, SESSION_MESSAGE_PATH } from "../src/session-controls";
import { createExecutionControlsFixturePg } from "./local/execution-controls";
import { seed } from "./pglite-fixtures";
import { placeWork, walkTo } from "./place-work";
import { openQuestionPg } from "./questions";

const ID = "controlled";
const ACTIONS = ["pause", "resume", "stop", "restart_failed"] as const;
const LANDS: Record<(typeof ACTIONS)[number], Where> = {
  pause: "resume",
  resume: "slot",
  stop: "cancelled",
  restart_failed: "slot",
};
type Row = {
  state: WorkItemState;
  steps: WorkStep[];
  where: Where;
  controls: (typeof ACTIONS)[number][];
  message: number;
};
const ALL: WorkStep[] = ["implement", "closeout", "pull_request", "merge"];
const waiting = { controls: ["stop"], message: 202 } satisfies Partial<Row>;
const over = { controls: [], message: 409 } satisfies Partial<Row>;

/* Invariant: Every step where work can be, and what a person can do there. A control that is not listed is refused and
 * moves nothing. An answer starts a new turn wherever started work is.
 */
const TABLE: Row[] = [
  { state: "queued", steps: ["implement"], where: "slot", ...waiting },
  {
    state: "running",
    steps: ["implement"],
    where: "agent",
    controls: ["stop", "pause"],
    message: 200,
  },
  { state: "recovering", steps: ["implement", "closeout"], where: "interrupted", ...waiting },
  { state: "verifying", steps: ["closeout"], where: "closeout", ...waiting },
  { state: "merge_queue", steps: ["pull_request", "merge"], where: "delivery", ...waiting },
  { state: "awaiting_input", steps: ALL, where: "answer", ...waiting },
  { state: "paused", steps: ALL, where: "resume", controls: ["stop", "resume"], message: 202 },
  {
    state: "failed",
    steps: ALL,
    where: "retry",
    controls: ["stop", "restart_failed"],
    message: 409,
  },
  { state: "completed", steps: ["closeout"], where: "finished", ...over },
  { state: "merged", steps: ["merge"], where: "merged", ...over },
  { state: "cancelled", steps: ALL, where: "cancelled", ...over },
];

const admin = { workspaceId: "workspace", userId: "admin" };
const post = (path: string, body: unknown) =>
  new Request(`https://paws.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("every control at every step where work can be", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-controls-steps-"));
  const fixture = await createExecutionControlsFixturePg(root, { takesMessages: true });
  const { db, call, orchestrator } = fixture;
  const sessionId = (await getWorkItem(db, ID))!.sessionId;
  const where = async () => whereOf((await getWorkItem(db, ID))!);
  const at = async (state: WorkItemState, step: WorkStep) => {
    await seed(
      db,
      (q) => q.orm.delete(q.t.schedulerAdmission),
      (q) => q.orm.delete(q.t.job),
      (q) => q.orm.delete(q.t.question),
      (q) =>
        q.orm
          .update(q.t.workflowRun)
          .set({ closed: null, state: "running", endedAt: null })
          .where(eq(q.t.workflowRun.itemId, ID)),
    );
    // Why: Ended work has closed steps, so each row starts from work that runs.
    await placeWork(db, ID, "running", { cancelRequested: 0 });
    await walkTo(db, ID, state, step);
  };
  try {
    // Why: Work that no issue started belongs to one person, and that person can do everything.
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          linearIssueId: null,
          linearIdentifier: null,
          sessionKey: null,
          ownerUserId: "admin",
        })
        .where(eq(q.t.workItem.id, ID)),
    );
    for (const row of TABLE)
      for (const step of row.steps) {
        const place = `${row.where} at ${step}`;
        await at(row.state, step);
        const item = (await getWorkItem(db, ID))!;
        expect({ place, where: whereOf(item) }).toEqual({ place, where: row.where });
        if (!isOver(item)) expect({ place, step: item.at?.step }).toEqual({ place, step });
        const offered = (await (await call(undefined, "admin")).json()) as { actions: string[] };
        expect({ place, offered: offered.actions }).toEqual({ place, offered: row.controls });

        for (const action of ACTIONS) {
          await at(row.state, step);
          const taken = row.controls.includes(action);
          const { status } = await call(action, "admin");
          expect({ place, action, status, where: await where() }).toEqual({
            place,
            action,
            status: taken ? 200 : 409,
            where: taken ? LANDS[action] : row.where,
          });
        }

        await at(row.state, step);
        const said = await handleSessionMessage(
          post(SESSION_MESSAGE_PATH, { itemId: ID, message: "Hello", requestId: place }),
          {
            store: db,
            principal: admin,
            sessionIds: [],
            send: (input) => orchestrator.sendFromPaws(input),
          },
        );
        expect({ place, message: said?.status, where: await where() }).toEqual({
          place,
          message: row.message,
          where: row.where,
        });

        // Why: Work that ended has no open question.
        if (isOverAt(row.where)) continue;
        await at(row.state, step);
        const question = await openQuestionPg(db, {
          itemId: ID,
          sessionId,
          body: "Which?",
          options: ["This"],
          now: Date.now(),
        });
        const answered = await handleQuestionAnswer(
          post(QUESTION_ANSWER_PATH, { questionId: question.id, answer: "This" }),
          {
            store: db,
            principal: admin,
            sessionIds: [],
            submit: (input) => orchestrator.answerFromPaws(input),
          },
        );
        expect({ place, answer: answered?.status, where: await where() }).toEqual({
          place,
          answer: 200,
          where: "slot",
        });
      }
  } finally {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
