import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { formatEvidenceSummary } from "../src/closeout";
import {
  applyWorkItemEvent,
  beginImplementRun,
  countLinearRequest,
  enqueueJob,
  enqueueOutbox,
  enterMergeQueue,
  joinMergeQueue,
  getWorkItem,
  insertQueuedItem,
  putWorkspaceUser,
  saveTaskBlocks,
  saveWorkItemLinearProject,
  type Db,
} from "../src/db";
import { elicitationBody } from "../src/questions";
import { openQuestionPg } from "./questions";
import {
  parseIssueDetailResponse,
  parseIssueListResponse,
  parseMergeQueueResponse,
  parseOverviewResponse,
  parseQuestionListResponse,
  statusIntegrity,
} from "../src/dashboard/src/contract";
import { render } from "../src/dashboard/src/client/render";
import { handleStatusRequest } from "../src/dashboard";
import { tempStore } from "./pglite";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const NOW = 1_700_000_000_000;

function updateItem(db: Db, id: string, set: { linearIdentifier?: string; ownerUserId?: string }) {
  return db.run((q) => q.exec(q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, id))));
}

test("fake e2e rows show up on the issue, question and merge queue resources as live work", async () => {
  const { db, close } = await tempStore();
  try {
    const waiting = await insertQueuedItem(db, {
      id: "01WAITINGITEM",
      title: "Export rows",
      sessionKey: "ses_1",
      branchName: "paws/ENG-2",
      now: NOW,
    });
    const merging = await insertQueuedItem(db, {
      id: "01MERGINGITEM",
      title: "Export the header",
      sessionKey: "ses_1",
      branchName: "paws/ENG-3",
      now: NOW,
    });
    await updateItem(db, waiting.id, { linearIdentifier: "ENG-2" });
    await updateItem(db, merging.id, { linearIdentifier: "ENG-3" });
    await db.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 0 }),
      ),
    );
    const userId = await putWorkspaceUser(db, {
      id: "user",
      linearUserId: "linear-user",
      name: "Ada Owner",
      email: "ada@example.test",
    });
    await updateItem(db, waiting.id, { ownerUserId: userId });
    await saveWorkItemLinearProject(db, waiting.id, {
      id: "linear-exports",
      name: "Exports",
    });
    await saveTaskBlocks(
      db,
      [merging.linearIssueId!],
      [
        {
          blockerLinearIssueId: waiting.linearIssueId!,
          blockedLinearIssueId: merging.linearIssueId!,
        },
      ],
    );

    const parked = await beginImplementRun(db, waiting.id, NOW);
    await applyWorkItemEvent(db, waiting.id, "blocking_question");
    await beginImplementRun(db, merging.id, NOW);
    await enterMergeQueue(db, merging.id, {
      phase: "merge_queue",
      baseSha: BASE,
      wipCommit: HEAD,
    });
    await joinMergeQueue(db, {
      itemId: merging.id,
      repository: "pmdroid/paws-demo",
      now: 1,
    });
    const open = await getWorkItem(db, waiting.id);
    expect(open?.state).toBe("awaiting_input");
    const question = await openQuestionPg(db, {
      itemId: waiting.id,
      runId: parked.run.id,
      sessionId: "ses_1",
      body: "Include archived rows?",
      options: ["yes", "no"],
      now: NOW,
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses_1",
      idempotencyKey: `ask:${question.id}`,
      payload: {
        sessionId: "ses_1",
        body: elicitationBody("Include archived rows?"),
        options: ["yes", "no"],
      },
      now: NOW,
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_1",
      idempotencyKey: `${parked.run.id}:thought`,
      payload: { sessionId: "ses_1", kind: "thought", body: "Need a product decision." },
      now: NOW,
    });
    const summary = formatEvidenceSummary({
      outcome: "accepted",
      taskId: "ENG-3",
      base: BASE,
      head: HEAD,
      fixAttempts: 1,
      evaluations: 2,
      exitCode: 0,
      decision: {
        specVersion: "0.1",
        decision: "accepted",
        gate: "beforePR",
        base: BASE,
        head: HEAD,
        message: "fresh evidence",
        candidate: {
          task: "ENG-3",
          session: "impl-session",
          model: "claude",
          provider: "anthropic",
        },
        policy: { path: ".agents/closeout.yaml", digest: null, absent: false },
        items: [
          { id: "typecheck", kind: "command", state: "passed", message: "exited 0" },
          {
            id: "adversarial-review",
            kind: "review",
            state: "passed",
            message: "no failing findings",
          },
        ],
        warnings: [],
      },
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_1",
      idempotencyKey: `${merging.id}:verdict:${HEAD}:accepted`,
      payload: { sessionId: "ses_1", kind: "response", body: summary },
      now: NOW,
    });
    await enqueueJob(db, {
      queue: "github.merge",
      jobKey: `merge:${merging.id}:${HEAD}`,
      payload: { itemId: merging.id, summary: `${summary}\nCaller attempt: 2`, head: HEAD },
      now: NOW,
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_1",
      idempotencyKey: `${merging.id}:pr:4`,
      payload: {
        sessionId: "ses_1",
        kind: "response",
        body: "Opened https://github.com/pmdroid/paws-demo/pull/4.",
      },
      now: NOW,
    });

    const read = async (path: string) => {
      const response = await handleStatusRequest(new Request(`http://127.0.0.1${path}`), {
        store: db,
        env: {},
      });
      expect(response?.status).toBe(200);
      return (await response?.json()) as unknown;
    };
    const body = await read("/api/issues");
    const list = parseIssueListResponse(body);
    if (!list.ok) throw new Error(list.error);
    const questions = parseQuestionListResponse(await read("/api/questions"));
    if (!questions.ok) throw new Error(questions.error);
    const queue = parseMergeQueueResponse(await read("/api/merge-queue"));
    if (!queue.ok) throw new Error(queue.error);
    const details = [];
    for (const issue of list.response.issues) {
      const detail = parseIssueDetailResponse(await read(`/api/issues/${issue.id}`));
      if (!detail.ok) throw new Error(detail.error);
      details.push(detail.response);
    }
    const records = {
      items: details.map((detail) => detail.issue),
      runs: details.flatMap((detail) => detail.runs),
      verdicts: details.flatMap((detail) => detail.verdicts),
      questions: questions.response.questions,
      mergeQueue: queue.response.entries,
    };
    expect(statusIntegrity(records)).toEqual([]);
    expect(list.response.source).toBe("live");
    expect(JSON.stringify(body)).not.toContain("Audit log export");
    expect(records.items.map((item) => item.id)).not.toContain("01WAITINGITEM");
    expect(records.runs.map((run) => run.itemId)).not.toContain("01MERGINGITEM");

    const rows = records.items.map((item) => [item.id, item.state, item.owner, item.project]);
    expect(rows).toEqual([
      ["ENG-2", "awaiting_input", "Ada Owner", { id: "linear-exports", name: "Exports" }],
      ["ENG-3", "merge_queue", null, null],
    ]);
    expect(records.items.find((item) => item.id === "ENG-2")?.blockers).toEqual([]);
    expect(records.items.find((item) => item.id === "ENG-3")?.blockers).toEqual(["ENG-2"]);

    const parkedRun = records.runs.find((run) => run.itemId === "ENG-2");
    expect(parkedRun?.state).toBe("awaiting_input");
    expect(parkedRun?.activity.some((line) => line.text === "Need a product decision.")).toBe(true);
    expect(records.runs.some((run) => run.itemId === "ENG-3")).toBe(true);

    expect(records.questions.map((entry) => entry.title)).toEqual(["Include archived rows?"]);
    expect(records.questions[0]?.itemId).toBe("ENG-2");
    expect(records.questions[0]?.options).toEqual(["yes", "no"]);
    expect(records.questions[0]?.runId).toBe(parked.run.id);

    const verdict = records.verdicts.find((entry) => entry.itemId === "ENG-3");
    expect(verdict?.decision).toBe("accepted");
    expect(verdict?.checks.map((check) => check.id)).toEqual(["typecheck", "adversarial-review"]);
    expect(verdict?.headSha).toBe(HEAD);

    expect(
      records.mergeQueue.map((entry) => [entry.position, entry.itemId, entry.repository]),
    ).toEqual([[1, "ENG-3", "pmdroid/paws-demo"]]);
    expect(records.items.find((item) => item.id === "ENG-3")?.pr?.number).toBe(4);

    const hidden = await handleStatusRequest(
      new Request("http://127.0.0.1/api/issues?engine=demo"),
      { store: db, env: {} },
    );
    const demo = (await hidden?.json()) as { source: string };
    expect(demo.source).toBe("live");
  } finally {
    await close();
  }
});

