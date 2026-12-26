import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import {
  appendCloseoutOutput,
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  enqueueJob,
  endRunnerWorkSteps,
  startUsagePause,
  enqueueOutbox,
  enterMergeQueue,
  finishCloseoutProgress,
  insertLinkAsk,
  LINK_ASK_DECISIONS,
  insertQueuedItem,
  insertRun,
  reviewFindingKey,
  saveReviewFindingIssue,
  LINEAR_WEBHOOK_FIX,
  joinMergeQueue,
  keepTaskMergeSettings,
  putWorkspaceUser,
  recordAgentCloseout,
  recordCiRound,
  recordConfirmedRemoteMerge,
  saveCloseoutBypassChecks,
  saveCloseoutRecovery,
  saveEvidence,
  saveTaskMode,
  saveTaskBlocks,
  setCurrentRun,
  startCloseoutRound,
  upsertCloseoutStep,
  type CloseoutStepWrite,
  saveCandidateRiskSteps,
  saveRiskFix,
  type Db,
  type Q,
  saveRunProfileSteps,
} from "../../../db";
import { seedCommand, seedRunner, seedWork } from "../../../../test/runner-rows";
import { seed, withoutForeignKeys } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";
import {
  type IssueCheckLogResponse,
  parseIssueDetailResponse,
  parseIssueListResponse,
  parseMergeQueueResponse,
  parseOverviewResponse,
  parseQuestionListResponse,
  statusIntegrity,
} from "../contract";
import { handleStatusRequest } from "../server/handler";
import { createLiveStatusProvider, STATUS_RECENT_LIMIT, STATUS_RECENT_MS } from "./provider";
import { issueRecords } from "../../test/issue-records";
import { waitReason } from "../client/format";
import { renderMergeQueue } from "../client/merge-queue";

const open: Array<() => Promise<void>> = [];
const homes: string[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function database(): Promise<Db> {
  const store = await tempStore();
  open.push(store.close);
  return store.db;
}

async function listRecords(provider: Parameters<typeof issueRecords>[0]) {
  const records = await issueRecords(provider);
  return { ...records, items: records.issues, questions: [], mergeQueue: [] };
}

type QuestionRow = Q["t"]["question"]["$inferInsert"];

function seedQuestion(db: Db, itemId: string, sessionId: string, row: Partial<QuestionRow> = {}) {
  return seed(db, (q) =>
    q.orm.insert(q.t.question).values({
      id: "question",
      itemId,
      sessionId,
      body: "Which screenshot?",
      options: ["Existing", "Fresh"],
      status: "open",
      createdAt: 1,
      ...row,
    }),
  );
}

type WorkItemSet = Partial<Q["t"]["workItem"]["$inferInsert"]>;

const updateItem = (db: Db, id: string, set: WorkItemSet) =>
  seed(db, (q) => q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, id)));

const updateJob = (db: Db, id: number, set: Partial<Q["t"]["job"]["$inferInsert"]>) =>
  seed(db, (q) => q.orm.update(q.t.job).set(set).where(eq(q.t.job.id, id)));

type InboxRow = Q["t"]["inboxEvent"]["$inferInsert"];

const inboxEvent = (db: Db, row: Partial<InboxRow> & Pick<InboxRow, "dedupeKey" | "payload">) =>
  seed(db, (q) =>
    q.orm.insert(q.t.inboxEvent).values({
      source: "webhook",
      action: "created",
      updatedAtMs: 1,
      receivedAt: 1,
      ...row,
    }),
  );

const visualReviews = (db: Db, rows: Q["t"]["visualReview"]["$inferInsert"][]) =>
  seed(db, (q) => q.orm.insert(q.t.visualReview).values(rows));

