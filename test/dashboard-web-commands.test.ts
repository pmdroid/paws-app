import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, eq, like, sql } from "drizzle-orm";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindInstance,
  bindLinearSessionTask,
  claimNextJob,
  claimRun,
  commandDeliveryQueue,
  completeJob,
  enqueueCommandJob,
  failJob,
  getWorkItem,
  insertQueuedItem,
  openPawsStore,
  recordLinearInstallation,
  registerInstance,
  replaceWorkspaceRepositories,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { createExecutionControls, EXECUTION_CONTROL_JOB } from "../src/execution-controls";
import {
  getQuestion,
  handleQuestionAnswer,
  QUESTION_ANSWER_JOB,
  QUESTION_ANSWER_PATH,
  runQueuedAnswer,
  type QuestionAnswer,
} from "../src/questions";
import { createExecutionControlsFixturePg } from "./local/execution-controls";
import { pgliteServer, tempStore } from "./pglite";
import { openQuestionPg } from "./questions";
import { seed } from "./pglite-fixtures";

const LEASE_EXPIRED_MS = 10 * 60_000;

function jobs(db: Db, queue: string) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({ id: q.t.job.id, status: q.t.job.status, payload: q.t.job.payload })
        .from(q.t.job)
        .where(like(q.t.job.queue, queue))
        .orderBy(asc(q.t.job.id)),
    ),
  );
}

function audits(db: Db, action: string) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({ subject: q.t.workspaceAccessAudit.subject })
        .from(q.t.workspaceAccessAudit)
        .where(eq(q.t.workspaceAccessAudit.action, action)),
    ),
  );
}

function setActive(db: Db, userId: string, active: number) {
  return seed(db, (q) =>
    q.orm
      .update(q.t.workspaceMember)
      .set({ active })
      .where(
        and(
          eq(q.t.workspaceMember.workspaceId, "workspace"),
          eq(q.t.workspaceMember.userId, userId),
        ),
      ),
  );
}