test("each task's detail on /api/issues/:id carries the Linear requests it made", async () => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "item-1", sessionKey: "ses_1", now: NOW });
    await insertQueuedItem(db, { id: "item-2", sessionKey: "ses_2", now: NOW });
    for (let request = 0; request < 3; request++) await countLinearRequest(db, "item-1");
    const requests: Record<string, number | undefined> = {};
    for (const id of ["item-1", "item-2"]) {
      const response = await handleStatusRequest(new Request(`http://127.0.0.1/api/issues/${id}`), {
        store: db,
        env: {},
      });
      const parsed = parseIssueDetailResponse(await response?.json());
      if (!parsed.ok) throw new Error(parsed.error);
      requests[id] = parsed.response.issue.linearRequests;
    }
    expect(requests).toEqual({ "item-1": 3, "item-2": 0 });
  } finally {
    await close();
  }
});

test("an empty live overview asks the operator to delegate a Linear issue", async () => {
  const { db, close } = await tempStore();
  try {
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/overview"), {
      store: db,
      env: {},
    });
    const parsed = parseOverviewResponse(await response?.json());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const view = render({
      route: { view: "overview" },
      phase: "ready",
      overview: parsed.response,
      error: null,
      engineUrl: "http://127.0.0.1:8787",
    });
    expect(parsed.response.source).toBe("live");
    expect(parsed.response.issues).toEqual([]);
    expect(view.top).not.toContain("Live");
    expect(view.top).not.toContain("Demo data");
    expect(view.content).toContain("No issues yet. Delegate an issue to Paws in Linear.");
  } finally {
    await close();
  }
});

