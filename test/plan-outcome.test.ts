import { expect, test } from "bun:test";
import { eq, ne } from "drizzle-orm";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git } from "../src/acp";
import { renderSubIssue, systemClock, type SubIssueSections } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getConversation,
  getPlanProposal,
  getTaskMode,
  getWorkItem,
  listOutbox,
  recordConnectionReadsSteps,
  type Db,
} from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import {
  attachOrchestrator,
  deliverLinearOutbox,
  parsePlanResult,
  planDecision,
  type AgentLaunch,
} from "../src/loop";
import { planFilingHeldSteps } from "../src/loop/plan-steps";
import { findOpenQuestion, getQuestion } from "../src/questions";
import { workspaceAdmission } from "./fake-workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const sections = [
  {
    title: "Add the plan task mode",
    problem: "The classifier needs to return plan for requests to split work.",
    acceptance: ["Closeout test passes with classifier fixtures"],
    blockedBy: [],
  },
  {
    title: "File approved sub-issues",
    problem: "Approved drafts need to be filed under the parent.",
    acceptance: ["Closeout test passes", "Screenshot of the filed sub-issues in Linear"],
    blockedBy: [0],
  },
  {
    title: "Record the smoke run",
    problem: "The plan outcome needs a smoke test.",
    acceptance: ["docs/smoke-test.md lists the plan outcome"],
    blockedBy: [0, 1],
  },
].map((entry) => ({
  ...entry,
  evidence: "The plan fixture exercises these three steps.",
  change: [`decided: ${entry.title}.`],
  hardCases: "A duplicate Linear reply must be idempotent.",
  leaveAlone: "The parent issue's existing sub-issues.",
  sizeBudget: 200,
}));
const drafts = sections.map((entry) => ({
  title: entry.title,
  description: renderSubIssue(entry),
  acceptanceCriteria: entry.acceptance,
  blockedBy: entry.blockedBy,
}));

const planMessage = (subIssues: readonly (SubIssueSections & { blockedBy: number[] })[]) =>
  `Three steps, each one pull request.\n\n\`\`\`json\n${JSON.stringify({ subIssues })}\n\`\`\``;

test("a plan turn's message yields its summary and validated drafts", () => {
  expect(parsePlanResult(planMessage(sections))).toEqual({
    summary: "Three steps, each one pull request.",
    drafts,
  });
  expect(() => parsePlanResult("No plan here.")).toThrow("JSON block");
  expect(() => parsePlanResult(planMessage([{ ...sections[0]!, blockedBy: [0] }]))).toThrow(
    "earlier sub-issues",
  );
  expect(() => parsePlanResult(planMessage([{ ...sections[0]!, acceptance: [] }]))).toThrow(
    "Sub-issue 1: acceptance",
  );
  const replies = {
    "Create 3 sub-issues": "create",
    " create 3  sub-issues. ": "create",
    Create: "create",
    Discard: "discard",
    Edit: "edit-ask",
    "edit.": "edit-ask",
    "Split the second one": "edit",
    // Instructions that start with a choice word are edits, never approval to file or discard.
    "Create a fourth sub-issue for migration": "edit",
    "Create smaller sub-issues instead": "edit",
    "Create 2 sub-issues": "edit",
    "Discard the third one": "edit",
    "Edit the first title": "edit",
  };
  for (const [reply, decision] of Object.entries(replies))
    expect([reply, planDecision(reply, 3)]).toEqual([reply, decision]);
});

async function onlyItem(db: Db): Promise<string> {
  const [item] = await db.run((q) =>
    q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
  );
  return item!.id;
}