test("controls accepted on a web replica reach the owning worker once, even when the applying worker is replaced", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-web-controls-"));
  const server = await pgliteServer();
  const opened = await openPawsStore({ url: server.url, pgliteDir: "" });
  const fixture = await createExecutionControlsFixturePg(root, {
    queue: true,
    database: {
      db: server.store,
      close: async () => {
        await opened.close();
        await server.close();
      },
    },
  });
  try {
    const web = server.store;
    const worker = opened.store;
    const now = Date.now();
    const owner = await registerInstance(web, { role: "worker", host: "o", version: null, now });
    const applying = await registerInstance(web, { role: "worker", host: "b", version: null, now });
    bindInstance(worker, applying.id);
    await claimRun(web, fixture.runId, owner.id);
    const workerControls = createExecutionControls({
      db: worker,
      bus: fixture.orchestrator.bus,
      getPort: () => fixture.port,
    });
    const work = async (at = Date.now()) => {
      const job = await claimNextJob(worker, {
        workerId: "worker-b",
        queues: [EXECUTION_CONTROL_JOB],
        now: at,
      });
      expect(job).not.toBeNull();
      const outcome = await workerControls.runQueued(job!);
      if (outcome === "applied") expect(await completeJob(worker, job!, at)).toBe(true);
      return outcome;
    };
    const send = async (
      action: string,
      identity = "member",
      shown?: { workItemId: string; version: number },
    ) => {
      const response = await fixture.call(
        action,
        identity,
        "controlled",
        {},
        shown ?? (await fixture.snapshot()),
      );
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ applied: false, queued: true });
    };
    const statuses = async () => (await jobs(web, EXECUTION_CONTROL_JOB)).map((job) => job.status);

    // A replayed request shares one job; another member's Pause is its own request.
    const shown = await fixture.snapshot();
    await send("pause", "member", shown);
    await send("pause", "member", shown);
    expect((await getWorkItem(web, "controlled"))!.state).toBe("running");
    await send("pause", "admin", shown);
    expect(await statuses()).toEqual(["pending", "pending"]);

    // The first worker loses its lease mid-apply; the replacement applies the Pause once.
    const claimedAt = Date.now();
    const lost = await claimNextJob(worker, {
      workerId: "worker-a",
      queues: [EXECUTION_CONTROL_JOB],
      now: claimedAt,
    });
    const reclaimed = await claimNextJob(worker, {
      workerId: "worker-b",
      queues: [EXECUTION_CONTROL_JOB],
      now: claimedAt + LEASE_EXPIRED_MS,
    });
    expect(reclaimed?.id).toBe(lost!.id);
    expect(await workerControls.runQueued(reclaimed!)).toBe("applied");
    expect(await completeJob(worker, reclaimed!, claimedAt + LEASE_EXPIRED_MS)).toBe(true);
    expect((await getWorkItem(web, "controlled"))!.state).toBe("paused");
    expect(await jobs(web, commandDeliveryQueue(owner.id))).toHaveLength(1);
    expect(await workerControls.runQueued(lost!)).toBe("stale");
    expect(await work()).toBe("stale");
    expect(await audits(web, "execution.pause")).toHaveLength(1);
    expect(await statuses()).toEqual(["done", "cancelled"]);
    expect((await fixture.call("pause", "member", "controlled", {}, shown)).status).toBe(409);
    expect(await statuses()).toEqual(["done", "cancelled"]);

    // Bookkeeping that moves only the item version does not supersede the attempt.
    await send("resume");
    await seed(web, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ version: sql`${q.t.workItem.version} + 1` })
        .where(eq(q.t.workItem.id, "controlled")),
    );
    expect(await work()).toBe("applied");
    expect((await getWorkItem(web, "controlled"))!.state).toBe("queued");

    // A Stop sent for a session generation that has since been superseded is stale.
    await send("stop");
    await seed(web, (q) =>
      q.orm
        .update(q.t.linearSession)
        .set({ generation: sql`${q.t.linearSession.generation} + 1` })
        .where(eq(q.t.linearSession.sessionId, "session-controlled")),
    );
    expect(await work()).toBe("stale");
    expect(await audits(web, "execution.stale")).toContainEqual({
      subject: "execution.stop:controlled",
    });
    expect((await getWorkItem(web, "controlled"))!.state).toBe("queued");

    // A member deactivated before the worker applies Stop is refused; the same request once
    // they are active again is checked afresh and applied once.
    const stopShown = await fixture.snapshot();
    await send("stop", "member", stopShown);
    await setActive(web, "member", 0);
    expect(await work()).toBe("denied");
    expect((await getWorkItem(web, "controlled"))!.state).toBe("queued");
    expect(await audits(web, "access.denied")).toContainEqual({
      subject: "execution.stop:controlled",
    });
    await setActive(web, "member", 1);
    const count = (await statuses()).length;
    await send("stop", "member", stopShown);
    expect(await statuses()).toHaveLength(count);
    expect(await work()).toBe("applied");
    expect((await getWorkItem(web, "controlled"))!.state).toBe("cancelled");
    expect((await statuses()).at(-1)).toBe("done");
    expect(await audits(web, "execution.stop")).toHaveLength(1);
  } finally {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an answer accepted on a web replica is applied once by a worker that re-checks the answerer", async () => {
  const { db, close } = await tempStore();
  const now = Date.now();
  try {
    const item = await insertQueuedItem(db, {
      id: "PAS-1003",
      sessionKey: "ses_1",
      title: "Policy",
    });
    await beginImplementRun(db, item.id, now - 10);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const question = await openQuestionPg(db, {
      itemId: item.id,
      sessionId: "ses_1",
      body: "Which way?",
      options: ["Fix the policy", "Add script alias"],
      now,
    });
    await recordLinearInstallation(db, {
      sessionId: "ses_1",
      organizationId: "org",
      teamId: "team",
      oauthClientId: "client",
      appUserId: "app",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, "ses_1", item.delegationId);
    await seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: now }),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values([
          { id: "user-1", linearUserId: "linear-1", name: "Sam", email: "sam@example.com" },
          { id: "admin-1", linearUserId: "linear-2", name: "Ada", email: "ada@example.com" },
        ]),
    );
    let checkedAt = now;
    const member = (userId: string, active: boolean, role: "admin" | "member" = "member") =>
      syncWorkspaceMember(db, {
        workspaceId: "ws",
        userId,
        role,
        active,
        teamIds: ["team"],
        now: ++checkedAt,
      });
    await member("admin-1", true, "admin");
    await member("user-1", true);
    await replaceWorkspaceRepositories(db, {
      workspaceId: "ws",
      actorId: "admin-1",
      repositories: [{ repository: "fixture/allowed", teamId: "team" }],
      now,
    });
    const submitted: string[] = [];
    const web = () =>
      handleQuestionAnswer(
        new Request(`https://paws.example${QUESTION_ANSWER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ questionId: question.id, answer: "Fix the policy" }),
        }),
        {
          store: db,
          principal: { workspaceId: "ws", userId: "user-1" },
          sessionIds: ["ses_1"],
          submit: async () => {
            throw new Error("a web replica must not apply answers");
          },
          queue: true,
        },
      );
    const response = await web();
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ ok: true, queued: true });
    expect((await web())?.status).toBe(200);
    expect(await jobs(db, QUESTION_ANSWER_JOB)).toHaveLength(1);
    expect((await getQuestion(db, question.id))?.status).toBe("open");

    let live = false;
    const submit: QuestionAnswer = async (input) => {
      if (!live) return "rejected";
      submitted.push(`${input.answeredBy} ${input.answer}`);
      await seed(db, (q) =>
        q.orm
          .update(q.t.question)
          .set({ status: "answered" })
          .where(eq(q.t.question.id, input.questionId)),
      );
      return "answered";
    };
    let at = Date.now();
    const work = async () => {
      at += LEASE_EXPIRED_MS;
      const job = await claimNextJob(db, {
        workerId: "worker",
        queues: [QUESTION_ANSWER_JOB],
        now: at,
      });
      expect(job).not.toBeNull();
      try {
        const outcome = await runQueuedAnswer(db, job!, submit);
        if (outcome === "answered") await completeJob(db, job!, at);
        return outcome;
      } catch (error) {
        await failJob(db, job!, error, { now: at });
        return "retry";
      }
    };
    const status = async () => (await jobs(db, QUESTION_ANSWER_JOB))[0]!.status;

    // The worker has no live agent yet: the open question keeps the answer queued for a retry.
    expect(await work()).toBe("retry");
    expect(await status()).toBe("pending");

    // The answerer loses access before the worker applies it: refused, nothing submitted.
    await member("user-1", false);
    expect(await work()).toBe("rejected");
    expect(await status()).toBe("cancelled");
    expect(submitted).toEqual([]);

    // Sent again once they are back, the same answer is checked afresh and applied once.
    await member("user-1", true);
    live = true;
    expect((await web())?.status).toBe(200);
    expect(await status()).toBe("pending");
    expect(await work()).toBe("answered");
    expect(await status()).toBe("done");
    expect((await web())?.status).toBe(409);
    expect(await jobs(db, QUESTION_ANSWER_JOB)).toHaveLength(1);
    expect(submitted).toEqual(["linear-1 Fix the policy"]);

    // An answer for a question answered elsewhere before the worker ran is dropped.
    const other = await openQuestionPg(db, {
      itemId: item.id,
      sessionId: "ses_1",
      body: "Which branch?",
      options: ["main", "next"],
      now,
    });
    await enqueueCommandJob(db, {
      queue: QUESTION_ANSWER_JOB,
      jobKey: "superseded",
      payload: { questionId: other.id, answer: "main", workspaceId: "ws", userId: "user-1" },
      now: at,
      runAt: at,
    });
    await seed(db, (q) =>
      q.orm.update(q.t.question).set({ status: "answered" }).where(eq(q.t.question.id, other.id)),
    );
    expect(await work()).toBe("rejected");
    expect(submitted).toHaveLength(1);
  } finally {
    await close();
  }
});
