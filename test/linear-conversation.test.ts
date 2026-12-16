import { eq, ne, sql } from "drizzle-orm";
import { tickWithRestartsPg as tickWithRestarts } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { copyMigratedPglite } from "./pglite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  getConversation,
  listOutbox,
  saveConversation,
  getTaskMode,
  getLinearSession,
  getWorkItem,
  listPendingLinearTurns,
  openPawsStore,
  type Db,
  type Q,
} from "../src/db";
import { findOpenQuestion } from "../src/questions";
import { worktreePath } from "../src/acp";
import { createFakeTracker, createInboxStore, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator, itemPathId } from "../src/loop";

function rows<R>(db: Db, query: (q: Q) => PromiseLike<R[]>): Promise<R[]> {
  return db.run((q) => q.all(query(q)));
}

function workItemIds(db: Db) {
  return rows(db, (q) => q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem));
}

function workItems(db: Db) {
  return rows(db, (q) => q.orm.select().from(q.t.workItem).orderBy(q.t.workItem.position));
}

function stopReceipts(db: Db) {
  return rows(db, (q) => q.orm.select().from(q.t.linearStopReceipt));
}

function ddl(db: Db, statement: ReturnType<typeof sql>) {
  return db.run((q) => q.exec(q.orm.execute(statement)));
}

const agent = new URL("./fixtures/brief-agent.ts", import.meta.url).pathname;
// The fixture agents never answer a cancel, so the default 2 s grace is only wall-clock wait
// before the SIGKILL these tests check, paid once to cancel and again in teardown.
const CANCEL_GRACE_MS = 250;
const policy = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: conversation-review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    independence:
      differentSession: true
      differentModel: true
    failOn: P1