async function setupPlan(extra: Partial<Parameters<typeof attachOrchestrator>[0]> = {}) {
  const home = tempHome();
  const root = join(home, "paws");
  const source = join(home, "source");
  mkdirSync(root);
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "app.txt"), "Application source");
  await git(["-C", source, "add", "."]);
  await git([
    "-C",
    source,
    "-c",
    "user.name=Paws Test",
    "-c",
    "user.email=paws@example.com",
    "commit",
    "-m",
    "Seed",
  ]);
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Plan the plan outcome",
      description: "Split this into sub-issues.",
      subIssues: [],
    },
  ]);
  const repository = { owner: "acme", repo: "app", remoteUrl: source };
  const purposes: string[] = [];
  const prompts: string[] = [];
  const launch: AgentLaunch = (input) => {
    purposes.push(input.purpose);
    prompts.push(input.prompt);
    const plans = purposes.filter((purpose) => purpose === "plan").length;
    const script = join(home, `${purposes.length}.script.json`);
    const trace = join(home, `${purposes.length}.trace.json`);
    writeFileSync(
      script,
      JSON.stringify({
        steps: [
          ...(input.purpose === "plan"
            ? [
                { type: "fs_read", path: "repository/app.txt" },
                { type: "fs_write", path: "repository/app.txt", content: "Changed by a plan" },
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
                    ? JSON.stringify({ mode: "plan" })
                    : planMessage(plans === 1 ? sections : sections.slice(0, 2)),
              },
            },
          },
          { type: "end" },
        ],
      }),
    );
    return {
      command: process.execPath,
      args: [resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"), trace, script],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    };
  };
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    home,
    pawsRoot: root,
    tracker,
    secretsDir: join(root, "secrets"),
    linearTaskModes: true,
    repositories: [repository],
    repositoryAccess: async (_selected, _signal, access) => {
      expect(access).toBe("read");
      return true;
    },
    launch,
    ...extra,
  });
  const created: AcceptedLinearEvent = {
    dedupeKey: "created",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "session",
    issueId: "parent",
    activityId: null,
    actorId: "human",
    body: null,
    signal: null,
    updatedAtMs: 1,
    payload: JSON.stringify({ agentSession: { creatorId: "human" } }),
  };
  let at = Date.now();
  const reply = async (key: string, body: string) => {
    at = Math.max(at + 1, ((await findOpenQuestion(db, "session"))?.createdAt ?? 0) + 1);
    return orchestrator.onLinearEvent({
      ...created,
      dedupeKey: key,
      action: "prompted",
      activityId: key,
      body,
      payload: JSON.stringify({ agentActivity: { userId: "human" } }),
      updatedAtMs: at,
      activityCreatedAtMs: at,
    });
  };
  return {
    db,
    close,
    home,
    source,
    tracker,
    purposes,
    prompts,
    jobs,
    outbox,
    orchestrator,
    created,
    reply,
  };
}