describe("live status provider", () => {
  test("issue detail returns the latest agent checks from the current run", async () => {
    const db = await database();
    const itemId = "agent-checks";
    await insertQueuedItem(db, { id: itemId });
    await updateItem(db, itemId, { linearIdentifier: "ENG-42" });
    const { run: earlier } = await beginImplementRun(db, itemId, 1000);
    const run = await insertRun(db, { itemId, now: 2000 });
    await setCurrentRun(db, itemId, run.id);
    const testCheck = {
      id: "test",
      head: "head",
      kind: "command",
      command: "bun test",
      attempt: 1,
      maxAttempts: null,
    };
    const started = { ...testCheck, type: "started" } as const;
    const passed = {
      ...testCheck,
      type: "finished",
      state: "passed",
      exitCode: 0,
      timedOut: false,
      durationMs: 1000,
      stdout: "",
      stderr: "",
      truncated: false,
    } as const;
    await recordAgentCloseout(db, earlier.id, itemId, { ...started, id: "old-check" }, 1000);
    await recordAgentCloseout(db, run.id, itemId, started, 2000);
    await recordAgentCloseout(db, run.id, itemId, passed, 3000);
    await recordAgentCloseout(db, run.id, itemId, { ...started, attempt: 2 }, 4000);
    await recordAgentCloseout(db, run.id, itemId, { ...started, id: "lint" }, 5000);
    await recordAgentCloseout(db, run.id, itemId, { ...passed, id: "lint" }, 6000);
    await recordAgentCloseout(
      db,
      run.id,
      itemId,
      {
        ...passed,
        id: "build",
        state: "failed",
        exitCode: 1,
        stderr: "Invalid key: fake-token-123",
      },
      7000,
    );

    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/issues/ENG-42"), {
      store: db,
      env: { TEST_API_KEY: "fake-token-123" },
    });
    expect(response?.status).toBe(200);
    const parsed = parseIssueDetailResponse(await response!.json());
    expect(parsed.ok && parsed.response.agentChecks).toEqual([
      {
        id: "test",
        state: "running",
        startedAt: new Date(4000).toISOString(),
        finishedAt: null,
        attempt: 2,
        detail: null,
      },
      {
        id: "lint",
        state: "passed",
        startedAt: new Date(5000).toISOString(),
        finishedAt: new Date(6000).toISOString(),
        attempt: 1,
        detail: null,
      },
      {
        id: "build",
        state: "failed",
        startedAt: new Date(6000).toISOString(),
        finishedAt: new Date(7000).toISOString(),
        attempt: 1,
        detail: "Invalid key: [redacted]",
      },
    ]);
  });

  test("HTTP status exposes migrated failures and budget questions without obsolete item states", async () => {
    const db = await database();
    await insertQueuedItem(db, { id: "legacy-budget" });
    await updateItem(db, "legacy-budget", { state: "failed" });
    await insertQueuedItem(db, { id: "budget-question" });
    await beginImplementRun(db, "budget-question", 1);
    await applyWorkItemEvent(db, "budget-question", "blocking_question");
    await seedQuestion(db, "budget-question", "session");
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      store: db,
      env: {},
    });
    expect(response?.status).toBe(200);
    const body = parseIssueListResponse(await response!.json());
    expect(body.ok).toBe(true);
    if (!body.ok) return;
    expect(body.response.issues.find((item) => item.id === "legacy-budget")?.state).toBe(
      "needs_human",
    );
    expect(body.response.issues.find((item) => item.id === "budget-question")?.state).toBe(
      "awaiting_input",
    );
    const asked = await handleStatusRequest(new Request("http://127.0.0.1/api/questions"), {
      store: db,
      env: {},
    });
    const questions = parseQuestionListResponse(await asked!.json());
    expect(questions.ok && questions.response.questions).toHaveLength(1);
    expect(
      body.response.issues.every(
        (item) => !["exhausted", "awaiting_signoff", "signoff"].includes(item.state),
      ),
    ).toBe(true);
  });

  test("HTTP questions hand off to their own persisted Linear session", async () => {
    const db = await database();
    const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "new-session" });
    await seedQuestion(db, item.id, "question-session");
    const source = "https://linear.app/paws/issue/ENG-1/demo#agent-session-question";
    for (const [session, url] of [
      ["question-session", source],
      ["new-session", "https://linear.app/paws/issue/ENG-2/another"],
    ] as const) {
      await inboxEvent(db, {
        dedupeKey: session,
        sessionId: session,
        payload: { agentSession: { url } },
      });
    }
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/questions"), {
      store: db,
      env: {},
    });
    const parsed = parseQuestionListResponse(await response!.json());
    expect(parsed.ok).toBe(true);
    if (parsed.ok)
      expect(parsed.response.questions.find((entry) => entry.id === "question")?.links).toEqual([
        { label: "Answer in Linear", href: source },
      ]);
  });

  test.each([
    ["agent", true],
    ["plan-approval", true],
    ["push-outage", true],
    ["policy-outage", true],
    ["link", false],
    ["visual-review", false],
    ["github-auth", false],
  ] as const)("an open %s question is answerable in Paws: %p", async (kind, answerable) => {
    const db = await database();
    const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "session" });
    await seedQuestion(db, item.id, "session", { kind });
    expect((await createLiveStatusProvider(db).questions()).questions[0]?.answerable).toBe(
      answerable,
    );
  });

  test.each([
    "javascript:alert(1)",
    "https://linear.app.evil.example/question",
    "https://private:secret@linear.app/question",
    "https://uploads.linear.app/question?signature=secret",
    "https://linear.app:444/question",
  ])("question handoff falls back safely from an unsafe source %s", async (url) => {
    const db = await database();
    const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "session" });
    await seedQuestion(db, item.id, "session");
    await inboxEvent(db, {
      dedupeKey: "event",
      sessionId: "session",
      payload: { agentSession: { url } },
    });
    expect((await createLiveStatusProvider(db).questions()).questions[0]?.links).toEqual([
      { label: "Answer in Linear", href: "https://linear.app/issue/ENG-1" },
    ]);
  });

  test("the issue list carries the workspace owner ID only for owned rows", async () => {
    const db = await database();
    const owned = await insertQueuedItem(db, { id: "ENG-301", now: 1 });
    await insertQueuedItem(db, { id: "ENG-302", now: 2 });
    await putWorkspaceUser(db, {
      id: "user-ada",
      linearUserId: "lin-ada",
      name: "Ada",
      email: "ada@example.invalid",
    });
    await updateItem(db, owned.id, { ownerUserId: "user-ada" });
    const provider = createLiveStatusProvider(db);
    const list = await provider.issues();
    expect(list.issues.find((item) => item.id === "ENG-301")?.ownerId).toBe("user-ada");
    expect(list.issues.find((item) => item.id === "ENG-302")).not.toHaveProperty("ownerId");
    const parsed = parseIssueListResponse(list);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.issues).toEqual(list.issues);
    expect((await provider.issue("ENG-301"))?.issue.owner).toBe("Ada");
  });

  test("a Linear question without session metadata uses its readable issue key", async () => {
    const db = await database();
    const item = await insertQueuedItem(db, { id: "ENG-123", sessionKey: "session" });
    await updateItem(db, item.id, { linearIssueId: "9cfb482a-81e3-4154-b5b9-2c805e70a02d" });
    await seedQuestion(db, item.id, "session");
    expect((await createLiveStatusProvider(db).questions()).questions[0]?.links).toEqual([
      { label: "Answer in Linear", href: "https://linear.app/issue/ENG-123" },
    ]);
  });

  test("a question about work with no issue has no Linear link or Linear session", async () => {
    const db = await database();
    const item = await insertQueuedItem(db, { id: "native", sessionKey: "native-session" });
    await updateItem(db, item.id, {
      linearIssueId: null,
      linearIdentifier: null,
      pawsKey: "PAWS-3",
    });
    await seedQuestion(db, item.id, "native-session");
    await inboxEvent(db, {
      dedupeKey: "native-session",
      sessionId: "native-session",
      payload: { agentSession: { url: "https://linear.app/paws/issue/ENG-9/other" } },
    });
    const provider = createLiveStatusProvider(db);
    const questions = (await provider.questions()).questions;
    expect(questions).toHaveLength(1);
    expect(questions[0]?.links).toEqual([]);
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/questions"), {
      store: db,
      env: {},
    });
    const text = await response!.text();
    expect(text).not.toContain("linear.app");
    expect(text).not.toContain("Answer in Linear");
    const page = await provider.issue("PAWS-3");
    expect(page?.issue.id).toBe("PAWS-3");
    expect(page?.issue).not.toHaveProperty("session");
  });

  test("visual review rounds carry the reviewer's name, feedback and the screenshots' commit", async () => {
    const db = await database();
    const item = await insertQueuedItem(db, { id: "ENG-9", sessionKey: "session", now: 1_000 });
    const { run } = await beginImplementRun(db, item.id, 1_000);
    await putWorkspaceUser(db, {
      id: "user-ada",
      linearUserId: "lin-ada",
      name: "Ada Reviewer",
      email: "ada@example.invalid",
    });
    for (const [id, commit] of [
      ["shot-1", "a".repeat(40)],
      ["shot-2", "b".repeat(40)],
    ] as const)
      await saveEvidence(db, {
        id,
        itemId: item.id,
        runId: run.id,
        checkId: "visual-proof",
        attempt: 1,
        mediaType: "image/png",
        sizeBytes: 4,
        sha256: "0".repeat(64),
        displayName: `${id}.png`,
        headCommit: commit,
        createdAt: 1_000,
      });
    const shared = { itemId: item.id, checkId: "visual-proof", answeredBy: "lin-ada" };
    await visualReviews(db, [
      {
        ...shared,
        questionId: "q-1",
        evidenceIds: ["shot-1"],
        createdAt: 2000,
        outcome: "changes_requested",
        answeredAt: 3000,
        feedback: "Make the button blue.",
      },
      {
        ...shared,
        questionId: "q-2",
        evidenceIds: [],
        createdAt: 3000,
        kind: "continue",
        outcome: "continued",
        answeredAt: 3500,
      },
      { ...shared, questionId: "q-3", evidenceIds: ["shot-2"], createdAt: 4000, answeredBy: null },
    ]);
    const list = await issueRecords(createLiveStatusProvider(db));
    expect(list.issues[0]?.visualReviews).toEqual([
      {
        questionId: "q-1",
        checkId: "visual-proof",
        round: 1,
        state: "changes_requested",
        evidenceIds: ["shot-1"],
        commit: "a".repeat(40),
        askedAt: new Date(2000).toISOString(),
        answeredBy: "Ada Reviewer",
        answeredAt: new Date(3000).toISOString(),
        feedback: "Make the button blue.",
      },
      {
        questionId: "q-3",
        checkId: "visual-proof",
        round: 2,
        state: "waiting",
        evidenceIds: ["shot-2"],
        commit: "b".repeat(40),
        askedAt: new Date(4000).toISOString(),
        answeredBy: null,
        answeredAt: null,
        feedback: null,
      },
    ]);
    expect(parseIssueListResponse(JSON.parse(JSON.stringify(list))).ok).toBe(true);
  });

  test("a carried-over review names the approval and approver each screen came from", async () => {
    const db = await database();
    const item = await insertQueuedItem(db, { id: "ENG-9", sessionKey: "session", now: 1_000 });
    const { run } = await beginImplementRun(db, item.id, 1_000);
    await putWorkspaceUser(db, {
      id: "user-ada",
      linearUserId: "lin-ada",
      name: "Ada Reviewer",
      email: "ada@example.invalid",
    });
    for (const id of ["shot-1", "shot-2"])
      await saveEvidence(db, {
        id,
        itemId: item.id,
        runId: run.id,
        checkId: "visual-proof",
        attempt: 1,
        mediaType: "image/png",
        sizeBytes: 4,
        sha256: "0".repeat(64),
        displayName: "Settings.png",
        headCommit: "a".repeat(40),
        createdAt: 1_000,
      });
    const carried = [
      {
        evidenceId: "shot-2",
        fromEvidenceId: "shot-1",
        approvalId: "q-1",
        approvedBy: "lin-ada",
        approvedAt: 3000,
        match: "identical" as const,
      },
    ];
    const shared = { itemId: item.id, checkId: "visual-proof", answeredBy: "lin-ada" };
    await visualReviews(db, [
      {
        ...shared,
        questionId: "q-1",
        evidenceIds: ["shot-1"],
        createdAt: 2000,
        outcome: "stale",
        answeredAt: 3000,
      },
      {
        ...shared,
        questionId: "carry_1",
        evidenceIds: ["shot-2"],
        createdAt: 5000,
        outcome: "accepted",
        answeredAt: 5000,
        carried,
      },
    ]);
    const list = await issueRecords(createLiveStatusProvider(db));
    const reviews = list.issues[0]?.visualReviews;
    expect(reviews?.map((review) => [review.questionId, review.round, review.state])).toEqual([
      ["q-1", 1, "stale"],
      ["carry_1", 1, "accepted"],
    ]);
    expect(reviews?.[1]?.carried).toEqual([
      { ...carried[0]!, approvedBy: "Ada Reviewer", approvedAt: new Date(3000).toISOString() },
    ]);
    expect(parseIssueListResponse(JSON.parse(JSON.stringify(list))).ok).toBe(true);
  });

  test("HTTP status reads each run's pinned reviewer independently of current settings", async () => {
    const db = await database();
    const home = mkdtempSync(join(tmpdir(), "paws-status-reviewer-"));
    homes.push(home);
    const profiles = ["grok", "claude", "codex"] as const;
    for (const [index, reviewer] of profiles.entries()) {
      const item = await insertQueuedItem(db, { id: `ENG-${index + 1}`, title: "Review", now: 1 });
      const { run } = await beginImplementRun(db, item.id, 2);
      await seed(db, (q) =>
        q.orm.update(q.t.run).set({ agent: "codex" }).where(eq(q.t.run.id, run.id)),
      );
      const dir = join(home, "runs", run.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "agent-profile.json"),
        JSON.stringify({
          profiles: {
            implementer: { agent: "codex", model: "model-a" },
            reviewer: { agent: reviewer, model: "model-b" },
          },
        }),
      );
    }
    const options = { store: db, closeoutHome: home, env: { PAWS_HOME: join(home, "wrong") } };
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), options);
    expect(response?.status).toBe(200);
    const detail = async (id: string) => {
      const read = await handleStatusRequest(
        new Request(`http://127.0.0.1/api/issues/${id}`),
        options,
      );
      const parsed = parseIssueDetailResponse(await read!.json());
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.response.runs[0]!;
    };
    const runs = [await detail("ENG-1"), await detail("ENG-2"), await detail("ENG-3")];
    expect(runs.map((run) => run.reviewer)).toEqual(["Grok", "Claude", "Codex"]);
    expect(runs.every((run) => run.agent === "Codex")).toBe(true);
    const fromEnv = await createLiveStatusProvider(db, { env: { PAWS_HOME: home } }).issue("ENG-1");
    expect(fromEnv?.runs[0]?.reviewer).toBe("Grok");
  });

  test("a run's stored profile names its reviewer over a stale or missing local file", async () => {
    const db = await database();
    const home = mkdtempSync(join(tmpdir(), "paws-status-reviewer-"));
    homes.push(home);
    const profile = (reviewer: string) => ({
      profiles: {
        implementer: { agent: "codex", model: "model-a" },
        reviewer: { agent: reviewer, model: "model-b" },
      },
    });
    for (const [index, reviewer] of ["grok", "claude"].entries()) {
      const item = await insertQueuedItem(db, { id: `ENG-${index + 1}`, title: "Review", now: 1 });
      const { run } = await beginImplementRun(db, item.id, 2);
      await db.run((q) => saveRunProfileSteps(q, run.id, profile(reviewer), 3));
      if (index === 0) {
        mkdirSync(join(home, "runs", run.id), { recursive: true });
        writeFileSync(
          join(home, "runs", run.id, "agent-profile.json"),
          JSON.stringify(profile("codex")),
        );
      }
    }
    const reviewer = async (id: string) =>
      (await createLiveStatusProvider(db, { env: { PAWS_HOME: home } }).issue(id))?.runs[0]
        ?.reviewer;
    expect([await reviewer("ENG-1"), await reviewer("ENG-2")]).toEqual(["Grok", "Claude"]);
  });

  test("a run's stored route becomes the route fields, and partial snapshots show none", async () => {
    const db = await database();
    const matched = {
      name: "docs",
      preset: "cheap",
      review: "security",
      reasons: ["only docs paths"],
      unrouted: { agent: "claude", model: "opus" },
    };
    const snapshots: [string, unknown, unknown?][] = [
      ["ENG-1", { route: matched }],
      ["ENG-2", { route: { none: "no rule matched" } }],
      ["ENG-3", { route: matched, routeDisabled: "scope_exceeded" }],
      ["ENG-4", { profiles: {} }],
      ["ENG-5", { route: { name: 3, reasons: "x" } }],
      ["ENG-6", "not a snapshot"],
      [
        "ENG-7",
        { route: { none: "route docs disabled: scope exceeded" }, routeDisabled: "escalated" },
        { route: matched },
      ],
    ];
    for (const [id, snapshot, earlier] of snapshots) {
      const item = await insertQueuedItem(db, { id, title: "Route", now: 1 });
      const { run } = await beginImplementRun(db, item.id, 3);
      await db.run((q) => saveRunProfileSteps(q, run.id, snapshot as object, 3));
      if (earlier !== undefined) {
        const values = {
          id: `${id}-earlier`,
          itemId: item.id,
          kind: "implement",
          agent: run.agent,
          status: "ended",
          createdAt: 2,
          updatedAt: 2,
        };
        await seed(db, (q) => q.orm.insert(q.t.run).values(values));
        await db.run((q) => saveRunProfileSteps(q, values.id, earlier as object, 2));
      }
    }
    const provider = createLiveStatusProvider(db, {});
    const route = async (id: string) => {
      const issue = await provider.issue(id);
      const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(issue)));
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.response.runs.find((run) => run.itemId === id)?.route;
    };
    expect(await route("ENG-1")).toEqual({
      name: "docs",
      preset: "cheap",
      reasons: ["only docs paths"],
      reviewSkipped: true,
    });
    expect(await route("ENG-2")).toEqual({ none: "no rule matched" });
    expect(await route("ENG-3")).toEqual({
      name: "docs",
      preset: "cheap",
      reasons: ["only docs paths"],
      reviewSkipped: false,
      restarted: { on: "Claude opus", reason: "scope exceeded" },
    });
    for (const id of ["ENG-4", "ENG-5", "ENG-6"]) expect(await route(id)).toBeUndefined();
    expect(await route("ENG-7")).toMatchObject({
      restarted: { on: "Claude opus", reason: "person chose the default" },
    });
  });

  test("missing or invalid saved reviewers do not invent a Codex reviewer or break status", async () => {
    const db = await database();
    const home = mkdtempSync(join(tmpdir(), "paws-status-reviewer-"));
    homes.push(home);
    const item = await insertQueuedItem(db, { id: "ENG-1", title: "Review", now: 1 });
    const { run } = await beginImplementRun(db, item.id, 2);
    const dir = join(home, "runs", run.id);
    mkdirSync(dir, { recursive: true });
    for (const snapshot of [
      undefined,
      "{",
      "null",
      "{}",
      JSON.stringify({ profiles: { reviewer: { agent: "unexpected-secret" } } }),
    ]) {
      if (snapshot !== undefined) writeFileSync(join(dir, "agent-profile.json"), snapshot);
      const response = await handleStatusRequest(new Request("http://127.0.0.1/api/issues/ENG-1"), {
        store: db,
        closeoutHome: home,
        env: {},
      });
      expect(response?.status).toBe(200);
      const body = parseIssueDetailResponse(await response!.json());
      expect(body.ok).toBe(true);
      if (body.ok) expect(body.response.runs[0]?.reviewer).toBe("Unknown");
      expect(JSON.stringify(body)).not.toContain("unexpected-secret");
    }
  });

  test("an empty database is a live issue list with no items", async () => {
    const db = await database();
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      store: db,
      env: {},
    });
    expect(response?.status).toBe(200);
    const body: unknown = await response?.json();
    const parsed = parseIssueListResponse(body);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.response.source).toBe("live");
    expect(parsed.response.issues).toEqual([]);
    expect((await createLiveStatusProvider(db).questions()).questions).toEqual([]);
    expect((await createLiveStatusProvider(db).mergeQueue()).entries).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("Audit log export");
    expect(JSON.stringify(body)).not.toContain("acme");
  });

  test("reads items, runs, an open question, Closeout, and the merge queue", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const waiting = await insertQueuedItem(db, {
      id: "ENG-2",
      title: "Export rows",
      sessionKey: "ses_1",
      branchName: "paws/ENG-2",
      now,
    });
    const merging = await insertQueuedItem(db, {
      id: "ENG-3",
      title: "Export the header",
      sessionKey: "ses_1",
      branchName: "paws/ENG-3",
      now,
    });
    const waitingRun = await beginImplementRun(db, waiting.id, now);
    await applyWorkItemEvent(db, waiting.id, "blocking_question");
    await beginImplementRun(db, merging.id, now);
    await enterMergeQueue(db, merging.id, {
      phase: "merge_queue",
      baseSha: base,
      wipCommit: head,
    });
    const summary = [
      "Closeout: accepted",
      "Task: ENG-3",
      `Base: ${base}`,
      `Head: ${head}`,
      "Fix attempts: 1",
      "Evaluations: 2",
      "Exit: 0",
      "Items:",
      "- typecheck (command): passed — exited 0",
      "- adversarial-review (review): passed — no failing findings",
      "- docs-lint (command): skipped — no changed path matches",
    ].join("\n");
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_1",
      idempotencyKey: `${waitingRun.run.id}:first`,
      payload: { sessionId: "ses_1", kind: "thought", body: "Need a product decision." },
      now,
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses_1",
      idempotencyKey: "ask:q-archived",
      payload: {
        sessionId: "ses_1",
        body: "Include archived rows?\n\nReply with one of the options, or answer in your own words.",
        options: ["yes", "no"],
      },
      now,
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_1",
      idempotencyKey: `${merging.id}:verdict:${head}:accepted`,
      payload: { sessionId: "ses_1", kind: "response", body: summary },
      now,
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_1",
      idempotencyKey: `${merging.id}:pr:7`,
      payload: {
        sessionId: "ses_1",
        kind: "response",
        body: "Opened https://github.com/pmdroid/paws-demo/pull/7.",
      },
      now,
    });
    await enqueueJob(db, {
      queue: "github.merge",
      jobKey: `merge:${merging.id}:${head}`,
      payload: { itemId: merging.id, summary: `${summary}\nCaller attempt: 2`, head },
      now,
    });

    const provider = createLiveStatusProvider(db, { now: () => new Date(now) });
    const list = await provider.issues();
    const parsed = parseIssueListResponse(JSON.parse(JSON.stringify(list)));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(statusIntegrity(await listRecords(provider))).toEqual([]);
    expect(parsed.response.source).toBe("live");
    expect(parsed.response.project.team).toBe("Paws");
    expect(parsed.response.issues.map((item) => [item.id, item.state])).toEqual([
      ["ENG-3", "merge_queue"],
      ["ENG-2", "awaiting_input"],
    ]);
    expect(parsed.response.issues.every((item) => item.blockers.length === 0)).toBe(true);
    const records = await issueRecords(provider);
    expect(records.issues.every((item) => item.owner === null && item.project === null)).toBe(true);
    expect(records.runs.map((run) => run.itemId).sort()).toEqual(["ENG-2", "ENG-3"]);
    const parked = records.runs.find((run) => run.itemId === "ENG-2");
    expect(parked?.state).toBe("awaiting_input");
    expect(parked?.agent).toBe("Cursor");
    expect(parked?.activity.some((line) => line.text === "Need a product decision.")).toBe(true);
    expect((await provider.questions()).questions).toEqual([
      expect.objectContaining({
        id: "q-archived",
        itemId: "ENG-2",
        title: "Include archived rows?",
        options: ["yes", "no"],
        kind: "decision",
        urgency: "blocking",
        links: [
          {
            label: "Answer in Linear",
            href: `https://linear.app/issue/${waiting.linearIdentifier}`,
          },
        ],
      }),
    ]);
    const verdict = records.verdicts.find((entry) => entry.itemId === "ENG-3");
    expect(verdict?.decision).toBe("accepted");
    expect(verdict?.headSha).toBe(head);
    expect((await provider.issue("ENG-3"))?.verdicts[0]?.baseSha).toBe(base);
    expect(verdict?.checks.map((check) => [check.id, check.kind, check.state])).toEqual([
      ["typecheck", "command", "passed"],
      ["adversarial-review", "review", "passed"],
    ]);
    expect((await provider.mergeQueue()).entries).toEqual([
      expect.objectContaining({
        position: null,
        itemId: "ENG-3",
        repository: "pmdroid/paws-demo",
        waitingFor: "ci",
        acceptedAt: new Date(now).toISOString(),
        settings: { order: "queue", mainMoved: "ci", rule: null },
      }),
    ]);
    expect(records.issues.find((item) => item.id === "ENG-3")?.pr).toEqual({
      number: 7,
      url: "https://github.com/pmdroid/paws-demo/pull/7",
      state: "open",
    });
    expect(JSON.stringify(list)).not.toContain("Audit log export");
  });

  test("a waiting task without a question row shows its question:<id> elicitation", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const item = await insertQueuedItem(db, { id: "ENG-2", sessionKey: "ses_1", now });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await enqueueOutbox(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses_1",
      idempotencyKey: "question:q-help",
      payload: { sessionId: "ses_1", body: "Closeout needs your help." },
      now,
    });
    expect((await createLiveStatusProvider(db).questions()).questions).toEqual([
      expect.objectContaining({
        id: "q-help",
        itemId: "ENG-2",
        title: "Closeout needs your help.",
      }),
    ]);
  });

  test("a bypass link ask carries its failed checks and the policy it binds to", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const head = "7f65200aa1b2c3d4";
    const item = await insertQueuedItem(db, { id: "ENG-3", sessionKey: "ses_1", now });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await seedQuestion(db, item.id, "ses_1", {
      id: "q-bypass",
      kind: "link",
      body: "Closeout needs your decision",
      options: null,
      createdAt: now,
    });
    await insertLinkAsk(db, {
      questionId: "q-bypass",
      itemId: item.id,
      kind: "bypass",
      headCommit: head,
      link: "https://paws.example/status/issues/ENG-3#closeout",
      title: "Closeout needs your decision on 7f65200.",
      detail: "Closeout stopped on 7f65200: 1 check failed (test).",
      answerers: ["delegator"],
      createdAt: now,
    });
    await saveCloseoutRecovery(db, {
      questionId: "q-bypass",
      taskId: "ENG-3",
      itemId: item.id,
      base: "base",
      head,
      policyDigest: "sha256:0eadf4c",
      failedChecks: ["test"],
      retryBaseline: [],
      summary: "Closeout: exhausted",
    });
    await saveCloseoutBypassChecks(db, "q-bypass", [
      { id: "test", kind: "command", state: "exhausted", attempt: 3, message: "exited 1" },
    ]);
    expect(
      (await createLiveStatusProvider(db).issue("ENG-3"))?.questions[0]?.linkAsk?.bypass,
    ).toEqual({
      policyDigest: "sha256:0eadf4c",
      passed: [],
      checks: [
        { id: "test", kind: "command", state: "exhausted", attempt: 3, finding: "exited 1" },
      ],
    });
  });

  test("a risk link ask carries the head's high-risk paths for the Risk card", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const head = "7f65200aa1b2c3d4";
    const item = await insertQueuedItem(db, { id: "ENG-6", sessionKey: "ses_1", now });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await seedQuestion(db, item.id, "ses_1", {
      id: "q-risk",
      kind: "link",
      body: "High-risk changes",
      options: null,
      createdAt: now,
    });
    await insertLinkAsk(db, {
      questionId: "q-risk",
      itemId: item.id,
      kind: "risk",
      headCommit: head,
      link: "https://paws.example/status/issues/ENG-6#risk",
      title: "High-risk changes in 7f65200 need your approval.",
      detail: "High-risk paths changed: `src/auth/session.ts`.",
      answerers: ["delegator"],
      createdAt: now,
    });
    await db.run((q) =>
      saveCandidateRiskSteps(q, {
        itemId: item.id,
        head,
        base: "base",
        tier: "high",
        paths: ["src/auth/session.ts"],
        classifiedAt: now,
      }),
    );
    const detail = (await createLiveStatusProvider(db).issue("ENG-6"))!;
    expect(detail.questions[0]?.linkAsk?.risk).toEqual({
      paths: ["src/auth/session.ts"],
      summary: "",
      findings: [],
    });
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    expect(parsed.ok && parsed.response.questions[0]?.linkAsk?.risk).toEqual({
      paths: ["src/auth/session.ts"],
      summary: "",
      findings: [],
    });
  });

  test("a spend link ask without a head carries its spend, and offers Split only when the route takes it", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const item = await insertQueuedItem(db, { id: "ENG-6", sessionKey: "ses_1", now });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await seedQuestion(db, item.id, "ses_1", {
      ...{ id: "q-spend", kind: "link", body: "Budget", options: null, createdAt: now },
    });
    const spend = { spentUsd: 61.5, runs: 2, budgetUsd: 60, stepUsd: 60, grantedUsd: 0 };
    await insertLinkAsk(db, {
      ...{ questionId: "q-spend", itemId: item.id, kind: "spend", headCommit: "", link: "" },
      ...{ title: "This item reached its agent spend budget.", detail: "", answerers: [] },
      createdAt: now,
      spend: {
        ...spend,
        diff: { lines: 530, files: 13 },
        split: 1,
        held: { reason: "answer", handoff: "", payload: {} },
      },
    });
    const detail = (await createLiveStatusProvider(db).issue("ENG-6"))!;
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    expect(parsed.ok && parsed.response.questions[0]?.linkAsk).toMatchObject({
      kind: "spend",
      head: "",
      spend: {
        spentUsd: 61.5,
        budgetUsd: 60,
        stepUsd: 60,
        runs: 2,
        diff: { lines: 530, files: 13 },
        split: LINK_ASK_DECISIONS.spend.includes("split"),
      },
    });
  });

  test("a turn-limit ask carries its turns and the decisions the route takes", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const item = await insertQueuedItem(db, { id: "ENG-7", sessionKey: "ses_1", now });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await seedQuestion(db, item.id, "ses_1", {
      ...{ id: "q-turns", kind: "link", body: "Turns", options: null, createdAt: now },
    });
    await insertLinkAsk(db, {
      ...{ questionId: "q-turns", itemId: item.id, kind: "spend", headCommit: "", link: "" },
      ...{ title: "This item reached its agent turn limit.", detail: "", answerers: [] },
      createdAt: now,
      spend: {
        ...{ spentUsd: 12.25, runs: 1, budgetUsd: 60, stepUsd: 60, grantedUsd: 0 },
        underBudget: true,
        turns: { count: 40, limit: 40, step: 10, granted: 0 },
        held: { reason: "answer", handoff: "", payload: {} },
      },
    });
    const detail = (await createLiveStatusProvider(db).issue("ENG-7"))!;
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    if (!parsed.ok) throw new Error(parsed.error);
    const ask = parsed.response.questions[0]!.linkAsk!;
    expect(ask.spend).toMatchObject({
      underBudget: true,
      turns: { count: 40, limit: 40, step: 10 },
    });
    expect(ask.spend).not.toHaveProperty("turns.granted");
    expect(ask.decisions).toEqual(["continue", "stop"]);
    expect(parsed.response.questions[0]!.links).toEqual([
      { label: "Answer in Linear", href: "https://linear.app/issue/ENG-7" },
    ]);
  });

  test("a rounds ask carries its split option and why Paws recommends it", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const head = "4b317d5aa1b2c3";
    const item = await insertQueuedItem(db, { id: "ENG-8", sessionKey: "ses_1", now });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await seedQuestion(db, item.id, "ses_1", {
      ...{ id: "q-rounds", kind: "link", body: "Rounds", options: null, createdAt: now },
    });
    await insertLinkAsk(db, {
      ...{ questionId: "q-rounds", itemId: item.id, kind: "rounds", headCommit: head },
      link: "https://paws.example/dashboard/issues/ENG-8#review-rounds",
      ...{ title: "Review rounds ran out on 4b317d5.", detail: "", answerers: [] },
      createdAt: now,
      rounds: {
        rounds: [{ head, findings: 2 }],
        open: [],
        bugClass: "unchecked null",
        limit: 3,
        handoff: "",
        split: 2,
        recommendSplit: "The findings sit in two modules.",
      },
    });
    const provider = createLiveStatusProvider(db);
    const overview = parseOverviewResponse(await provider.overview());
    if (!overview.ok) throw new Error(overview.error);
    expect(overview.response.questions[0]?.linkAsk?.review).toEqual({
      failedRounds: 1,
      openFindings: 0,
    });
    const detail = (await provider.issue("ENG-8"))!;
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    if (!parsed.ok) throw new Error(parsed.error);
    const ask = parsed.response.questions[0]!.linkAsk!;
    expect(ask.rounds).toMatchObject({
      split: true,
      recommendSplit: "The findings sit in two modules.",
      limit: 3,
    });
    expect(ask.decisions).toEqual(["rethink", "continue", "split", "stop"]);
  });

  test("a question on work with no Linear issue or session links to no Linear answer", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const item = await insertQueuedItem(db, { id: "local-1", sessionKey: "ses_1", now });
    await updateItem(db, item.id, { linearIssueId: null, linearIdentifier: null });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await seedQuestion(db, item.id, "ses_1", { id: "q-local", kind: "agent", createdAt: now });
    const detail = (await createLiveStatusProvider(db).issue("local-1"))!;
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.questions[0]).toMatchObject({ id: "q-local", links: [] });
  });

  test("a risk ask after an approval lists only the fix's high-risk paths", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const head = "9c1d2e3ff0a1b2c3";
    const item = await insertQueuedItem(db, { id: "ENG-6", sessionKey: "ses_1", now });
    await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await seedQuestion(db, item.id, "ses_1", {
      id: "q-risk",
      kind: "link",
      body: "High-risk changes",
      options: null,
      createdAt: now,
    });
    await insertLinkAsk(db, {
      questionId: "q-risk",
      itemId: item.id,
      kind: "risk",
      headCommit: head,
      link: "https://paws.example/status/issues/ENG-6#risk",
      title: "High-risk changes in 9c1d2e3 need your approval.",
      detail: "High-risk paths the fix changed since the approved 4b317d5: `src/auth/session.ts`.",
      answerers: ["delegator"],
      createdAt: now,
    });
    await db.run((q) =>
      saveCandidateRiskSteps(q, {
        itemId: item.id,
        head,
        base: "base",
        tier: "high",
        paths: ["src/auth/session.ts", "src/auth/token.ts"],
        classifiedAt: now,
      }),
    );
    await saveRiskFix(db, {
      itemId: item.id,
      head,
      approvedHead: "4b317d5cc2",
      approvedQuestionId: "q-approved",
      changed: ["src/auth/session.ts", "test/x.test.ts"],
      paths: ["src/auth/session.ts"],
      recordedAt: now,
    });
    const detail = (await createLiveStatusProvider(db).issue("ENG-6"))!;
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    expect(parsed.ok && parsed.response.questions[0]?.linkAsk?.risk).toEqual({
      paths: ["src/auth/session.ts"],
      since: "4b317d5cc2",
      summary: "",
      findings: [],
    });
    expect(detail.issue.riskCarryOver).toBeUndefined();
  });

  test("an item whose latest head kept the approval carries it, with the approved head", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const item = await insertQueuedItem(db, { id: "ENG-7", sessionKey: "ses_1", now });
    const risk = async (head: string, at: number) =>
      await db.run((q) =>
        saveCandidateRiskSteps(q, {
          itemId: item.id,
          head,
          base: "base",
          tier: "high",
          paths: ["src/auth/session.ts"],
          classifiedAt: at,
        }),
      );
    await risk("9c1d2e3ff0", now);
    await saveRiskFix(db, {
      itemId: item.id,
      head: "9c1d2e3ff0",
      approvedHead: "4b317d5cc2",
      approvedQuestionId: "q-approved",
      changed: ["test/x.test.ts"],
      paths: [],
      recordedAt: now,
    });
    const carried = {
      head: "9c1d2e3ff0",
      approvedHead: "4b317d5cc2",
      changed: ["test/x.test.ts"],
      reason:
        "The approval of 4b317d5 carried over: none of the files the fix changed since then is a high-risk path (`test/x.test.ts`).",
    };
    const parsed = parseIssueDetailResponse(
      JSON.parse(JSON.stringify(await createLiveStatusProvider(db).issue("ENG-7"))),
    );
    expect(parsed.ok && parsed.response.issue.riskCarryOver).toEqual(carried);
    await risk("aaaa111122", now + 1);
    expect(
      (await createLiveStatusProvider(db).issue("ENG-7"))?.issue.riskCarryOver,
    ).toBeUndefined();
  });

  test("the merge queue lists each repository's tasks in order, with what each waits for", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const head = "c".repeat(40);
    const merging = async (id: string, repository: string, ready: number | null, at: number) => {
      const item = await insertQueuedItem(db, { id, title: id, sessionKey: "ses_q", now: at });
      await beginImplementRun(db, item.id, at);
      await enterMergeQueue(db, item.id, {
        phase: "merge_queue",
        baseSha: head,
        wipCommit: head,
      });
      await enqueueJob(db, {
        queue: "github.merge",
        jobKey: `merge:${item.id}`,
        payload: { itemId: item.id, head },
        now: at,
      });
      await enqueueOutbox(db, {
        target: "linear",
        op: "activity",
        orderingKey: "ses_q",
        idempotencyKey: `${item.id}:pr:${at}`,
        payload: {
          sessionId: "ses_q",
          kind: "response",
          body: `Opened https://github.com/${repository}/pull/${at}.`,
        },
        now: at,
      });
      if (ready !== null) await joinMergeQueue(db, { itemId: item.id, repository, now: ready });
      return item;
    };
    const first = await merging("ENG-11", "acme/platform", 10, 1);
    await merging("ENG-12", "acme/platform", 20, 2);
    const review = await merging("ENG-13", "acme/web", null, 3);
    await seed(db, (q) =>
      q.orm
        .update(q.t.job)
        .set({
          payload: {
            itemId: review.id,
            head,
            mergeWait: { reason: "review", message: "Waiting for an approving review.", at: 4 },
          },
        })
        .where(sql`${q.t.job.payload}->>'itemId' = ${review.id}`),
    );
    await keepTaskMergeSettings(
      db,
      review.id,
      {
        order: "ci-green",
        mainMoved: "closeout",
        resolved: { sources: { order: "rule", mainMoved: "rule" }, rule: { label: "Bug" } },
      },
      4,
    );
    const merged = await merging("ENG-14", "acme/platform", null, 5);
    await applyWorkItemEvent(db, merged.id, "merge_accepted");
    await recordConfirmedRemoteMerge(db, {
      itemId: merged.id,
      repositoryOwner: "acme",
      repositoryName: "platform",
      pullNumber: 5,
      pullUrl: null,
      mergeSha: null,
      confirmedAt: now - 60_000,
    });
    const back = await merging("ENG-15", "acme/platform", null, 6);
    await applyWorkItemEvent(db, back.id, "restart", { kind: "restart", reason: "ci" });
    await applyWorkItemEvent(db, back.id, "dispatched");
    await enqueueJob(db, {
      queue: "run.resume",
      jobKey: `ci-failed:${back.id}:0`,
      payload: { itemId: back.id, reason: "ci-failed" },
      now: now - 120_000,
    });

    const provider = createLiveStatusProvider(db, { now: () => new Date(now) });
    const resource = parseMergeQueueResponse(await provider.mergeQueue());
    if (!resource.ok) throw new Error(resource.error);
    const queue = resource.response;
    expect(
      statusIntegrity({
        ...(await listRecords(provider)),
        mergeQueue: queue.entries,
        mergeHistory: queue.history,
      }),
    ).toEqual([]);
    expect(
      queue.entries.map((entry) => [
        entry.repository,
        entry.position,
        entry.itemId,
        entry.waitingFor,
        entry.detail,
      ]),
    ).toEqual([
      ["acme/platform", 1, "ENG-11", "ci", null],
      ["acme/platform", 2, "ENG-12", "ahead", "Starts when #1 merges"],
      ["acme/web", null, "ENG-13", "review", "Waiting for an approving review."],
    ]);
    expect(queue.entries[2]?.settings).toEqual({
      order: "ci-green",
      mainMoved: "closeout",
      rule: "Bug",
    });
    expect(first.id).toBe("ENG-11");
    expect(queue.history.map((entry) => [entry.itemId, entry.outcome, entry.reason])).toEqual([
      ["ENG-14", "merged", null],
      ["ENG-15", "back_with_agent", "ci_failed"],
    ]);
  });

  test("a re-checking task keeps its place in the merge queue, and the ready one behind it moves", async () => {
    const db = await database();
    const head = "c".repeat(40);
    for (const [index, id] of ["ENG-21", "ENG-22", "ENG-23"].entries()) {
      const item = await insertQueuedItem(db, {
        id,
        title: id,
        sessionKey: "ses_r",
        now: index + 1,
      });
      await beginImplementRun(db, item.id, index + 1);
      await enterMergeQueue(db, item.id, {
        phase: "merge_queue",
        baseSha: head,
        wipCommit: head,
      });
      await joinMergeQueue(db, {
        itemId: item.id,
        repository: "acme/platform",
        now: 10 * (index + 1),
      });
    }
    await applyWorkItemEvent(db, "ENG-21", "reverify_requested");

    const provider = createLiveStatusProvider(db);
    const parsed = parseMergeQueueResponse(await provider.mergeQueue());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(
      parsed.response.entries.map((entry) => [
        entry.position,
        entry.itemId,
        entry.waitingFor,
        entry.detail,
      ]),
    ).toEqual([
      [1, "ENG-21", "closeout", "Re-checking, keeps its place."],
      [2, "ENG-22", "ci", null],
      [3, "ENG-23", "ahead", "Starts when ENG-22 merges"],
    ]);
    const items = new Map(
      (await issueRecords(provider)).issues.map((item) => [item.id, item.mergeQueue]),
    );
    expect(items.get("ENG-21")).toMatchObject({ position: 1, ahead: null, rechecking: true });
    expect(items.get("ENG-22")).toMatchObject({ position: 2, ahead: null });
    expect(items.get("ENG-23")).toMatchObject({ position: 3, ahead: "ENG-22" });
  });

  test("an item whose last job failed on a full disk names the disk on the issue and the merge queue", async () => {
    const db = await database();
    const head = "d".repeat(40);
    const item = await insertQueuedItem(db, {
      id: "ENG-31",
      title: "Disk",
      sessionKey: "ses_d",
      now: 1,
    });
    await beginImplementRun(db, item.id, 1);
    await enterMergeQueue(db, item.id, {
      phase: "merge_queue",
      baseSha: head,
      wipCommit: head,
    });
    await joinMergeQueue(db, { itemId: item.id, repository: "acme/platform", now: 10 });
    const job = await enqueueJob(db, {
      queue: "github.merge",
      payload: { itemId: item.id },
      now: 20,
    });
    const reason = "Paws's host is out of disk space (/tmp, 12 MB left)";
    await updateJob(db, job, { lastError: `push failed: ${reason}: fatal: Out of diskspace` });

    const provider = createLiveStatusProvider(db);
    const detail = parseIssueDetailResponse(await provider.issue("ENG-31"));
    if (!detail.ok) throw new Error(detail.error);
    expect(detail.response.issue.hostDiskFull).toBe(reason);
    const queue = parseMergeQueueResponse(await provider.mergeQueue());
    if (!queue.ok) throw new Error(queue.error);
    expect(queue.response.entries[0]?.detail).toBe(reason);

    await updateJob(db, job, { lastError: "push failed: permission denied" });
    expect((await provider.issue("ENG-31"))?.issue.hostDiskFull).toBeUndefined();
  });

  test("an item backing off after a full disk keeps the notice until its retry runs", async () => {
    const db = await database();
    const item = await insertQueuedItem(db, {
      id: "ENG-32",
      title: "Disk",
      sessionKey: "ses_e",
      now: 1,
    });
    const failed = await enqueueJob(db, {
      queue: "run.resume",
      payload: { itemId: item.id },
      now: 10,
    });
    await updateJob(db, failed, { status: "done" });
    const reason = "Paws's host is out of disk space (/tmp, 0 KB left)";
    const retry = await enqueueJob(db, {
      queue: "run.resume",
      payload: { itemId: item.id, reason: "transient_failure", lastError: `${reason}: ENOSPC` },
      runAt: 1_000,
      now: 20,
    });
    const provider = createLiveStatusProvider(db);
    expect((await provider.issue("ENG-32"))?.issue.hostDiskFull).toBe(reason);
    await updateJob(db, retry, { status: "done" });
    expect((await provider.issue("ENG-32"))?.issue.hostDiskFull).toBeUndefined();
  });

  test("the merge queue names each task's bound repository without a configured repo", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const head = "c".repeat(40);
    const bound = async (id: string, at: number) => {
      const item = await insertQueuedItem(db, { id, title: id, sessionKey: "ses_b", now: at });
      await bindWorkItemRepository(db, item.id, {
        owner: "pmdroid",
        repo: "paws-app",
        remoteUrl: "https://github.com/pmdroid/paws-app.git",
      });
      await beginImplementRun(db, item.id, at);
      await enterMergeQueue(db, item.id, {
        phase: "merge_queue",
        baseSha: head,
        wipCommit: head,
      });
      return item;
    };
    await bound("ENG-21", 1);
    const back = await bound("ENG-22", 2);
    await applyWorkItemEvent(db, back.id, "restart", { kind: "restart", reason: "ci" });
    await applyWorkItemEvent(db, back.id, "dispatched");
    await enqueueJob(db, {
      queue: "run.resume",
      jobKey: `ci-failed:${back.id}:0`,
      payload: { itemId: back.id, reason: "ci-failed" },
      now: now - 120_000,
    });

    const provider = createLiveStatusProvider(db, { now: () => new Date(now) });
    const parsed = parseMergeQueueResponse(await provider.mergeQueue());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.entries.map((entry) => [entry.itemId, entry.repository])).toEqual([
      ["ENG-21", "pmdroid/paws-app"],
    ]);
    expect(
      parsed.response.history.map((entry) => [entry.itemId, entry.repository, entry.outcome]),
    ).toEqual([["ENG-22", "pmdroid/paws-app", "back_with_agent"]]);
    expect(parsed.response.issues.map((issue) => issue.id).sort()).toEqual(["ENG-21", "ENG-22"]);
    const html = renderMergeQueue(parsed.response);
    expect(html.match(/data-merge-lane=/g)).toHaveLength(1);
    expect(html).toContain(" · pmdroid/paws-app</span>");
    expect(html).not.toContain("unknown");
    expect(html).not.toContain("repository not known");
  });

  test("Closeout checks leave out policy items that did not apply to the change", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const head = "c".repeat(40);
    const item = await insertQueuedItem(db, {
      id: "ENG-5",
      title: "Docs only",
      sessionKey: "ses_5",
      now,
    });
    await beginImplementRun(db, item.id, now);
    await enterMergeQueue(db, item.id, {
      phase: "merge_queue",
      baseSha: "d".repeat(40),
      wipCommit: head,
    });
    const identity = {
      taskId: item.id,
      base: "d".repeat(40),
      head,
      policyDigest: "sha256:policy",
      policyPath: ".agents/closeout.yaml",
    };
    const step = (id: string, state: CloseoutStepWrite["state"], ordinal: number) => ({
      id,
      kind: "command" as const,
      state,
      command: id,
      detail: null,
      attempt: 1,
      timeoutSeconds: null,
      startedAt: now,
      finishedAt: now,
      exitCode: state === "passed" ? 0 : null,
      timedOut: false,
      timeoutReason: null,
      truncated: false,
      logPath: null,
      evidencePath: null,
      findings: null,
      ordinal,
    });
    await upsertCloseoutStep(db, item.id, identity, step("test", "passed", 0), now);
    await upsertCloseoutStep(db, item.id, identity, step("typecheck", "skipped", 1), now);
    await finishCloseoutProgress(db, item.id, identity, "accepted", now);
    const list = await issueRecords(createLiveStatusProvider(db, { now: () => new Date(now) }));
    expect(list.verdicts[0]?.checks.map((check) => [check.id, check.state])).toEqual([
      ["test", "passed"],
    ]);
  });

  test("the list carries open items and finished items of the last 24 hours, at most 50", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const finish = async (id: string, at: number) => {
      await insertQueuedItem(db, { id, title: id, now: at - 1_000 });
      await applyWorkItemEvent(db, id, "cancel", { now: at });
    };
    await insertQueuedItem(db, { id: "ENG-OPEN", title: "Open", now: now - 7 * STATUS_RECENT_MS });
    await finish("ENG-OLD", now - STATUS_RECENT_MS - 60_000);
    await finish("ENG-RECENT", now - 60_000);
    const provider = createLiveStatusProvider(db, { now: () => new Date(now) });
    const ids = (await provider.issues()).issues.map((item) => item.id);
    expect(ids).toContain("ENG-OPEN");
    expect(ids).toContain("ENG-RECENT");
    expect(ids).not.toContain("ENG-OLD");
    const old = await provider.issue("ENG-OLD");
    expect(old && [old.issue, ...old.earlierSessions].map((item) => [item.id, item.state])).toEqual(
      [["ENG-OLD", "stopped"]],
    );

    for (let index = 0; index < STATUS_RECENT_LIMIT + 5; index += 1)
      await finish(`ENG-${100 + index}`, now - 120_000 - index * 1_000);
    const capped = (await provider.issues()).issues;
    const finished = capped.filter((item) => item.state !== "queued").map((item) => item.id);
    expect(finished).toHaveLength(STATUS_RECENT_LIMIT);
    expect(finished).toContain("ENG-RECENT");
    expect(finished).toContain("ENG-100");
    expect(finished).not.toContain(`ENG-${100 + STATUS_RECENT_LIMIT + 4}`);
    expect(capped.map((item) => item.id)).toContain("ENG-OPEN");
    const parsed = parseIssueListResponse(JSON.parse(JSON.stringify(await provider.issues())));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(statusIntegrity(await listRecords(provider))).toEqual([]);
  });

  test("the item detail reads each review round's findings from the stored review evidence", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const base = "d".repeat(40);
    const pawsHome = mkdtempSync(join(tmpdir(), "paws-reviews-"));
    homes.push(pawsHome);
    const item = await insertQueuedItem(db, {
      id: "ENG-11",
      title: "Reviews",
      sessionKey: "ses_11",
      now,
    });
    await beginImplementRun(db, item.id, now);
    await enterMergeQueue(db, item.id, {
      phase: "merge_queue",
      baseSha: base,
      wipCommit: "c".repeat(40),
    });
    const rounds = [
      {
        head: "a".repeat(40),
        findings: [
          {
            severity: "P1",
            location: "src/auth.ts:10",
            explanation: "token leaks",
            evidence: "e1",
          },
          { severity: "P2", location: "src/old.ts:4", explanation: "<b>stale</b>", evidence: "e2" },
        ],
        preExisting: [],
      },
      {
        head: "c".repeat(40),
        findings: [
          {
            severity: "P1",
            location: "src/auth.ts:12",
            explanation: "token leaks",
            evidence: "e3",
          },
          { severity: "P2", location: "src/legacy.ts:3", explanation: "old code", evidence: "e4" },
        ],
        preExisting: [1],
      },
    ];
    for (const [index, round] of rounds.entries()) {
      const at = now + index * 1000;
      const evidencePath = `evidence/policy/${round.head}/independent-review/${index + 1}.json`;
      const file = join(pawsHome, "closeout", "evidence", item.id, evidencePath);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          specVersion: "0.1",
          recordType: "review",
          task: item.id,
          itemId: "independent-review",
          base,
          head: round.head,
          policyDigest: "sha256:policy",
          attempt: index + 1,
          findings: round.findings,
          artifacts: [],
        }),
      );
      const identity = { taskId: item.id, base, head: round.head, policyDigest: "sha256:policy" };
      await upsertCloseoutStep(
        db,
        item.id,
        { ...identity, policyPath: null },
        {
          id: "independent-review",
          kind: "review",
          state: "failed",
          command: "",
          detail: "finding at P1 meets failOn P1",
          attempt: index + 1,
          timeoutSeconds: null,
          startedAt: at,
          finishedAt: at,
          exitCode: null,
          timedOut: false,
          timeoutReason: null,
          truncated: false,
          logPath: null,
          evidencePath,
          findings: null,
          ordinal: -1,
          failOn: "P1",
          preExisting: round.preExisting,
        },
        at,
      );
      await finishCloseoutProgress(db, item.id, { ...identity, policyPath: null }, "rejected", at);
    }
    await bindWorkItemRepository(db, item.id, {
      owner: "acme",
      repo: "widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
    });
    await saveReviewFindingIssue(db, {
      key: reviewFindingKey({
        repository: "acme/widgets",
        location: "src/legacy.ts:3",
        text: "old code",
      })!,
      repository: "acme/widgets",
      path: "src/legacy.ts",
      lines: "3",
      sourceKind: "linear",
      sourceRef: "issue-uuid",
      identifier: "PAS-123",
      url: "https://linear.app/kyku/issue/PAS-123",
      itemId: "ENG-other",
      filedBy: null,
      filedAt: now,
    });
    const provider = createLiveStatusProvider(db, {
      now: () => new Date(now + 5000),
      pawsHome,
    });
    expect(JSON.stringify(await provider.issues())).not.toContain("token leaks");
    const scoped = createLiveStatusProvider(db, { pawsHome, sessionIds: ["ses_11"] });
    const detail = (await scoped.issue("ENG-11"))!;
    expect(detail.verdicts[0]!.reviews![0]!.rounds[1]!.findings[1]!.filed).toBeUndefined();
    const [review] = (await provider.issue("ENG-11"))!.verdicts[0]!.reviews!;
    expect(review!.id).toBe("independent-review");
    const mark = (finding: {
      location: string;
      preExisting: boolean;
      blocking: boolean;
      since: string | null;
    }) => [finding.location, finding.preExisting, finding.blocking, finding.since];
    expect(review!.rounds[0]!.findings.map(mark)).toEqual([
      ["src/auth.ts:10", false, true, null],
      ["src/old.ts:4", false, false, null],
    ]);
    const latest = review!.rounds[1]!;
    expect(latest.failOn).toBe("P1");
    expect(latest.findings.map(mark)).toEqual([
      ["src/auth.ts:12", false, true, "open"],
      ["src/legacy.ts:3", true, false, "new"],
    ]);
    expect(latest.fixed.map((finding) => finding.explanation)).toEqual(["<b>stale</b>"]);
    expect(latest.findings.map((finding) => finding.filed)).toEqual([
      undefined,
      { identifier: "PAS-123", url: "https://linear.app/kyku/issue/PAS-123" },
    ]);
  });

  test("the item detail carries one issue's Closeout attempts without check logs", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const base = "d".repeat(40);
    const item = await insertQueuedItem(db, {
      id: "ENG-8",
      title: "Detail",
      sessionKey: "ses_8",
      now,
    });
    const blocked = await insertQueuedItem(db, { id: "ENG-9", sessionKey: "ses_8", now: now + 1 });
    await insertQueuedItem(db, { id: "ENG-10", sessionKey: "ses_other", now });
    await saveTaskBlocks(
      db,
      [blocked.linearIssueId!],
      [{ blockerLinearIssueId: item.linearIssueId!, blockedLinearIssueId: blocked.linearIssueId! }],
    );
    await beginImplementRun(db, item.id, now);
    await enterMergeQueue(db, item.id, {
      phase: "merge_queue",
      baseSha: base,
      wipCommit: "c".repeat(40),
    });
    for (const [index, head] of ["a".repeat(40), "c".repeat(40)].entries()) {
      const at = now + index * 1000;
      const identity = {
        taskId: item.id,
        base,
        head,
        policyDigest: "sha256:policy",
        policyPath: null,
      };
      await upsertCloseoutStep(
        db,
        item.id,
        identity,
        {
          id: "test",
          kind: "command",
          state: index === 0 ? "failed" : "passed",
          command: "bun test",
          detail: null,
          attempt: index + 1,
          timeoutSeconds: null,
          startedAt: at,
          finishedAt: at,
          exitCode: index === 0 ? 1 : 0,
          timedOut: false,
          timeoutReason: null,
          truncated: false,
          logPath: null,
          evidencePath: null,
          findings: index === 0 ? "test failed" : null,
          ordinal: 0,
        },
        at,
      );
      await upsertCloseoutStep(
        db,
        item.id,
        identity,
        {
          id: "export",
          kind: "review",
          command: "Verify stage · Export validator",
          state: index === 0 ? "failed" : "passed",
          detail: null,
          attempt: index + 1,
          timeoutSeconds: null,
          startedAt: at,
          finishedAt: at,
          exitCode: null,
          timedOut: false,
          timeoutReason: null,
          truncated: false,
          logPath: null,
          evidencePath: null,
          findingSeverities: index === 0 ? ["P1"] : [],
          findings: index === 0 ? "Missing file\nEvidence export · abc" : null,
          ordinal: 1,
        },
        at,
      );
      await appendCloseoutOutput(db, item.id, identity, "test", "stderr", "secret log", false, at);
      await finishCloseoutProgress(
        db,
        item.id,
        identity,
        index === 0 ? "rejected" : "accepted",
        at,
      );
    }
    const provider = createLiveStatusProvider(db, {
      now: () => new Date(now + 5000),
      sessionIds: ["ses_8"],
    });
    const list = JSON.stringify(await provider.issues());
    expect(list).not.toContain("secret log");
    expect(list).not.toContain("test failed");
    const detail = (await provider.issue("ENG-8"))!;
    expect([detail.issue, ...detail.earlierSessions].map((entry) => entry.id)).toEqual(["ENG-8"]);
    expect(detail.blocks).toEqual(["ENG-9"]);
    const attempts = detail.verdicts[0]!.attempts!;
    expect(attempts.map((attempt) => [attempt.decision, attempt.checks[0]?.findings])).toEqual([
      ["rejected", "test failed"],
      ["accepted", null],
    ]);
    expect(JSON.stringify(detail)).not.toContain("secret log");
    expect(await provider.issue("ENG-10")).toBeNull();
    expect((await createLiveStatusProvider(db).issue("ENG-10"))?.issue.id).toBe("ENG-10");

    const get = (id: string) =>
      handleStatusRequest(new Request(`http://127.0.0.1/api/issues/${id}`), {
        store: db,
        sessionIds: ["ses_8"],
      });
    const response = (await get("ENG-8"))!;
    expect(response.status).toBe(200);
    const parsed = parseIssueDetailResponse(await response.json());
    expect(parsed.ok && parsed.response.issue.id).toBe("ENG-8");
    expect(parsed.ok && parsed.response.verdicts[0]!.attempts?.[0]?.checks[1]).toMatchObject({
      kind: "verify",
      command: "Export validator",
      state: "failed",
      findings: "Missing file\nEvidence export · abc",
    });
    expect((await get("ENG-10"))?.status).toBe(404);
    expect((await get("ENG-404"))?.status).toBe(404);
  });

  test("the item detail's risk block has the tier, each path's list and the security review", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const base = "d".repeat(40);
    const head = "c".repeat(40);
    const item = await insertQueuedItem(db, {
      id: "ENG-11",
      title: "Risk",
      sessionKey: "ses_11",
      now,
    });
    const docs = await insertQueuedItem(db, { id: "ENG-12", sessionKey: "ses_11", now });
    const provider = createLiveStatusProvider(db, { now: () => new Date(now + 5000) });
    expect((await provider.issue("ENG-11"))?.risk).toBeNull();
    const identity = (taskId: string) => ({
      taskId,
      base,
      head,
      policyDigest: "sha256:policy",
      policyPath: ".agents/closeout.yaml",
    });
    const review = (state: CloseoutStepWrite["state"], detail: string | null) => ({
      id: "security-review",
      kind: "review" as const,
      state,
      command: "security-review",
      detail,
      attempt: 1,
      timeoutSeconds: null,
      startedAt: now,
      finishedAt: now,
      exitCode: null,
      timedOut: false,
      timeoutReason: null,
      truncated: false,
      logPath: null,
      evidencePath: null,
      findings: null,
      ordinal: 0,
    });
    await upsertCloseoutStep(db, item.id, identity(item.id), review("passed", null), now);
    await finishCloseoutProgress(db, item.id, identity(item.id), "accepted", now);
    await db.run((q) =>
      saveCandidateRiskSteps(q, {
        itemId: item.id,
        head,
        base,
        tier: "high",
        paths: ["infra/main.tf", "src/auth/session.ts"],
        matches: [
          { path: "infra/main.tf", lists: ["file"] },
          { path: "src/auth/session.ts", lists: ["settings", "file"] },
        ],
        classifiedAt: now,
      }),
    );
    await upsertCloseoutStep(
      db,
      docs.id,
      identity(docs.id),
      review("skipped", "no changed path matches"),
      now,
    );
    await finishCloseoutProgress(db, docs.id, identity(docs.id), "accepted", now);
    await db.run((q) =>
      saveCandidateRiskSteps(q, {
        itemId: docs.id,
        head,
        base,
        tier: "normal",
        paths: [],
        matches: [],
        classifiedAt: now,
      }),
    );
    const high = parseIssueDetailResponse(
      JSON.parse(JSON.stringify(await provider.issue("ENG-11"))),
    );
    if (!high.ok) throw new Error(high.error);
    expect(high.response.risk).toEqual({
      tier: "high",
      head,
      base,
      classifiedAt: new Date(now).toISOString(),
      paths: [
        { path: "infra/main.tf", lists: ["file"] },
        { path: "src/auth/session.ts", lists: ["settings", "file"] },
      ],
      securityReview: { state: "passed", detail: null, head },
      automaticApproval: "Manual approval required",
    });
    expect((await provider.issue("ENG-12"))?.risk).toMatchObject({
      tier: "normal",
      paths: [],
      securityReview: { state: "skipped", detail: "no changed path matches", head },
    });
  });

  test("a check log is read only for a check of that issue's Closeout attempt", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const base = "d".repeat(40);
    const seedCheck = async (id: string, session: string, check: string, output: string) => {
      const item = await insertQueuedItem(db, { id, sessionKey: session, now });
      await beginImplementRun(db, item.id, now);
      await enterMergeQueue(db, item.id, {
        phase: "merge_queue",
        baseSha: base,
        wipCommit: "c".repeat(40),
      });
      const identity = {
        taskId: item.id,
        base,
        head: "c".repeat(40),
        policyDigest: "sha256:policy",
        policyPath: null,
      };
      await upsertCloseoutStep(
        db,
        item.id,
        identity,
        {
          id: check,
          kind: "command",
          state: "failed",
          command: "bun test",
          detail: null,
          attempt: 1,
          timeoutSeconds: null,
          startedAt: now,
          finishedAt: now,
          exitCode: 1,
          timedOut: false,
          timeoutReason: null,
          truncated: false,
          logPath: null,
          evidencePath: null,
          findings: null,
          ordinal: 0,
        },
        now,
      );
      await appendCloseoutOutput(db, item.id, identity, check, "stderr", output, false, now);
      await appendCloseoutOutput(db, item.id, identity, check, "stdout", `${id} out`, false, now);
      await finishCloseoutProgress(db, item.id, identity, "rejected", now);
    };
    await seedCheck("ENG-11", "ses_11", "unit", "unit failed");
    await seedCheck("ENG-12", "ses_11", "lint", "lint failed");
    await seedCheck("ENG-13", "ses_other", "unit", "hidden failure");
    const provider = createLiveStatusProvider(db, {
      now: () => new Date(now + 5000),
      sessionIds: ["ses_11"],
    });
    const request = (itemId: string, checkId: string, attempt = 1) => ({
      itemId,
      attempt,
      checkId,
    });
    expect(await provider.checkLog(request("ENG-11", "unit"))).toEqual({
      stdout: "ENG-11 out",
      stderr: "unit failed",
    });
    expect(await provider.checkLog(request("ENG-11", "lint"))).toBeNull();
    expect(await provider.checkLog(request("ENG-11", "unit", 2))).toBeNull();
    expect(await provider.checkLog(request("ENG-13", "unit"))).toBeNull();

    const get = (path: string) =>
      handleStatusRequest(new Request(`http://127.0.0.1/api/issues/${path}/log`), {
        store: db,
        sessionIds: ["ses_11"],
      });
    const mine = (await get("ENG-11/attempts/1/checks/unit"))!;
    expect(mine.status).toBe(200);
    expect(await mine.json()).toEqual({
      generatedAt: expect.any(String),
      stdout: "ENG-11 out",
      stderr: "unit failed",
      truncated: false,
      fullPath: null,
    });
    const other = (await get("ENG-11/attempts/1/checks/lint"))!;
    const hidden = (await get("ENG-13/attempts/1/checks/unit"))!;
    expect(other.status).toBe(404);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain("hidden failure");
  });

  test("a review keeps its measured duration and tokens when a later evaluation reads it again", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const item = await insertQueuedItem(db, {
      id: "ENG-7",
      title: "Review",
      sessionKey: "ses_7",
      now,
    });
    const { run } = await beginImplementRun(db, item.id, now);
    await applyWorkItemEvent(db, item.id, "turn_ended");
    await withoutForeignKeys(db);
    await seedRunner(db, "box");
    await seedCommand(db, `command-${run.id}`, { runnerId: "box", runId: run.id, kind: "review" });
    await seedWork(db, run.id, "box");
    const identity = {
      taskId: item.id,
      base: "d".repeat(40),
      head: "c".repeat(40),
      policyDigest: "sha256:policy",
      policyPath: ".agents/closeout.yaml",
    };
    const review = async (state: CloseoutStepWrite["state"], at: number, extra = {}) =>
      await upsertCloseoutStep(
        db,
        item.id,
        identity,
        {
          id: "independent-review",
          kind: "review",
          state,
          command: "",
          detail: null,
          attempt: 1,
          timeoutSeconds: null,
          startedAt: state === "running" ? at : null,
          finishedAt: state === "running" ? null : at,
          exitCode: null,
          timedOut: false,
          timeoutReason: null,
          truncated: false,
          logPath: null,
          evidencePath: null,
          findings: null,
          ordinal: -1,
          ...extra,
        },
        at,
      );
    await review("running", now);
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerEvent).values({
        runId: run.id,
        generation: 1,
        sequence: 1,
        receivedAt: now,
        payload: {},
      }),
    );
    const data = { rawInput: "private args", rawOutput: "private output" };
    const update = { sessionUpdate: "tool_call", title: "Bash", ...data };
    const provider = createLiveStatusProvider(db, {
      now: () => new Date(now + 180_000),
      checkActivity: { openEvent: async () => ({ type: "activity", update }) },
    });
    const read = async () => (await provider.issue(item.id))!.verdicts[0]!.checks[0]!;
    const detail = await provider.issue(item.id);
    const active = detail?.verdicts[0]?.checks[0];
    const lastActivityAt = new Date(now).toISOString();
    expect(active).toMatchObject({
      runner: "box",
      lastActivityAt,
      lastAction: "Bash",
      waiting: null,
    });
    expect(JSON.stringify(detail)).not.toContain("private");
    await db.run((q) => endRunnerWorkSteps(q, run.id, 1, now));
    await enqueueJob(db, {
      queue: "run.reverify",
      payload: { itemId: item.id, capacityWait: { since: now, attempt: 0, runnerIds: ["box"] } },
    });
    expect((await read()).waiting).toEqual({ kind: "slot" });
    const resetsAt = now + 240_000;
    await startUsagePause(db, {
      runId: run.id,
      itemId: item.id,
      runnerId: "box",
      agent: "codex",
      pausedAt: now,
      resetsAt,
      resumeAt: resetsAt,
    });
    const reset = new Date(resetsAt).toISOString();
    expect((await read()).waiting).toEqual({
      kind: "usage_limit",
      agent: "codex",
      resetsAt: reset,
    });
    await review("passed", now + 200_000, { durationMs: 180_000, tokens: 52_000 });
    await review("passed", now + 900_000);
    await finishCloseoutProgress(db, item.id, identity, "accepted", now + 900_000);
    const check = (
      await createLiveStatusProvider(db, {
        now: () => new Date(now + 900_000),
      }).issue("ENG-7")
    )?.verdicts[0]?.checks[0];
    for (const field of ["runner", "lastActivityAt", "waiting", "lastAction"])
      expect(check).not.toHaveProperty(field);
    expect(check?.elapsedMs).toBe(180_000);
    expect(check?.tokens).toBe(52_000);
    await review("running", now + 950_000);
    const rerun = (
      await createLiveStatusProvider(db, {
        now: () => new Date(now + 960_000),
      }).issue("ENG-7")
    )?.verdicts[0]?.checks[0];
    expect(rerun?.elapsedMs).toBe(10_000);
    expect(rerun?.tokens ?? null).toBeNull();
  });

  test("a re-check of a rebased head starts a new round of Closeout attempts", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const base = "d".repeat(40);
    const item = await insertQueuedItem(db, {
      id: "ENG-6",
      title: "Rebased",
      sessionKey: "ses_6",
      now,
    });
    await beginImplementRun(db, item.id, now);
    await enterMergeQueue(db, item.id, {
      phase: "merge_queue",
      baseSha: base,
      wipCommit: "b".repeat(40),
    });
    const attempt = async (head: string, at: number, state: "failed" | "passed") => {
      const identity = {
        taskId: item.id,
        base,
        head,
        policyDigest: "sha256:policy",
        policyPath: ".agents/closeout.yaml",
      };
      await upsertCloseoutStep(
        db,
        item.id,
        identity,
        {
          id: "test",
          kind: "command",
          state,
          command: "bun test",
          detail: null,
          attempt: 1,
          timeoutSeconds: null,
          startedAt: at,
          finishedAt: at,
          exitCode: state === "passed" ? 0 : 1,
          timedOut: false,
          timeoutReason: null,
          truncated: false,
          logPath: null,
          evidencePath: null,
          findings: null,
          ordinal: 0,
        },
        at,
      );
      await finishCloseoutProgress(
        db,
        item.id,
        identity,
        state === "passed" ? "accepted" : "rejected",
        at,
      );
    };
    await attempt("a".repeat(40), now, "failed");
    await attempt("b".repeat(40), now + 1, "passed");
    await startCloseoutRound(db, {
      itemId: item.id,
      head: "c".repeat(40),
      retryBaseline: ["a", "b"],
      startedAt: now + 2,
    });
    await attempt("c".repeat(40), now + 3, "passed");
    const detail = await createLiveStatusProvider(db, {
      now: () => new Date(now + 4),
    }).issue("ENG-6");
    const attempts = detail?.verdicts.find((verdict) => verdict.itemId === "ENG-6")?.attempts;
    expect(attempts?.map((entry) => [entry.number, entry.round, entry.headSha?.[0]])).toEqual([
      [1, 1, "a"],
      [2, 1, "b"],
      [3, 2, "c"],
    ]);
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    expect(parsed.ok).toBe(true);
  });

  test("summarized CI logs remain locally readable without an external URL", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    await insertQueuedItem(db, { id: "ENG-7", title: "CI", now });
    const logTail = "full CI failure\n".repeat(6000);
    await recordCiRound(db, {
      itemId: "ENG-7",
      head: "a".repeat(40),
      runId: null,
      next: "asked",
      fix: null,
      fixLimit: 3,
      recordedAt: now,
      checks: [
        {
          name: "test",
          state: "failed",
          url: null,
          startedAt: null,
          completedAt: null,
          logTail,
          logSource: "actions",
        },
      ],
    });
    const provider = createLiveStatusProvider(db);
    const detail = await provider.issue("ENG-7");
    const check = detail!.ciRounds[0]!.checks[0]!;
    expect(Buffer.byteLength(check.logTail!)).toBeLessThan(4096);
    expect(check.url).toBeNull();
    expect(check.logPath).toBe("/api/issues/ENG-7/attempts/1/checks/1/log?ci=1&full=1");
    const response = await handleStatusRequest(new Request(`http://paws.test${check.logPath}`), {
      provider,
    });
    expect(response!.status).toBe(200);
    expect(((await response!.json()) as IssueCheckLogResponse).stdout).toBe(logTail);
    const tail = await handleStatusRequest(
      new Request("http://paws.test/api/issues/ENG-7/attempts/1/checks/1/log?ci=1"),
      { provider },
    );
    const body = (await tail!.json()) as IssueCheckLogResponse;
    expect(body.truncated).toBe(true);
    expect(body.fullPath).toBe(check.logPath!);
    const restricted = createLiveStatusProvider(db, { sessionIds: ["other"] });
    expect(
      await restricted.checkLog({ itemId: "ENG-7", attempt: 1, checkId: "1", ci: true }),
    ).toBeNull();
  });

  test("CI rounds carry every check on the head and the failing checks' log tails", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const item = await insertQueuedItem(db, { id: "ENG-7", title: "CI", sessionKey: "ses_7", now });
    const { run } = await beginImplementRun(db, item.id, now);
    const check = (
      name: string,
      state: "passed" | "failed" | "running" | "skipped",
      logTail: string | null = null,
    ) => ({
      name,
      state,
      url: `https://github.com/acme/app/runs/${name}`,
      startedAt: "2026-10-22T10:00:00Z",
      completedAt: state === "running" ? null : "2026-10-22T10:04:51Z",
      logTail,
      logSource: logTail === null ? null : ("actions" as const),
    });
    await recordCiRound(db, {
      itemId: item.id,
      head: "a".repeat(40),
      runId: run.id,
      next: "agent",
      fix: 1,
      fixLimit: 3,
      checks: [
        check("lint", "passed"),
        check("test", "failed", "1 fail\ntoken ghp_abcdefghijklmnopqrstuvwxyz0123"),
        check("e2e", "running"),
      ],
      recordedAt: now + 1,
    });
    await recordCiRound(db, {
      itemId: item.id,
      head: "b".repeat(40),
      runId: run.id,
      next: "asked",
      fix: null,
      fixLimit: 3,
      checks: [
        check("lint", "passed"),
        check("test", "failed", "still 1 fail"),
        check("docs", "skipped"),
      ],
      recordedAt: now + 2,
    });
    const detail = await createLiveStatusProvider(db, {
      now: () => new Date(now + 3),
    }).issue("ENG-7");
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(detail)));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const rounds = parsed.response.ciRounds;
    expect(
      rounds.map((round) => [round.itemId, round.round, round.head[0], round.next, round.fix]),
    ).toEqual([
      ["ENG-7", 1, "a", "agent", 1],
      ["ENG-7", 2, "b", "asked", null],
    ]);
    expect(rounds[0]?.runId).toBe(run.id);
    expect(rounds[0]?.fixLimit).toBe(3);
    expect(rounds[0]?.recordedAt).toBe(new Date(now + 1).toISOString());
    expect(rounds[0]?.checks.map((entry) => [entry.name, entry.state, entry.completedAt])).toEqual([
      ["lint", "passed", "2026-10-22T10:04:51Z"],
      ["test", "failed", "2026-10-22T10:04:51Z"],
      ["e2e", "running", null],
    ]);
    expect(rounds[0]?.checks[1]).toMatchObject({
      url: "https://github.com/acme/app/runs/test",
      logSource: "actions",
      logTail: "1 fail\ntoken [redacted]",
    });
    expect(rounds[1]?.checks.map((entry) => entry.state)).toEqual(["passed", "failed", "skipped"]);
    expect(await createLiveStatusProvider(db, { sessionIds: ["other"] }).issue("ENG-7")).toBeNull();
  });

  test.each([
    ["merged", "code", null, true],
    ["merged", "code", "merged-head", false],
    ["completed", "code", null, true],
    ["completed", "answer", null, false],
    ["completed", "artifact", null, false],
    ["cancelled", "code", null, true],
  ] as const)(
    "blocker %s in %s mode with merge SHA %s is named: %s",
    async (state, mode, mergeSha, named) => {
      const db = await database();
      const blocker = await insertQueuedItem(db, { id: "PAS-709", now: 10 });
      const blocked = await insertQueuedItem(db, { id: "PAS-710", now: 20 });
      await updateItem(db, blocker.id, { state });
      await saveTaskMode(db, blocker.id, mode);
      if (mergeSha)
        await recordConfirmedRemoteMerge(db, {
          itemId: blocker.id,
          repositoryOwner: "pmdroid",
          repositoryName: "paws-app",
          pullNumber: 1,
          pullUrl: null,
          mergeSha,
          confirmedAt: 30,
        });
      await saveTaskBlocks(
        db,
        [blocked.linearIssueId!],
        [
          {
            blockerLinearIssueId: blocker.linearIssueId!,
            blockedLinearIssueId: blocked.linearIssueId!,
          },
        ],
      );
      const list = await createLiveStatusProvider(db).issues();
      const item = list.issues.find((entry) => entry.id === "PAS-710")!;
      expect(item.blockers).toEqual(named ? ["PAS-709"] : []);
      expect(waitReason(item)).toBe(named ? "Blocked by PAS-709" : "Waiting to start");
    },
  );

  test("task blocks use the latest item on a Linear issue and skip issues with no item", async () => {
    const db = await database();
    const older = await insertQueuedItem(db, { id: "older", title: "Old", now: 10 });
    const newer = await insertQueuedItem(db, { id: "newer", title: "New", now: 20 });
    const blocked = await insertQueuedItem(db, { id: "blocked", title: "Blocked", now: 30 });
    await updateItem(db, older.id, { state: "completed", linearIdentifier: "ENG-OLD" });
    await updateItem(db, newer.id, {
      linearIssueId: older.linearIssueId!,
      linearIdentifier: "ENG-NEW",
    });
    await updateItem(db, blocked.id, { linearIdentifier: "ENG-BLOCK" });
    await saveTaskBlocks(
      db,
      [blocked.linearIssueId!],
      [
        {
          blockerLinearIssueId: older.linearIssueId!,
          blockedLinearIssueId: blocked.linearIssueId!,
        },
        {
          blockerLinearIssueId: "lin-missing",
          blockedLinearIssueId: blocked.linearIssueId!,
        },
      ],
    );
    const provider = createLiveStatusProvider(db, { now: () => new Date(30) });
    const list = await provider.issues();
    expect(list.issues.find((item) => item.id === "ENG-BLOCK")?.blockers).toEqual(["ENG-NEW"]);
    expect(list.issues.some((item) => item.id === "ENG-OLD")).toBe(true);
    expect(statusIntegrity(await listRecords(provider))).toEqual([]);
  });

  test("the serving database is the single source despite retired overrides", async () => {
    const db = await database();
    await insertQueuedItem(db, { id: "ENG-9", title: "Hang", now: 1 });
    const live = await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      store: db,
      env: {},
    });
    const liveBody = (await live?.json()) as { source: string; issues: Array<{ id: string }> };
    expect(liveBody.source).toBe("live");
    expect(liveBody.issues.map((item) => item.id)).toEqual(["ENG-9"]);

    const query = await handleStatusRequest(
      new Request("http://127.0.0.1/api/issues?engine=demo"),
      { store: db, env: {} },
    );
    const queryBody = (await query?.json()) as { source: string; issues: Array<{ id: string }> };
    expect(queryBody.source).toBe("live");
    expect(queryBody.issues.map((item) => item.id)).toEqual(["ENG-9"]);

    const flagged = await handleStatusRequest(new Request("http://127.0.0.1/api/issues"), {
      store: db,
      env: { PAWS_STATUS_DEMO: "1" },
    });
    const flaggedBody = (await flagged?.json()) as { source: string };
    expect(flaggedBody.source).toBe("live");
  });
  test("intake queue and Linear budget come from the inbox and the ledger, scoped to the session", async () => {
    const db = await database();
    await inboxEvent(db, {
      dedupeKey: "a",
      sessionId: "s1",
      issueId: "issue-a",
      payload: { agentSession: { issue: { identifier: "ENG-1", title: "First" } } },
      receivedAt: 1_000,
      attempts: 2,
      nextAttemptAt: 90_000,
      lastError: "Linear GraphQL: RATELIMITED",
    });
    await inboxEvent(db, {
      dedupeKey: "b",
      sessionId: "s2",
      issueId: "issue-b",
      payload: { kind: "session" },
      receivedAt: 2_000,
    });
    await inboxEvent(db, {
      dedupeKey: "done",
      sessionId: "s1",
      payload: {},
      receivedAt: 500,
      handled: 1,
    });
    await inboxEvent(db, {
      dedupeKey: "stop",
      action: "prompted",
      sessionId: "s1",
      signal: "stop",
      payload: {},
      receivedAt: 600,
    });
    const usage = async () => ({
      budget: { requestsRemaining: 0, requestsLimit: 1500, requestsResetMs: 3_600_000 },
      holdUntilMs: 300_000,
    });
    const response = await handleStatusRequest(new Request("http://127.0.0.1/api/overview"), {
      store: db,
      env: {},
      linearUsage: usage,
    });
    const parsed = parseOverviewResponse(await response!.json());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.issues).toEqual([]);
    expect(parsed.response.intake).toEqual([
      {
        issue: "ENG-1",
        title: "First",
        receivedAt: new Date(1_000).toISOString(),
        attempts: 2,
        nextAttemptAt: new Date(90_000).toISOString(),
        lastError: "Linear GraphQL: RATELIMITED",
      },
      {
        issue: "issue-b",
        title: null,
        receivedAt: new Date(2_000).toISOString(),
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
      },
    ]);
    expect(parsed.response.linearBudget).toEqual({
      requestsRemaining: 0,
      requestsLimit: 1500,
      resetAt: new Date(3_600_000).toISOString(),
      holdUntil: new Date(300_000).toISOString(),
    });
    const scoped = await createLiveStatusProvider(db, { sessionIds: ["s2"] }).overview();
    expect(scoped.intake.map((entry) => entry.issue)).toEqual(["issue-b"]);
    expect(scoped.linearBudget).toBeNull();
  });

  test("the Intake section carries the warning when Linear may have disabled the webhook", async () => {
    const db = await database();
    const overview = async (atMs: number) =>
      await createLiveStatusProvider(db, { now: () => new Date(atMs) }).overview();
    expect((await overview(10_000)).linearWebhook).toBeNull();
    await seed(db, (q) =>
      q.orm.insert(q.t.syncCursor).values({ name: "linear:webhook", cursorMs: 1000 }),
    );
    expect((await overview(10_000)).linearWebhook).toBeNull();
    await seed(db, (q) =>
      q.orm.insert(q.t.syncCursor).values({ name: "linear:webhook-missed", cursorMs: 5000 }),
    );
    expect((await overview(10_000)).linearWebhook).toEqual({
      warning: "Linear session webhooks aren't arriving; Paws is polling every minute",
      fix: LINEAR_WEBHOOK_FIX,
      lastVerifiedAt: new Date(1000).toISOString(),
    });
  });
});