`;

function event(
  key: string,
  body: string | null,
  at = 2,
  signal: string | null = null,
): AcceptedLinearEvent {
  return {
    dedupeKey: key,
    deliveryId: null,
    source: "webhook",
    action: body === null && signal === null ? "created" : "prompted",
    sessionId: "session",
    issueId: "issue",
    activityId: body === null ? null : key,
    body,
    signal,
    updatedAtMs: at,
    payload: JSON.stringify({
      promptContext: "INITIAL_CONTEXT",
      agentSession: { id: "session", creator: { id: "human" } },
    }),
  };
}

async function fixture(
  hang: "implement" | "review" | "classify" | null,
  taskModes = false,
  children = false,
  initialMode: "answer" | "artifact" = "answer",
) {
  const root = mkdtempSync(join(tmpdir(), "paws-conversation-"));
  const pawsRoot = join(root, "paws");
  const source = join(root, "source");
  const evidence = join(root, "prompts.jsonl");
  const pgliteDir = join(root, "pglite");
  mkdirSync(source);
  mkdirSync(pawsRoot);
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" }).toString().trim();
  git("init", "-b", "main", source);
  mkdirSync(join(source, ".agents", "skills", "review"), { recursive: true });
  writeFileSync(join(source, ".agents", "closeout.yaml"), policy);
  writeFileSync(
    join(source, ".agents", "skills", "review", "SKILL.md"),
    "Review supplied instructions.",
  );
  git("-C", source, "add", ".");
  git(
    "-C",
    source,
    "-c",
    "user.name=Paws Test",
    "-c",
    "user.email=paws@example.com",
    "commit",
    "-m",
    "Seed",
  );
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-1",
      title: "Conversation",
      description: "Required output: `INITIAL`",
      subIssues: children
        ? [
            { linearIssueId: "first", identifier: "ENG-2", title: "First change" },
            { linearIssueId: "second", identifier: "ENG-3", title: "Second change" },
          ]
        : [],
    },
  ]);
  await copyMigratedPglite(pgliteDir);
  let database = await openPawsStore({ url: null, pgliteDir });
  let db = database.store;
  let jobs = new JobLoop(db, systemClock);
  let outbox = new OutboxDispatcher(db, systemClock);
  let didHang = false;
  const starts: string[] = [];
  const launch = (input: { purpose: string; role: string }) => {
    let behavior = "";
    if (input.purpose === hang && !didHang) {
      behavior = "hang";
      didHang = true;
    }
    if (
      input.purpose === "implement" &&
      starts.includes("implement") &&
      existsSync(evidence + ".descendant")
    )
      expect(running(Number(readFileSync(evidence + ".descendant", "utf8")))).toBe(false);
    if (taskModes && (input.purpose === "classify" || input.purpose === initialMode)) {
      const path = join(root, `${starts.length}.script.json`);
      writeFileSync(
        path,
        JSON.stringify({
          steps: [
            ...(behavior ? [{ type: "hang" }] : []),
            ...(input.purpose === initialMode
              ? [
                  {
                    type: "update",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "ANSWER_OBSERVATION" },
                    },
                  },
                  {
                    type: "update",
                    update: {
                      sessionUpdate: "agent_thought_chunk",
                      content: { type: "text", text: "PRIVATE_ANSWER_HIDDEN" },
                    },
                  },
                  { type: "ask_team", question: "What should I explain?", options: [] },
                ]
              : []),
            {
              type: "update",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text:
                    input.purpose === "classify"
                      ? JSON.stringify({
                          mode: starts.includes(initialMode) ? "code" : initialMode,
                        })
                      : "Complete answer",
                },
              },
            },
            { type: "end" },
          ],
        }),
      );
      starts.push(input.purpose);
      return {
        command: process.execPath,
        args: [
          new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname,
          join(root, `${starts.length}.result.json`),
          path,
        ],
        env: process.env,
        cancelGraceMs: CANCEL_GRACE_MS,
      };
    }
    starts.push(input.purpose);
    return {
      command: process.execPath,
      args: [agent, input.purpose, evidence, input.role, behavior],
      env: process.env,
      cancelGraceMs: CANCEL_GRACE_MS,
    };
  };
  const options = () => ({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    tracker,
    pawsRoot,
    home: root,
    repositories: [{ owner: "acme", repo: "widgets", remoteUrl: source }],
    launch,
    linearTaskModes: taskModes,
  });
  let orchestrator = attachOrchestrator(options());
  return {
    root,
    pawsRoot,
    evidence,
    tracker,
    starts,
    get db() {
      return db;
    },
    get jobs() {
      return jobs;
    },
    get orchestrator() {
      return orchestrator;
    },
    async item() {
      return (await getWorkItem(db, (await getLinearSession(db, "session"))!.activeItemId!))!;
    },
    prompts() {
      return existsSync(evidence)
        ? readFileSync(evidence, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { purpose: string; prompt: string })
        : [];
    },
    async reopen() {
      await database.close();
      database = await openPawsStore({ url: null, pgliteDir });
      db = database.store;
      jobs = new JobLoop(db, systemClock);
      outbox = new OutboxDispatcher(db, systemClock);
      orchestrator = attachOrchestrator(options());
    },
    async close() {
      await orchestrator.shutdown();
      await database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function running(pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Fixture condition did not arrive");
}

for (const phase of ["implement", "review"] as const) {
  test(`ordinary update interrupts ${phase}, joins cleanup and resumes full context after restart`, async () => {
    const f = await fixture(phase);
    try {
      await f.orchestrator.onLinearEvent(event("created", null, 1));
      const first = tickWithRestarts(f.jobs, f.orchestrator, f.db);
      await until(() => f.prompts().some((row) => row.purpose === phase));
      if (phase === "implement") await until(() => existsSync(f.evidence + ".descendant"));
      const updates = Promise.all([
        f.orchestrator.onLinearEvent(event("update-one", "FIRST_UPDATE", 2)),
        f.orchestrator.onLinearEvent(event("update-two", "SECOND_UPDATE", 3)),
      ]);
      await Promise.all([first, updates]);
      const original = await f.item();
      expect(original.state).toBe("queued");
      expect((await listPendingLinearTurns(f.db, "session")).map((turn) => turn.body)).toEqual([
        "FIRST_UPDATE",
        "SECOND_UPDATE",
      ]);
      if (phase === "implement")
        expect(running(Number(readFileSync(f.evidence + ".descendant", "utf8")))).toBe(false);
      expect((await getConversation(f.db, original.id)).entries).not.toContain("PRIVATE_HIDDEN");
      await f.reopen();
      await tickWithRestarts(f.jobs, f.orchestrator, f.db);
      expect((await f.item()).id).toBe(original.id);
      expect((await f.item()).state).toBe("merge_queue");
      const prompt = f
        .prompts()
        .filter((row) => row.purpose === "implement")
        .at(-1)!.prompt;
      expect(prompt).toContain("INITIAL_CONTEXT");
      expect(prompt).toContain("FIRST_UPDATE");
      expect(prompt).toContain("SECOND_UPDATE");
      expect(prompt).not.toContain("PRIVATE_HIDDEN");
      if (phase === "implement") {
        expect(prompt).toContain("PUBLIC_OBSERVATION");
        expect(prompt).toContain("PUBLIC_TOOL_RESULT");
        expect(
          existsSync(join(worktreePath(f.pawsRoot, itemPathId(original)), "old-writes.txt")),
        ).toBe(true);
      }
      expect(await listPendingLinearTurns(f.db, "session")).toEqual([]);
      const count = f.starts.length;
      await f.orchestrator.onLinearEvent(event("update-two", "SECOND_UPDATE", 3));
      expect(f.starts.length).toBe(count);
      expect((await f.item()).state).toBe("merge_queue");
    } finally {
      await f.close();
    }
  }, 30000);
}

test("new prompt after completion creates a new task and preserves the terminal task and source issue", async () => {
  const f = await fixture(null);
  try {
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    const original = await f.item();
    await saveConversation(
      f.db,
      original.id,
      JSON.stringify([
        {
          kind: "request",
          body: "Closeout rejected.\n- review conversation-review P1 at result.txt: Append the required fixed suffix.",
        },
      ]),
      null,
    );
    await applyWorkItemEvent(f.db, original.id, "closeout_accepted");
    await applyWorkItemEvent(f.db, original.id, "merge_accepted");
    expect((await getConversation(f.db, original.id)).entries).toContain(
      "Append the required fixed suffix.",
    );
    f.tracker.epics.set("issue", {
      ...f.tracker.epics.get("issue")!,
      description: "Required output: `INITIAL-fixed`",
    });
    await f.orchestrator.onLinearEvent(event("later", "ANOTHER_REQUEST", 4));
    const next = await f.item();
    expect(next.id).not.toBe(original.id);
    expect(next.linearIssueId).toBe(original.linearIssueId);
    expect(itemPathId(next)).not.toBe(itemPathId(original));
    expect((await getWorkItem(f.db, original.id))?.state).toBe("merged");
    await f.reopen();
    for (let attempt = 0; attempt < 3 && (await f.item()).state === "queued"; attempt++)
      await tickWithRestarts(f.jobs, f.orchestrator, f.db);
    expect((await f.item()).state).toBe("merge_queue");
    expect(
      f
        .prompts()
        .filter((row) => row.purpose === "implement")
        .at(-1)!.prompt,
    ).toContain("ANOTHER_REQUEST");
    expect(
      f
        .prompts()
        .filter((row) => row.purpose === "implement")
        .at(-1)!.prompt,
    ).toContain("Append the required fixed suffix.");
  } finally {
    await f.close();
  }
}, 15000);

test("Stop wins over an interrupted turn, quiesces descendants and keeps completed work terminal", async () => {
  const f = await fixture("implement");
  try {
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    const tick = tickWithRestarts(f.jobs, f.orchestrator, f.db);
    await until(() => existsSync(f.evidence + ".descendant"));
    const update = f.orchestrator.onLinearEvent(event("update", "DO_NOT_RUN", 2));
    const stop = f.orchestrator.onLinearEvent(event("stop", null, 3, "stop"));
    let duplicateFinished = false;
    const duplicate = f.orchestrator.onLinearEvent(event("stop", null, 3, "stop")).then(() => {
      duplicateFinished = true;
    });
    await Bun.sleep(10);
    expect(duplicateFinished).toBe(false);
    await Promise.all([tick, update, stop, duplicate]);
    expect((await f.item()).state).toBe("paused");
    expect(running(Number(readFileSync(f.evidence + ".descendant", "utf8")))).toBe(false);
    expect(await listPendingLinearTurns(f.db, "session")).toEqual([]);
    expect(await tickWithRestarts(f.jobs, f.orchestrator, f.db)).toBeNull();
    await f.orchestrator.onLinearEvent(event("after-stop", "NEW_REQUEST", 4));
    expect((await f.item()).state).toBe("queued");
  } finally {
    await f.close();
  }
}, 15000);

test("shutdown joins active writers before the database can close", async () => {
  const f = await fixture("implement");
  try {
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    const tick = tickWithRestarts(f.jobs, f.orchestrator, f.db);
    await until(() => existsSync(f.evidence + ".descendant"));
    await f.orchestrator.shutdown();
    await tick;
    expect(running(Number(readFileSync(f.evidence + ".descendant", "utf8")))).toBe(false);
    expect((await f.item()).state).toBe("running");
    expect(await workItemIds(f.db)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 15000);

test("prompt before creation recovers the authoritative issue and reuses its task after replay", async () => {
  const f = await fixture(null);
  try {
    f.orchestrator.setTracker({
      ...f.tracker,
      async getSession() {
        return {
          id: "session",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          endedAt: null,
          dismissedAt: null,
          appUserId: "agent",
          creatorId: "human",
          issue: { id: "issue", identifier: "ENG-1", title: "Conversation", description: null },
          comment: null,
          sourceComment: null,
          summary: null,
          plan: null,
          context: null,
          externalLinks: [],
          pullRequest: null,
        };
      },
    });
    await f.orchestrator.onLinearEvent({ ...event("early", "EARLY_REQUEST", 2), issueId: null });
    const original = await f.item();
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    expect((await f.item()).id).toBe(original.id);
    await f.reopen();
    for (let attempt = 0; attempt < 3 && (await f.item()).state === "queued"; attempt++)
      await tickWithRestarts(f.jobs, f.orchestrator, f.db);
    expect((await f.item()).state).toBe("merge_queue");
    expect(f.prompts().find((row) => row.purpose === "implement")?.prompt).toContain(
      "EARLY_REQUEST",
    );
    expect(await listPendingLinearTurns(f.db, "session")).toEqual([]);
  } finally {
    await f.close();
  }
}, 15000);

test("unresolved early prompt remains durable until creation supplies its issue", async () => {
  const f = await fixture(null);
  try {
    await expect(
      f.orchestrator.onLinearEvent({ ...event("early", "PENDING_REQUEST", 2), issueId: null }),
    ).rejects.toThrow("user update remains pending");
    expect((await listPendingLinearTurns(f.db, "session")).map((turn) => turn.body)).toEqual([
      "PENDING_REQUEST",
    ]);
    await f.reopen();
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    await tickWithRestarts(f.jobs, f.orchestrator, f.db);
    expect((await f.item()).state).toBe("merge_queue");
    expect(f.prompts().find((row) => row.purpose === "implement")?.prompt).toContain(
      "PENDING_REQUEST",
    );
    expect(await listPendingLinearTurns(f.db, "session")).toEqual([]);
  } finally {
    await f.close();
  }
}, 15000);

test("an accepted answer question redirects through classification before code execution", async () => {
  const f = await fixture(null, true);
  try {
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    const task = (await f.item()).id;
    const original = tickWithRestarts(f.jobs, f.orchestrator, f.db);
    await until(async () => Boolean(await findOpenQuestion(f.db, "session")));
    expect(await getTaskMode(f.db, task)).toBe("answer");
    expect(f.starts).toEqual(["classify", "answer"]);
    const reply = {
      ...event("redirect", "Also implement the change", Date.now()),
      actorId: "human",
      activityCreatedAtMs: Date.now(),
    };
    await f.orchestrator.onLinearEvent(reply);
    await original;
    expect(await findOpenQuestion(f.db, "session")).toBeNull();
    expect((await f.item()).id).toBe(task);
    expect(f.tracker.progress.filter((row) => row.kind === "response")).toHaveLength(0);
    await tickWithRestarts(f.jobs, f.orchestrator, f.db);
    expect(await getTaskMode(f.db, task)).toBe("code");
    expect(f.starts.indexOf("implement")).toBeGreaterThan(f.starts.lastIndexOf("classify"));
    expect(f.prompts().find((row) => row.purpose === "implement")?.prompt).toContain(
      "Also implement the change",
    );
    const implementation = f.prompts().find((row) => row.purpose === "implement")!.prompt;
    expect(implementation).toContain("ANSWER_OBSERVATION");
    expect(implementation).not.toContain("PRIVATE_ANSWER_HIDDEN");
    expect((await getConversation(f.db, task)).entries).toContain("ANSWER_OBSERVATION");
    expect(await listPendingLinearTurns(f.db, "session")).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 20000);

test("a prompt interrupts intake classification and is routed once after the old owner exits", async () => {
  const f = await fixture("classify", true, true);
  try {
    const initial = f.orchestrator.onLinearEvent(event("created", null, 1));
    await until(() => f.starts.includes("classify"));
    const rejected = initial.then(
      () => null,
      (error: unknown) => error,
    );
    await f.orchestrator.onLinearEvent(event("early-update", "Explain the updated request", 2));
    expect(await rejected).toBeNull();
    expect(f.starts).toEqual(["classify", "classify"]);
    expect(await getTaskMode(f.db, (await f.item()).id)).toBe("answer");
    expect(await workItemIds(f.db)).toHaveLength(1);
    expect((await listPendingLinearTurns(f.db, "session")).map((turn) => turn.body)).toEqual([
      "Explain the updated request",
    ]);
  } finally {
    await f.close();
  }
}, 15000);

test("shutdown retains a queued start without allowing a new writer", async () => {
  const f = await fixture(null);
  try {
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    await f.orchestrator.shutdown();
    await tickWithRestarts(f.jobs, f.orchestrator, f.db);
    expect(f.starts).toEqual([]);
    expect((await f.item()).state).toBe("queued");
    expect(
      await rows(f.db, (q) =>
        q.orm
          .select({ status: q.t.job.status })
          .from(q.t.job)
          .where(eq(q.t.job.queue, "item.start")),
      ),
    ).toEqual([{ status: "pending" }]);
  } finally {
    await f.close();
  }
});

test.each(["answer", "artifact"] as const)(
  "a %s redirect fans out the parent and carries public ACP context into its children after reopen",
  async (mode) => {
    const f = await fixture(null, true, true, mode);
    try {
      await f.orchestrator.onLinearEvent(event("created", null, 1));
      const discussion = (await f.item()).id;
      const original = tickWithRestarts(f.jobs, f.orchestrator, f.db);
      await until(async () => Boolean(await findOpenQuestion(f.db, "session")));
      const reply = {
        ...event("redirect-children", "Also implement both child changes", Date.now()),
        actorId: "human",
        activityCreatedAtMs: Date.now(),
      };
      await f.orchestrator.onLinearEvent(reply);
      await original;
      await tickWithRestarts(f.jobs, f.orchestrator, f.db);
      expect((await getWorkItem(f.db, discussion))?.state).toBe("cancelled");
      const children = await rows(f.db, (q) =>
        q.orm
          .select({ id: q.t.workItem.id, linearIssueId: q.t.workItem.linearIssueId })
          .from(q.t.workItem)
          .where(ne(q.t.workItem.linearIssueId, "issue"))
          .orderBy(q.t.workItem.position),
      );
      expect(children.map((child) => child.linearIssueId)).toEqual(["first", "second"]);
      const modes = [];
      for (const child of children) modes.push(await getTaskMode(f.db, child.id));
      expect(modes).toEqual(["code", "code"]);
      expect(f.starts).toEqual(["classify", mode, "classify"]);
      await f.reopen();
      await f.orchestrator.onLinearEvent(event("created", null, 1));
      await tickWithRestarts(f.jobs, f.orchestrator, f.db);
      expect((await f.item()).id).toBe(children[0]!.id);
      expect((await f.item()).state).toBe("merge_queue");
      const implementation = f.prompts().find((row) => row.purpose === "implement")!.prompt;
      expect(implementation).toContain("ANSWER_OBSERVATION");
      expect(implementation).toContain("Also implement both child changes");
      expect(implementation).not.toContain("PRIVATE_ANSWER_HIDDEN");
      expect((await getConversation(f.db, children[0]!.id)).entries).toContain(
        "ANSWER_OBSERVATION",
      );
      expect(f.starts.filter((purpose) => purpose === "classify")).toHaveLength(2);
      expect(await workItemIds(f.db)).toHaveLength(3);
    } finally {
      await f.close();
    }
  },
  20000,
);

test("an unhandled Stop replay after reopen preserves a newer explicit task", async () => {
  const f = await fixture(null);
  try {
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    const stop = { ...event("durable-stop", null, 3, "stop"), activityId: "stop-activity" };
    await createInboxStore(f.db).commit(stop);
    await f.orchestrator.onLinearEvent(stop);
    await f.orchestrator.onLinearEvent(event("later-request", "NEW_REQUEST", 4));
    const current = await f.item();
    const session = await getLinearSession(f.db, "session");
    const outbox = await listOutbox(f.db);
    expect(current.state).toBe("queued");
    await f.reopen();
    const store = createInboxStore(f.db);
    expect(
      await store.commit({ ...stop, source: "poll", dedupeKey: "activity:stop-activity:stop" }),
    ).toEqual({ inserted: false, handled: true });
    const pending = await store.listUnhandled();
    expect(pending.map((row) => row.dedupeKey)).toEqual(["durable-stop"]);
    for (const row of pending) {
      await f.orchestrator.onLinearEvent(row);
      await store.markHandled(row.dedupeKey);
    }
    expect(await f.item()).toEqual(current);
    expect(await getLinearSession(f.db, "session")).toEqual(session);
    expect(await listOutbox(f.db)).toEqual(outbox);
    expect(await store.listUnhandled()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a failed Stop transaction leaves no receipt, generation or partial pause", async () => {
  const f = await fixture(null, false, true);
  try {
    await f.orchestrator.onLinearEvent(event("created", null, 1));
    const item = await f.item();
    const session = await getLinearSession(f.db, "session");
    const outbox = await listOutbox(f.db);
    const originalItems = await workItems(f.db);
    let emitted = 0;
    f.orchestrator.bus.subscribe(() => {
      emitted += 1;
    });
    await ddl(
      f.db,
      sql`CREATE FUNCTION reject_stop() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'stop rejected'; END $$ LANGUAGE plpgsql`,
    );
    await ddl(
      f.db,
      sql`CREATE TRIGGER reject_stop BEFORE UPDATE ON work_item FOR EACH ROW WHEN (NEW.state = 'paused' AND NEW.position = 1) EXECUTE FUNCTION reject_stop()`,
    );
    const stop = event("retry-stop", null, 2, "stop");
    await expect(f.orchestrator.onLinearEvent(stop)).rejects.toThrow("Could not stop Linear task");
    expect(await f.item()).toEqual(item);
    expect(await workItems(f.db)).toEqual(originalItems);
    expect(emitted).toBe(0);
    expect(await getLinearSession(f.db, "session")).toEqual(session);
    expect(await listOutbox(f.db)).toEqual(outbox);
    expect(await stopReceipts(f.db)).toEqual([]);
    await ddl(f.db, sql`DROP TRIGGER reject_stop ON work_item`);
    await f.orchestrator.onLinearEvent(stop);
    expect((await f.item()).state).toBe("paused");
    expect(emitted).toBe(2);
    expect(await stopReceipts(f.db)).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("administrative interruption joins a zero-item classifier without a Linear Stop response", async () => {
  const f = await fixture("classify", true, true);
  try {
    const original = f.orchestrator
      .onLinearEvent(event("created", null, 1))
      .catch((error: unknown) => error);
    await until(() => f.starts.includes("classify"));
    const session = await getLinearSession(f.db, "session");
    await f.orchestrator.interruptLinearSession("session");
    expect(await original).toMatchObject({ name: "AbortError" });
    expect(await workItemIds(f.db)).toEqual([]);
    expect(await getLinearSession(f.db, "session")).toEqual(session);
    expect(f.tracker.progress.filter((row) => row.kind === "response")).toEqual([]);
    expect(await stopReceipts(f.db)).toEqual([]);
  } finally {
    await f.close();
  }
}, 15000);

test.each(["shutdown", "interrupt"] as const)(
  "durable failed cleanup fences %s after the live owner is gone and the database reopens",
  async (operation) => {
    const f = await fixture(null);
    try {
      await f.orchestrator.onLinearEvent(event("created", null, 1));
      await saveConversation(f.db, (await f.item()).id, "[]", null, true);
      await f.reopen();
      const stopping =
        operation === "shutdown"
          ? f.orchestrator.shutdown()
          : f.orchestrator.interruptLinearSession("session");
      await expect(stopping).rejects.toThrow("ACP process cleanup could not be verified");
      expect(await workItemIds(f.db)).toHaveLength(1);
      expect((await getConversation(f.db, (await f.item()).id)).blocked).toBe(true);
    } finally {
      await f.db.run((q) => q.exec(q.orm.delete(q.t.linearConversation)));
      await f.close();
    }
  },
);