test("a planning request proposes sub-issues, takes an edit, and files them once on Create", async () => {
  const {
    db,
    close,
    home,
    source,
    tracker,
    purposes,
    prompts,
    jobs,
    outbox,
    orchestrator,
    created,
    reply,
  } = await setupPlan();
  try {
    await orchestrator.onLinearEvent(created);
    const itemId = await onlyItem(db);
    await jobs.tick();
    expect(await getTaskMode(db, itemId)).toBe("plan");

    // The proposal arrives as one select elicitation, and the run wrote nothing.
    expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
    const first = (await findOpenQuestion(db, "session"))!;
    expect(first).toMatchObject({
      kind: "plan-approval",
      options: ["Create 3 sub-issues", "Edit", "Discard"],
    });
    expect(first.body).toContain("**2. File approved sub-issues**");
    expect(first.body).toContain("Blocked by 1.");
    expect(first.body).toContain("- [ ] Screenshot of the filed sub-issues in Linear");
    expect((await getPlanProposal(db, first.id))?.drafts).toEqual(drafts);
    expect(prompts.at(-1)).toContain("read-only");
    expect(prompts.at(-1)).toContain(".agents/closeout.yaml");
    const trace = JSON.parse(readFileSync(join(home, `${purposes.length}.trace.json`), "utf8"));
    expect(trace.fs[0]).toMatchObject({ op: "read", ok: true });
    expect(trace.fs[1]).toMatchObject({ op: "write", ok: false });
    expect(readFileSync(join(source, "app.txt"), "utf8")).toBe("Application source");
    expect(tracker.progress.filter((update) => update.kind === "response")).toEqual([]);
    await outbox.idle();
    expect(
      (await listOutbox(db)).filter(
        (row) => (row.payload as { plan?: unknown[] }).plan?.length === 0,
      ),
    ).toEqual([]);

    // A bare Edit asks what to change; the reply is the next planning turn.
    await reply("edit", "Edit");
    const edit = (await findOpenQuestion(db, "session"))!;
    expect(edit.kind).toBe("plan-approval");
    expect(edit.body).toContain("What should change");
    expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
    await reply("change", "Create smaller sub-issues: drop the smoke-run one.");
    expect((await getWorkItem(db, itemId))?.state).toBe("queued");
    await jobs.tick();
    expect(purposes).toEqual(["classify", "plan", "plan"]);
    expect(prompts.at(-1)).toContain(
      "Requested change: Create smaller sub-issues: drop the smoke-run one.",
    );
    const second = (await findOpenQuestion(db, "session"))!;
    expect(second.options).toEqual(["Create 2 sub-issues", "Edit", "Discard"]);
    expect(tracker.subIssueRequests).toEqual([]);

    // Create files both under the parent in blocks order, with the repository label.
    await reply(
      "create",
      "create 2 SUB-ISSUES\n\n🐕 Written by Kyoto, an AI agent, on Pascal's behalf —",
    );
    expect((await getWorkItem(db, itemId))?.state).toBe("completed");
    expect((await getQuestion(db, second.id))?.answer).toBe("Create 2 sub-issues");
    expect(purposes).toEqual(["classify", "plan", "plan"]);
    await outbox.idle();
    await outbox.idle();
    expect(tracker.subIssueRequests).toHaveLength(1);
    expect(tracker.subIssueRequests[0]).toMatchObject({
      key: second.id,
      parentIssueId: "parent",
      repository: "acme/app",
      drafts: drafts.slice(0, 2),
    });
    const filed = tracker.subIssues.get("parent")!;
    expect(filed.map((issue) => issue.identifier)).toEqual(["ENG-1-1", "ENG-1-2"]);
    expect(filed[1]!.blockedBy).toEqual([filed[0]!.id]);
    expect(tracker.repositoryLabels.map((label) => label.issueId)).toEqual(
      filed.map((issue) => issue.id),
    );
    expect(tracker.statuses).toEqual([]);
    const responses = () =>
      tracker.progress.filter((update) => update.kind === "response").map((update) => update.body);
    expect(responses()).toHaveLength(1);
    expect(responses()[0]).toContain("Created 2 sub-issues under ENG-1");
    expect(responses()[0]).toContain("[ENG-1-2](<https://linear.app/fake/issue/ENG-1-2>)");

    // A redelivered answer and a retried filing row file nothing twice.
    await reply("create", "Create 2 sub-issues");
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.outbox)
          .set({ status: "pending", attempts: 0 })
          .where(eq(q.t.outbox.op, "linear.sub_issues")),
      ),
    );
    await outbox.idle();
    expect(tracker.subIssueRequests).toHaveLength(1);
    expect(tracker.subIssues.get("parent")).toHaveLength(2);
    expect(responses()).toHaveLength(1);
    expect(
      (await listOutbox(db)).filter((row) => row.idempotencyKey.startsWith("plan-create:")),
    ).toHaveLength(1);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
  }
}, 30_000);

test("Discard completes the plan with one response and files nothing", async () => {
  const { db, close, tracker, jobs, outbox, orchestrator, created, reply } = await setupPlan();
  try {
    await orchestrator.onLinearEvent(created);
    const itemId = await onlyItem(db);
    await jobs.tick();
    expect((await findOpenQuestion(db, "session"))?.kind).toBe("plan-approval");
    await reply("discard", "Discard");
    await outbox.idle();
    expect((await getWorkItem(db, itemId))?.state).toBe("completed");
    expect(tracker.subIssueRequests).toEqual([]);
    expect(
      tracker.progress.filter((update) => update.kind === "response").map((update) => update.body),
    ).toEqual(["Discarded the proposal. Nothing was filed."]);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
  }
}, 30_000);

