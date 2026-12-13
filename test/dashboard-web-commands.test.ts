import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, eq, like } from "drizzle-orm";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindInstance,
  bindLinearSessionTask,
  claimNextJob,
  claimRun,
  commandDeliveryQueue,
  completeJob,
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
  applyQueuedAnswer,
  getQuestion,
  handleQuestionAnswer,
  QUESTION_ANSWER_JOB,
  QUESTION_ANSWER_PATH,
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

    const shown = await fixture.snapshot();
    const paused = await fixture.call("pause", "member", "controlled", {}, shown);
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ applied: true, queued: true });
    expect((await fixture.call("pause", "member", "controlled", {}, shown)).status).toBe(200);
    expect((await getWorkItem(web, "controlled"))!.state).toBe("running");
    expect(await jobs(web, EXECUTION_CONTROL_JOB)).toHaveLength(1);

    const claimedAt = Date.now();
    const lost = await claimNextJob(worker, {
      workerId: "worker-a",
      queues: [EXECUTION_CONTROL_JOB],
      now: claimedAt,
    });
    expect(lost).not.toBeNull();
    expect(
      await claimNextJob(worker, {
        workerId: "worker-b",
        queues: [EXECUTION_CONTROL_JOB],
        now: claimedAt,
      }),
    ).toBeNull();
    const reclaimed = await claimNextJob(worker, {
      workerId: "worker-b",
      queues: [EXECUTION_CONTROL_JOB],
      now: claimedAt + LEASE_EXPIRED_MS,
    });
    expect(reclaimed?.id).toBe(lost!.id);
    expect(await workerControls.applyQueued(reclaimed!.payload)).toBe("applied");
    await completeJob(worker, reclaimed!, claimedAt + LEASE_EXPIRED_MS);
    expect((await getWorkItem(web, "controlled"))!.state).toBe("paused");
    expect(await jobs(web, commandDeliveryQueue(owner.id))).toHaveLength(1);

    expect(await workerControls.applyQueued(lost!.payload)).toBe("stale");
    expect(await audits(web, "execution.pause")).toHaveLength(1);

    const pausedAt = await fixture.snapshot();
    expect((await fixture.call("resume", "member", "controlled", {}, pausedAt)).status).toBe(200);
    expect((await fixture.call("stop", "member", "controlled", {}, pausedAt)).status).toBe(200);
    const [resume, staleStop] = (await jobs(web, EXECUTION_CONTROL_JOB)).slice(1);
    expect(await workerControls.applyQueued(resume!.payload)).toBe("applied");
    expect(await workerControls.applyQueued(staleStop!.payload)).toBe("stale");
    expect((await getWorkItem(web, "controlled"))!.state).not.toBe("cancelled");

    const resumed = await fixture.snapshot();
    expect((await fixture.call("stop", "member", "controlled", {}, resumed)).status).toBe(200);
    const stop = (await jobs(web, EXECUTION_CONTROL_JOB)).at(-1)!;
    await setActive(web, "member", 0);
    expect(await workerControls.applyQueued(stop.payload)).toBe("denied");
    expect((await getWorkItem(web, "controlled"))!.state).not.toBe("cancelled");
    expect(await audits(web, "access.denied")).toContainEqual({
      subject: "execution.stop:controlled",
    });

    await setActive(web, "member", 1);
    expect(await workerControls.applyQueued(stop.payload)).toBe("applied");
    expect((await getWorkItem(web, "controlled"))!.state).toBe("cancelled");
    expect(await workerControls.applyQueued(stop.payload)).toBe("stale");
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
    const queued = await jobs(db, QUESTION_ANSWER_JOB);
    expect(queued).toHaveLength(1);
    expect((await getQuestion(db, question.id))?.status).toBe("open");

    const submit: QuestionAnswer = async (input) => {
      submitted.push(`${input.answeredBy} ${input.answer}`);
      await seed(db, (q) =>
        q.orm
          .update(q.t.question)
          .set({ status: "answered" })
          .where(eq(q.t.question.id, input.questionId)),
      );
      return "answered";
    };
    await member("user-1", false);
    expect(await applyQueuedAnswer(db, queued[0]!.payload, submit)).toBe("rejected");
    expect(submitted).toEqual([]);
    await member("user-1", true);
    expect(await applyQueuedAnswer(db, queued[0]!.payload, submit)).toBe("answered");
    expect(await applyQueuedAnswer(db, queued[0]!.payload, submit)).toBe("rejected");
    expect(submitted).toEqual(["linear-1 Fix the policy"]);
  } finally {
    await close();
  }
});