test("a merge-queue item whose re-verify waits for a runner slot says it is next in line", async () => {
  const { db, close } = await tempStore();
  try {
    const merging = await insertQueuedItem(db, {
      id: "01MERGINGITEM",
      sessionKey: "ses_1",
      now: NOW,
    });
    await updateItem(db, merging.id, { linearIdentifier: "ENG-3" });
    await beginImplementRun(db, merging.id, NOW);
    await enterMergeQueue(db, merging.id, {
      phase: "merge_queue",
      baseSha: BASE,
      wipCommit: HEAD,
    });
    await joinMergeQueue(db, {
      itemId: merging.id,
      repository: "pmdroid/paws-demo",
      now: 1,
    });
    await applyWorkItemEvent(db, merging.id, "reverify_requested");
    await enqueueJob(db, {
      queue: "run.reverify",
      payload: {
        itemId: merging.id,
        capacityWait: { since: NOW, attempt: 1, runnerIds: ["agentbox"] },
      },
      now: NOW,
    });
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/merge-queue"), {
      store: db,
      env: {},
    });
    const parsed = parseMergeQueueResponse(await response?.json());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.entries.map((entry) => [entry.itemId, entry.detail])).toEqual([
      ["ENG-3", "Waiting for a runner slot (next in line)."],
    ]);
  } finally {
    await close();
  }
});