async function withReads(
  run: (
    plan: Awaited<ReturnType<typeof setupPlan>>,
    valid: { on: boolean; passes: number },
    read: () => Promise<void>,
    itemId: string,
  ) => Promise<void>,
) {
  const valid = { on: true, passes: Infinity };
  const plan = await setupPlan({
    connectionTools: {
      registry: { bind: async () => ({ definitions: [] }) } as never,
      grants: { recheck: async () => valid.on && valid.passes-- > 0 },
      enabled: async () => true,
    },
  });
  try {
    await plan.orchestrator.onLinearEvent(plan.created);
    const itemId = await onlyItem(plan.db);
    await plan.jobs.tick();
    const read = async () => {
      const runId = (await getWorkItem(plan.db, itemId))!.currentRunId!;
      await plan.db.run((q) =>
        recordConnectionReadsSteps(q, [
          {
            runId,
            readRunId: runId,
            itemId,
            workspaceId: "w1",
            memberId: "maya",
            destination: "planning",
            grantId: "g1",
            connectionId: "c1",
            operation: "sentry.get_issue",
            resource: "PAWS-1",
            createdAt: 1,
          },
        ]),
      );
    };
    await run(plan, valid, read, itemId);
  } finally {
    await plan.orchestrator.shutdown();
    await plan.outbox.idle();
    await plan.close();
  }
}

const WITHHELD = expect.stringContaining("Paws stopped filing this plan");

test("a plan whose read is revoked before Create asks, and a replan from it stays withheld", async () => {
  await withReads(async ({ db, tracker, outbox, jobs, reply }, valid, read, itemId) => {
    await read();
    valid.on = false;
    await reply("create", "Create 3 sub-issues");
    expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
    const asked = (await findOpenQuestion(db, "session"))!;
    expect(asked).toMatchObject({ kind: "clarification", body: WITHHELD });
    await reply("again", "Plan it again without Sentry.");
    await jobs.tick();
    const again = (await findOpenQuestion(db, "session"))!;
    expect(again).toMatchObject({ kind: "clarification", body: WITHHELD });
    expect(again.id).not.toBe(asked.id);
    await outbox.idle();
    expect(tracker.subIssueRequests).toEqual([]);
  });
}, 30_000);

test("a revocation after Create stops the filing on the first dispatch and on retry", async () => {
  await withReads(async ({ db, tracker, outbox, jobs, reply }, valid, read, itemId) => {
    await read();
    valid.passes = 1;
    await reply("create", "Create 3 sub-issues");
    await outbox.idle();
    const asked = await findOpenQuestion(db, "session");
    expect(asked).toMatchObject({ kind: "clarification", body: WITHHELD });
    expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
    valid.passes = Infinity;
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.outbox)
          .set({ status: "pending", attempts: 1 })
          .where(eq(q.t.outbox.op, "linear.sub_issues")),
      ),
    );
    expect((await outbox.tick()).map((row) => row.op)).toContain("linear.sub_issues");
    await outbox.idle();
    expect(tracker.subIssueRequests).toEqual([]);
    expect((await findOpenQuestion(db, "session"))?.id).toBe(asked!.id);
    expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
    await reply("again", "Plan it again.");
    await jobs.tick();
    const replacement = (await findOpenQuestion(db, "session"))!;
    expect(replacement.kind).toBe("plan-approval");
    await reply("create-again", "Create 2 sub-issues");
    await db.run(function* (q) {
      const rows = yield* q.all(
        q.orm
          .select({ generation: q.t.outbox.deliveryGeneration })
          .from(q.t.outbox)
          .where(eq(q.t.outbox.op, "linear.sub_issues")),
      );
      const deliveryGeneration = Math.max(...rows.map((row) => row.generation));
      yield* q.exec(
        q.orm
          .update(q.t.outbox)
          .set({ status: "pending", attempts: 1, deliveryGeneration })
          .where(eq(q.t.outbox.op, "linear.sub_issues")),
      );
    });
    await outbox.tick();
    await outbox.idle();
    expect(tracker.subIssueRequests.map((request) => request.key)).toEqual([replacement.id]);
  });
}, 30_000);

test("a plan rebuilt from a revoked read asks instead of proposing it", async () => {
  await withReads(async ({ db, jobs, reply }, valid, read) => {
    await read();
    valid.on = false;
    await reply("change", "Drop the smoke-run one.");
    await jobs.tick();
    expect(await findOpenQuestion(db, "session")).toMatchObject({
      kind: "clarification",
      body: WITHHELD,
    });
  });
}, 30_000);

test("a plan whose read stays valid files as before", async () => {
  await withReads(async ({ db, tracker, outbox, reply }, _valid, read, itemId) => {
    await read();
    await reply("create", "Create 3 sub-issues");
    await outbox.idle();
    await outbox.idle();
    expect(tracker.subIssueRequests).toHaveLength(1);
    expect((await getWorkItem(db, itemId))?.state).toBe("completed");
  });
}, 30_000);

for (const reads of [false, true])
  test(`a follow-up on a completed plan ${reads ? "drops" : "keeps"} its conversation when the plan ${reads ? "read" : "did not read"} Connections`, async () => {
    await withReads(async ({ db, outbox, reply }, _valid, read, itemId) => {
      if (reads) await read();
      await reply("create", "Create 3 sub-issues");
      await outbox.idle();
      expect((await getWorkItem(db, itemId))?.state).toBe("completed");
      await reply("follow-up", "Now plan the docs too.");
      const [next] = await db.run((q) =>
        q.all(
          q.orm
            .select({ id: q.t.workItem.id })
            .from(q.t.workItem)
            .where(ne(q.t.workItem.id, itemId)),
        ),
      );
      const copied = (await getConversation(db, next!.id)).entries;
      expect(copied === "[]").toBe(reads);
    });
  }, 30_000);

test("a proposal question delivered after revocation shows no draft and can't be approved", async () => {
  await withReads(async ({ db, tracker, outbox, reply }, _valid, read, itemId) => {
    await read();
    const [row] = (await listOutbox(db)).filter((entry) => entry.op === "elicitation");
    const plans = { publishable: async (id: string) => id !== itemId, completed: async () => {} };
    await deliverLinearOutbox(
      row!,
      tracker,
      async () => {},
      undefined,
      db,
      ...([undefined, undefined, undefined, 0, undefined] as const),
      plans,
    );
    expect(tracker.questions.at(-1)?.body).toContain("Paws withheld this proposal");
    expect(tracker.questions.at(-1)?.body).not.toContain("Add the plan task mode");
    const stored = (await getQuestion(db, (row!.payload as { questionId: string }).questionId))!;
    expect(stored.body).toContain("Paws withheld this proposal");
    expect(stored.options).toEqual([]);
    const restored = { publishable: async () => true, completed: async () => {} };
    const [retry] = (await listOutbox(db)).filter((entry) => entry.id === row!.id);
    await deliverLinearOutbox(
      retry!,
      tracker,
      async () => {},
      undefined,
      db,
      ...([undefined, undefined, undefined, 0, undefined] as const),
      restored,
    );
    expect(tracker.questions.at(-1)?.body).toContain("Paws withheld this proposal");
    expect(await db.run((q) => planFilingHeldSteps(q, itemId, "session", stored.id))).toBe(true);
    await reply("create", "Create 3 sub-issues");
    await outbox.idle();
    expect(tracker.subIssueRequests).toEqual([]);
    expect(await findOpenQuestion(db, "session")).toMatchObject({
      kind: "clarification",
      body: WITHHELD,
    });
  });
}, 30_000);
