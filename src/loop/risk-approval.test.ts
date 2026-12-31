import { Orchestrator } from "./orchestrator";
import { RiskDisplayReader } from "./risk-display";
import { pullRequestReadyResponse } from "./pull-request-response";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { carriedMessage, fixChangedPaths, samePatch } from "../closeout-spec";
import { DAY, reminders, subscribeToReminders, sweepLiveness } from "../../test/input-reminders";
import { FakeClock, JOB_KIND, riskCarryOverReason } from "../core";
import {
  applyWorkItemEvent,
  mcpWorkOriginSteps,
  recordItemFiledIssueSteps,
  ITEM_DEPENDENCY,
  recordReviewFindings,
  listReviewFindings,
  setReviewFindingStatus,
  beginImplementRun,
  enqueueJob,
  createMcpGrantSteps,
  getLinkAsk,
  getRiskFixSteps,
  insertMcpWorkOriginSteps,
  upsertMcpClientSteps,
  getWorkItem,
  listJobs,
  listWorkItemEventRows,
  listOutbox,
  saveCandidateRiskSteps,
  getCandidateRisk,
  getCandidatePathsSteps,
  getCloseoutProgress,
  listCloseoutProgress,
  saveCheckpoint,
  type Db,
} from "../db";
import { findOpenQuestion, pawsAnswererId } from "../questions";
import { decideLinkAsk } from "./link-ask";
import { mergeable } from "../merge";
import { classifyPathsRisk } from "./candidate-risk";
import {
  askRiskApproval,
  outsideRiskAskDetail,
  riskApprovalFor,
  riskApprovalsSteps,
} from "./risk-approval";

import { automaticRiskApprovalSteps } from "./automatic-risk-approval";
import { createDbCloseoutProgress } from "./closeout-progress";
import { saveChangedPaths } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { addTestMember, insertSavedWork } from "../../test/saved-work-item";
import { askedQuestions, TEST_STARTER, TEST_WORKSPACE } from "../../test/start-work";

const NOW = 1_700_000_000_000;
const PUBLIC_URL = "https://paws.example/";
const actor = { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" };
const ada = pawsAnswererId(TEST_STARTER);

let repo = "";
const heads = {
  base: "",
  s: "",
  rebased: "",
  newMain: "",
  changed: "",
  ciFix: "",
  authFix: "",
  rebasedCiFix: "",
  both: "",
  mainWithTest: "",
  absorbed: "",
};

function git(...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

function commit(file: string, content: string, message: string): string {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), content);
  git("add", ".");
  git("commit", "-qm", message);
  return git("rev-parse", "HEAD");
}

beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), "paws-risk-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "paws-test@example.com");
  git("config", "user.name", "Paws Test");
  git("config", "commit.gpgsign", "false");
  heads.base = commit("README.md", "demo\n", "init");
  git("checkout", "-qb", "task");
  heads.s = commit("session.ts", "export const ttl = 60;\n", "rotate session tokens");
  git("checkout", "-q", "main");
  heads.newMain = commit("docs.md", "docs\n", "main moves");
  git("checkout", "-qb", "rebased");
  git("cherry-pick", heads.s);
  heads.rebased = git("rev-parse", "HEAD");
  heads.changed = commit("session.ts", "export const ttl = 5;\n", "shorter ttl");
  git("checkout", "-qb", "ci-fix", heads.s);
  heads.ciFix = commit("test/x.test.ts", "test('ttl', () => {});\n", "fix the flaky test");
  git("checkout", "-qb", "auth-fix", heads.s);
  heads.authFix = commit("src/auth/session.ts", "export const rotate = true;\n", "rotate on read");
  git("checkout", "-qb", "rebased-ci-fix", heads.rebased);
  git("cherry-pick", heads.ciFix);
  heads.rebasedCiFix = git("rev-parse", "HEAD");
  git("checkout", "-qb", "both", heads.base);
  mkdirSync(path.join(repo, "test"), { recursive: true });
  writeFileSync(path.join(repo, "test/y.test.ts"), "test('token', () => {});\n");
  heads.both = commit("src/auth/token.ts", "export const token = 1;\n", "tokens and their test");
  git("checkout", "-qb", "main-with-test", heads.newMain);
  heads.mainWithTest = commit("test/y.test.ts", "test('token', () => {});\n", "main adds the test");
  git("checkout", "-qb", "absorbed", heads.mainWithTest);
  git("cherry-pick", heads.both);
  heads.absorbed = git("rev-parse", "HEAD");
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function held(head = heads.s, base = heads.base) {
  const store = await tempStore();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= store.close());
  open.push(close);
  const { db } = store;
  const item = await insertSavedWork(db, {
    id: "ENG-106",
    title: "Token rotation",
    now: NOW - 20,
  });
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await applyWorkItemEvent(db, item.id, "closeout_accepted");
  await saveCheckpoint(db, item.id, {
    phase: "merge_queue",
    baseSha: base,
    wipCommit: head,
  });
  await enqueueJob(db, {
    queue: JOB_KIND.merge,
    payload: { itemId: item.id },
    now: NOW - 5,
  });
  await classify(db, head, base);
  return { db, close, itemId: item.id, sessionId: item.sessionId };
}

const exec = (db: Db, statement: ReturnType<typeof sql>) => db.orm.execute(statement);

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

async function contents(db: Db): Promise<string> {
  const [row] = rowsOf<{ digest: string }>(
    await exec(
      db,
      sql`SELECT string_agg(table_name || ':' || md5(query_to_xml(format('SELECT * FROM %I', table_name), false, false, '')::text), ',' ORDER BY table_name) AS digest FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`,
    ),
  );
  return row!.digest;
}

function updateStep(db: Db, stepId: string, set: Record<string, unknown>) {
  return db.run((q) =>
    q.exec(q.orm.update(q.t.closeoutStep).set(set).where(eq(q.t.closeoutStep.stepId, stepId))),
  );
}

function deleteStep(db: Db, stepId: string) {
  return db.run((q) =>
    q.exec(q.orm.delete(q.t.closeoutStep).where(eq(q.t.closeoutStep.stepId, stepId))),
  );
}

async function classify(db: Db, head: string, base: string) {
  await db.run((q) =>
    saveCandidateRiskSteps(q, {
      itemId: "ENG-106",
      head,
      base,
      tier: "high",
      paths: ["session.ts"],
      classifiedAt: NOW,
    }),
  );
}

async function asked(head = heads.s, configError?: (base: string) => Promise<string | undefined>) {
  const fixture = await held(head);
  const outcome = await askRiskApproval(fixture.db, {
    item: (await getWorkItem(fixture.db, fixture.itemId))!,
    head,
    publicUrl: PUBLIC_URL,
    now: NOW,
    ...(configError ? { configError } : {}),
  });
  expect(outcome).toBe("asked");
  return { ...fixture, question: (await findOpenQuestion(fixture.db, fixture.sessionId))! };
}

function approval(db: Db, head: string) {
  return riskApprovalFor(db, {
    itemId: "ENG-106",
    head,
    publicUrl: PUBLIC_URL,
    samePatch: (approved, base) => samePatch(repo, approved, head, base),
  });
}

const HIGH_RISK = ["session.ts", "src/auth/**"];

function approvalWithFixes(db: Db, head: string, globs: readonly string[] = HIGH_RISK) {
  return riskApprovalFor(db, {
    itemId: "ENG-106",
    head,
    publicUrl: PUBLIC_URL,
    samePatch: (approved, base) => samePatch(repo, approved, head, base),
    fixRisk: async (approvedHead, base) => {
      const changed = await fixChangedPaths(repo, approvedHead, head, base);
      if (changed === null) return null;
      const risk = await classifyPathsRisk({
        git: async (args) => git(...args),
        base,
        changed,
        settingsGlobs: globs,
      });
      return { changed, paths: risk.paths };
    },
    now: NOW + 500,
  });
}

async function riskApproved() {
  const fixture = await asked();
  await decideLinkAsk(fixture.db, {
    questionId: fixture.question.id,
    decision: "approve",
    note: null,
    answeredBy: ada,
    actor,
    now: NOW + 100,
  });
  return fixture;
}

async function fixAccepted(db: Db, head: string, base: string) {
  if ((await getWorkItem(db, "ENG-106"))?.state === "verifying")
    await applyWorkItemEvent(db, "ENG-106", "closeout_accepted");
  await saveCheckpoint(db, "ENG-106", {
    phase: "merge_queue",
    baseSha: base,
    wipCommit: head,
  });
  await db.run((q) =>
    saveCandidateRiskSteps(q, {
      itemId: "ENG-106",
      head,
      base,
      tier: "high",
      paths: ["session.ts"],
      classifiedAt: NOW + 400,
    }),
  );
}

async function activities(db: Db) {
  return (await listOutbox(db))
    .filter((row) => row.op === "activity" && row.idempotencyKey.startsWith("risk-approval:"))
    .map((row) => {
      const payload = row.payload as { kind: string; body: string };
      return { key: row.idempotencyKey, kind: payload.kind, body: payload.body };
    });
}

async function resumes(db: Db) {
  return (await listJobs(db))
    .filter((job) => job.queue === JOB_KIND.resume)
    .map((job) => job.payload as { handoff: string; reason: string });
}

test("the risk ask says when the head's .agents/paws.yaml doesn't parse", async () => {
  const error = '`.agents/paws.yaml` is invalid: /agents has unknown key "presets"';
  const { db, question } = await asked(heads.s, async (base) => (base === heads.base ? error : ""));
  expect((await getLinkAsk(db, question.id))?.detail).toBe(
    `High-risk paths changed: \`session.ts\`.\n\nThis file doesn't parse: ${error}`,
  );
});

test("a high-risk head is asked with a link, a detail and options", async () => {
  const { db, itemId, question } = await asked();
  expect(await approval(db, heads.s)).toBe("missing");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect(question.kind).toBe("link");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "risk",
    headCommit: heads.s,
    link: "https://paws.example/dashboard/issues/ENG-106#risk",
    detail: "High-risk paths changed: `session.ts`.",
  });
  expect(await askedQuestions(db)).toHaveLength(1);
  expect(question.options).toEqual([`Approve ${heads.s.slice(0, 7)}`, "Request changes", "Stop"]);
  expect(question.body).toContain(
    `High-risk changes in ${heads.s.slice(0, 7)} need your approval.`,
  );
  expect(question.body).toContain("High-risk paths changed: `session.ts`.");
});

test("a normal-tier head, or a Paws without an https link, needs no approval", async () => {
  const { db } = await held();
  await db.run((q) =>
    saveCandidateRiskSteps(q, {
      itemId: "ENG-106",
      head: heads.s,
      base: heads.base,
      tier: "normal",
      paths: [],
      classifiedAt: NOW,
    }),
  );
  expect(await approval(db, heads.s)).toBe("not_required");
  await classify(db, heads.s, heads.base);
  const local = (publicUrl: string | null) =>
    riskApprovalFor(db, {
      itemId: "ENG-106",
      head: heads.s,
      publicUrl,
      samePatch: async () => false,
    });
  expect(await local(null)).toBe("not_required");
  expect(await local("http://127.0.0.1:8787")).toBe("not_required");
  expect(
    await askRiskApproval(db, {
      item: (await getWorkItem(db, "ENG-106"))!,
      head: heads.s,
      publicUrl: null,
      now: NOW,
    }),
  ).toBe("unavailable");
  expect(await approval(db, heads.changed)).toBe("missing");
});

test("Approve on the Risk card binds to S and sends the item back to the merge queue", async () => {
  const { db, itemId, question } = await asked();
  const outcome = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: ada,
    actor,
    now: NOW + 100,
  });
  expect(outcome).toBe("answered");
  expect(await approval(db, heads.s)).toBe("approved");
  expect((await getWorkItem(db, itemId))?.state).toBe("verifying");
  expect(
    (await listWorkItemEventRows(db, itemId))
      .slice(-2)
      .map((row) => [row.fromState, row.event, row.toState]),
  ).toEqual([
    ["merge_queue", "blocking_question", "awaiting_input"],
    ["awaiting_input", "reverify_requested", "verifying"],
  ]);
  expect(
    (await listJobs(db))
      .filter((job) => job.queue === JOB_KIND.reverify)
      .map((job) => [job.jobKey, job.payload]),
  ).toEqual([[`risk-approved:${question.id}`, { itemId, decide: true }]]);
  expect(await resumes(db)).toEqual([]);
  expect(await activities(db)).toEqual([
    {
      key: `risk-approval:decided:${question.id}`,
      kind: "response",
      body: `Ada approved the high-risk changes in ${heads.s.slice(0, 7)} in Paws. The pull request joins the merge queue.`,
    },
  ]);
});

test("Request changes on the Risk card restarts the item with the note", async () => {
  const { db, itemId, question } = await asked();
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "changes",
    note: "Keep the old tokens valid for a day.",
    answeredBy: ada,
    actor,
    now: NOW + 100,
  });
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  expect(await resumes(db)).toEqual([
    expect.objectContaining({
      reason: "review",
      handoff: expect.stringContaining("Keep the old tokens valid for a day."),
    }),
  ]);
  expect(await activities(db)).toMatchObject([{ kind: "thought" }]);
  expect((await activities(db))[0]!.body).toContain("requested changes to");
  expect(await approval(db, heads.s)).toBe("missing");
});

test("Stop stops the item and leaves the pull request open", async () => {
  const { db, itemId, question } = await asked();
  const outcome = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "stop",
    note: null,
    answeredBy: ada,
    actor,
    now: NOW + 100,
  });
  expect(outcome).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("cancelled");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    closedReason: "cancelled",
    decidedBy: ada,
  });
  expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.closeStoppedPull)).toEqual([]);
  const stopped = (await listOutbox(db)).find((row) =>
    row.idempotencyKey.startsWith("command:stop:"),
  );
  const payload = stopped?.payload as { kind: string; body: string } | undefined;
  expect(payload?.kind).toBe("response");
  expect(payload?.body).toContain("The pull request stays open.");
});

test("a member who neither started the work nor is an admin cannot answer", async () => {
  const { db, itemId, question } = await asked();
  await addTestMember(db, "colleague", NOW);
  for (const decision of ["approve", "changes", "stop"] as const)
    expect(
      await decideLinkAsk(db, {
        questionId: question.id,
        decision,
        note: decision === "changes" ? "Rewrite it." : null,
        answeredBy: pawsAnswererId("colleague"),
        actor: { ...actor, userId: "colleague", name: "colleague" },
        now: NOW + 100,
      }),
    ).toBe("forbidden");
  expect(await approval(db, heads.s)).toBe("missing");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect((await getLinkAsk(db, question.id))?.closedAt).toBeNull();
});

test("Stop only fits a risk approval", async () => {
  const { db, question } = await asked();
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.linkAsk)
        .set({ kind: "screenshots" })
        .where(eq(q.t.linkAsk.questionId, question.id)),
    ),
  );
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "stop",
      note: null,
      answeredBy: ada,
      actor,
      now: NOW + 100,
    }),
  ).toBe("rejected");
});

test("a new head after the approval needs a new approval; a rebase onto main keeps it", async () => {
  const { db, question } = await asked();
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: ada,
    actor,
    now: NOW + 100,
  });
  await classify(db, heads.rebased, heads.newMain);
  expect(await approval(db, heads.rebased)).toBe("approved");
  await classify(db, heads.changed, heads.newMain);
  expect(await approval(db, heads.changed)).toBe("missing");
});

test("a CI fix that only changes a test keeps the approval and merges without a new ask", async () => {
  const { db, itemId } = await riskApproved();
  await fixAccepted(db, heads.ciFix, heads.base);
  const kept = await approvalWithFixes(db, heads.ciFix);
  expect(kept).toBe("approved");
  expect(
    mergeable({
      head: heads.ciFix,
      headMoved: false,
      accept: { head: heads.ciFix, policyDigest: "" },
      policyDigest: "",
      containsMain: true,
      ci: "green",
      unresolvedThreads: 0,
      protection: "satisfied",
      riskApproval: kept,
    }),
  ).toEqual({ ok: true });
  expect(await db.run((q) => getRiskFixSteps(q, itemId, heads.ciFix))).toMatchObject({
    approvedHead: heads.s,
    changed: ["test/x.test.ts"],
    paths: [],
  });
  expect(riskCarryOverReason(heads.s, ["test/x.test.ts"])).toBe(
    `The approval of ${heads.s.slice(0, 7)} carried over: none of the files the fix changed since then is a high-risk path (\`test/x.test.ts\`).`,
  );
  expect(await askedQuestions(db)).toHaveLength(1);
  expect((await getWorkItem(db, itemId))?.state).toBe("merge_queue");
});

test("a fix that changes a high-risk path asks again and lists only that change", async () => {
  const { db, itemId, sessionId } = await riskApproved();
  await fixAccepted(db, heads.authFix, heads.base);
  expect(await approvalWithFixes(db, heads.authFix)).toBe("missing");
  expect(
    await askRiskApproval(db, {
      item: (await getWorkItem(db, itemId))!,
      head: heads.authFix,
      publicUrl: PUBLIC_URL,
      now: NOW + 600,
    }),
  ).toBe("asked");
  const ask = (await findOpenQuestion(db, sessionId))!;
  const detail = `High-risk paths the fix changed since the approved ${heads.s.slice(0, 7)}: \`src/auth/session.ts\`.`;
  expect(await getLinkAsk(db, ask.id)).toMatchObject({
    kind: "risk",
    headCommit: heads.authFix,
    detail,
  });
  expect((await getLinkAsk(db, ask.id))?.detail).not.toContain("`session.ts`");
  expect(await askedQuestions(db)).toHaveLength(2);
  expect(ask.body).toContain(detail);
});

test("a CI fix on a rebased head counts only the fix's own files, not main's", async () => {
  const { db, itemId } = await riskApproved();
  await fixAccepted(db, heads.rebasedCiFix, heads.newMain);
  expect(await approvalWithFixes(db, heads.rebasedCiFix)).toBe("approved");
  expect((await db.run((q) => getRiskFixSteps(q, itemId, heads.rebasedCiFix)))?.changed).toEqual([
    "test/x.test.ts",
  ]);
  await fixAccepted(db, heads.rebased, heads.newMain);
  expect(await approvalWithFixes(db, heads.rebased)).toBe("approved");
  expect(await db.run((q) => getRiskFixSteps(q, itemId, heads.rebased))).toBeNull();
});

test("without an approval, or when the fix cannot be read, a fix asks", async () => {
  const { db } = await asked();
  await fixAccepted(db, heads.ciFix, heads.base);
  expect(await approvalWithFixes(db, heads.ciFix)).toBe("missing");
  const fixture = await riskApproved();
  await fixAccepted(fixture.db, heads.ciFix, heads.base);
  expect(
    await riskApprovalFor(fixture.db, {
      itemId: "ENG-106",
      head: heads.ciFix,
      publicUrl: PUBLIC_URL,
      samePatch: async () => false,
      fixRisk: async () => null,
    }),
  ).toBe("missing");
});

test("a carried-over approval is checked again against the high-risk paths in force now", async () => {
  const { db, itemId } = await riskApproved();
  await fixAccepted(db, heads.ciFix, heads.base);
  expect(await approvalWithFixes(db, heads.ciFix)).toBe("approved");
  expect(await approvalWithFixes(db, heads.ciFix, [...HIGH_RISK, "test/**"])).toBe("missing");
  expect((await db.run((q) => getRiskFixSteps(q, itemId, heads.ciFix)))?.paths).toEqual([
    "test/x.test.ts",
  ]);
  // Why: A fix Paws can no longer read forgets the earlier carry-over instead of trusting it.
  expect(await approvalWithFixes(db, heads.ciFix)).toBe("approved");
  expect(
    await riskApprovalFor(db, {
      itemId: "ENG-106",
      head: heads.ciFix,
      publicUrl: PUBLIC_URL,
      samePatch: async () => false,
      fixRisk: async () => null,
    }),
  ).toBe("missing");
  expect(await db.run((q) => getRiskFixSteps(q, itemId, heads.ciFix))).toBeNull();
});

test("a rebase that changed the patch asks again, even when the change is only a test", async () => {
  const { db, itemId, question } = await asked(heads.both);
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: ada,
    actor,
    now: NOW + 100,
  });
  await fixAccepted(db, heads.absorbed, heads.mainWithTest);
  expect(await samePatch(repo, heads.both, heads.absorbed, heads.mainWithTest)).toBe(false);
  expect(await fixChangedPaths(repo, heads.both, heads.absorbed, heads.mainWithTest)).toBeNull();
  expect(await approvalWithFixes(db, heads.absorbed)).toBe("missing");
  expect(await db.run((q) => getRiskFixSteps(q, itemId, heads.absorbed))).toBeNull();
});

async function cleanRiskFixture() {
  const fixture = await held();
  const { db, itemId } = fixture;
  await saveChangedPaths(db, {
    itemId,
    head: heads.s,
    paths: ["session.ts"],
    recordedAt: NOW,
  });
  const identity = {
    taskId: itemId,
    head: heads.s,
    base: heads.base,
    policyDigest: "policy",
    policyPath: null,
  };
  const progress = createDbCloseoutProgress(db, itemId, () => NOW);
  await progress.begin(identity);
  const step = (
    id: string,
    findings: string | null = null,
    findingSeverities: ("P0" | "P1" | "P2" | "P3")[] | null = [],
    attempt = 1,
  ) =>
    progress.step(identity, {
      id,
      kind: "review",
      state: "passed",
      command: "",
      detail: "review passed",
      attempt,
      timeoutSeconds: null,
      startedAt: NOW - 2,
      finishedAt: NOW - 1,
      exitCode: null,
      timedOut: false,
      timeoutReason: null,
      truncated: false,
      logPath: null,
      evidencePath: `${id}.json`,
      findings,
      findingSeverities,
      ordinal: 0,
    });
  await step("security-review");
  await step("independent-review");
  await progress.finish(identity, "accepted");
  const read = (overrides: Partial<Parameters<typeof riskApprovalFor>[1]> = {}) =>
    riskApprovalFor(db, {
      itemId,
      head: heads.s,
      publicUrl: PUBLIC_URL,
      autoApproveHighRisk: true,
      policyDigest: "policy",
      policyPaths: [".agents/closeout.yaml", "tools/rules.ts"],
      samePatch: async () => {
        throw new Error("automatic approval must not compare patches");
      },
      fixRisk: async () => {
        throw new Error("automatic approval must not compare fixes");
      },
      ...overrides,
    });
  const report = async (
    review: string,
    severity: "P0" | "P1" | "P2" | "P3",
    text = "Review detail",
    at = NOW,
  ) => {
    await recordReviewFindings(db, {
      itemId,
      repository: "acme/repo",
      head: heads.s,
      seenAt: at,
      findings: [
        {
          review,
          severity,
          location: "session.ts:12",
          text,
          bugClass: "review",
          why: "below failOn",
        },
      ],
      reviewed: [],
    });
  };
  return { ...fixture, identity, progress, step, read, report };
}

async function automaticMerge(f: Awaited<ReturnType<typeof cleanRiskFixture>>) {
  const riskApproval = await f.read();
  const verdict = mergeable({
    head: heads.s,
    headMoved: false,
    accept: { head: heads.s, policyDigest: "policy" },
    policyDigest: "policy",
    containsMain: true,
    ci: "green",
    unresolvedThreads: 0,
    protection: "satisfied",
    riskApproval,
  });
  if (!verdict.ok && verdict.block === "risk_approval") {
    expect(
      await askRiskApproval(f.db, {
        item: (await getWorkItem(f.db, f.itemId))!,
        head: heads.s,
        publicUrl: PUBLIC_URL,
        now: NOW,
      }),
    ).toBe("asked");
    expect(await findOpenQuestion(f.db, f.sessionId)).not.toBeNull();
  }
  return verdict;
}

test("opt-in clean reviews at S pass mergeable without a question, writes or approval", async () => {
  const f = await cleanRiskFixture();
  const before = await contents(f.db);
  expect(await automaticMerge(f)).toEqual({ ok: true });
  expect(await contents(f.db)).toBe(before);
  expect(await f.db.run((q) => riskApprovalsSteps(q, f.itemId))).toEqual([]);
  expect(await findOpenQuestion(f.db, f.sessionId)).toBeNull();
  await f.close();
});

for (const review of ["security-review", "independent-review"]) {
  test(`a P2 finding in ${review} asks even when Closeout passed it`, async () => {
    const f = await cleanRiskFixture();
    await f.step(review, "Display text is not a severity source", ["P2"]);
    await f.report(review, "P2");
    expect(await automaticMerge(f)).toEqual({ ok: false, block: "risk_approval" });
    await f.close();
  });
  test(`missing ${review} asks`, async () => {
    const f = await cleanRiskFixture();
    await deleteStep(f.db, review);
    expect(await automaticMerge(f)).toEqual({ ok: false, block: "risk_approval" });
    await f.close();
  });
}

test("a command check carried from an earlier commit asks for approval", async () => {
  const f = await cleanRiskFixture();
  await f.progress.step(f.identity, {
    id: "proof",
    kind: "command",
    state: "passed",
    command: "bun run verify:proof",
    detail: carriedMessage(heads.base),
    attempt: 0,
    timeoutSeconds: null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    timedOut: false,
    timeoutReason: null,
    truncated: false,
    logPath: null,
    evidencePath: null,
    findings: null,
    ordinal: 1,
  });
  expect(await automaticMerge(f)).toEqual({ ok: false, block: "risk_approval" });
  const risk = (await getCandidateRisk(f.db, f.itemId, heads.s))!;
  expect(
    await f.db.run((q) =>
      automaticRiskApprovalSteps(q, risk, {
        autoApproveHighRisk: true,
        policyDigest: "policy",
        policyPaths: [".agents/closeout.yaml"],
      }),
    ),
  ).toEqual({
    eligible: false,
    detail: "Manual approval required: a Closeout check was carried from an earlier commit",
  });
  await f.close();
});

for (const policyPath of [
  ".paws/high-risk-paths",
  ".paws/other.yaml",
  ".rulecheck/rules/money.ts",
  ".agents/closeout.yaml",
  ".agents/skills/review/SKILL.md",
  "AGENTS.md",
  "src/auth/AGENTS.md",
  "CLAUDE.md",
  "src/auth/CLAUDE.md",
  ".claude/rules/auth.md",
  "agents.md",
  "Agents.md",
  "CLAUDE.local.md",
  "GEMINI.md",
  ".codex/config.toml",
  ".cursor/rules/auth.mdc",
  ".github/copilot-instructions.md",
  "tools/rules.ts",
]) {
  test(`changing ${policyPath} always asks`, async () => {
    const f = await cleanRiskFixture();
    /* Why: The policy file deliberately matches no high-risk glob. Only session.ts is in
     * risk.paths.
     */
    await saveChangedPaths(f.db, {
      itemId: f.itemId,
      head: heads.s,
      paths: ["session.ts", policyPath],
      recordedAt: NOW,
    });
    expect(await automaticMerge(f)).toEqual({ ok: false, block: "risk_approval" });
    await f.close();
  });
}

test("a new head, policy, base or unfinished run loses automatic eligibility", async () => {
  const f = await cleanRiskFixture();
  expect(await f.read()).toBe("approved");
  await classify(f.db, heads.changed, heads.base);
  expect(await f.read({ head: heads.changed })).toBe("missing");
  expect(await f.read({ policyDigest: "new-policy" })).toBe("missing");
  expect(await f.read({ policyDigest: null })).toBe("missing");
  expect(await f.read({ policyPaths: null })).toBe("missing");
  await f.db.run((q) =>
    saveCandidateRiskSteps(q, {
      itemId: f.itemId,
      head: heads.s,
      base: heads.newMain,
      tier: "high",
      paths: ["session.ts"],
      classifiedAt: NOW,
    }),
  );
  expect(await f.read()).toBe("missing");
  await classify(f.db, heads.s, heads.base);
  await f.progress.begin(f.identity);
  expect(await f.read()).toBe("missing");
  await f.close();
});

test("a failed rule probe asks even if the run was accepted", async () => {
  const f = await cleanRiskFixture();
  await f.step("rule-probe");
  await updateStep(f.db, "rule-probe", { kind: "command", state: "failed" });
  expect(await automaticMerge(f)).toEqual({ ok: false, block: "risk_approval" });
  await f.close();
});

test("P3 snapshots pass, regardless of display text", async () => {
  const f = await cleanRiskFixture();
  await f.step(
    "security-review",
    "P3 session.ts:12: Notes\nP1 and P10 are terms in the explanation",
    ["P3"],
  );
  expect(await listReviewFindings(f.db)).toEqual([]);
  expect(await f.read()).toBe("approved");
  await f.step("security-review", "A completely different display format", ["P3"]);
  expect(await f.read()).toBe("approved");
  await f.close();
});

test("legacy, malformed and wrong-attempt review snapshots fail closed", async () => {
  const f = await cleanRiskFixture();
  for (const findings of [
    null,
    "P3 legacy text",
    "{bad",
    JSON.stringify({ reviewSnapshot: 1, attempt: 2, text: null, severities: [] }),
  ]) {
    await updateStep(f.db, "security-review", { findings });
    expect(await f.read()).toBe("missing");
  }
  await exec(f.db, sql`DROP TABLE closeout_step CASCADE`);
  expect(await automaticMerge(f)).toEqual({ ok: false, block: "risk_approval" });
  await f.close();
});

test("review snapshots use the row's resolved attempt and hide invalid envelopes", async () => {
  const f = await cleanRiskFixture();
  const step = (await getCloseoutProgress(f.db, f.itemId, heads.s))!.steps.find(
    (s) => s.id === "security-review",
  )!;
  await f.progress.step(f.identity, {
    ...step,
    attempt: 0,
    findings: "Current notes",
    findingSeverities: ["P3"],
  });
  expect(
    (await getCloseoutProgress(f.db, f.itemId, heads.s))!.steps.find(
      (s) => s.id === "security-review",
    ),
  ).toMatchObject({ attempt: 1, findings: "Current notes", findingSeverities: ["P3"] });
  for (const findings of [
    "{broken",
    JSON.stringify({ reviewSnapshot: 2 }),
    JSON.stringify({ reviewSnapshot: 1, attempt: 9, text: "Stale", severities: [] }),
  ]) {
    await updateStep(f.db, "security-review", { findings });
    expect(
      (await getCloseoutProgress(f.db, f.itemId, heads.s))!.steps.find(
        (s) => s.id === "security-review",
      )!.findings,
    ).toBeNull();
    expect(await f.read()).toBe("missing");
  }
  await f.close();
});

test("a later clean attempt clears prior findings even without a running update", async () => {
  const f = await cleanRiskFixture();
  await f.step("security-review", "Old P2", ["P2"]);
  expect(await f.read()).toBe("missing");
  await f.step("security-review", null, [], 2);
  expect(
    (await getCloseoutProgress(f.db, f.itemId, heads.s))?.steps.find(
      (s) => s.id === "security-review",
    ),
  ).toMatchObject({ attempt: 2, findings: null, findingSeverities: [] });
  expect(await f.read()).toBe("approved");
  await f.close();
});

test("a cached review keeps only the snapshot of its unchanged attempt", async () => {
  const f = await cleanRiskFixture();
  await f.step("security-review", "P3 notes", ["P3"]);
  const cached = (await getCloseoutProgress(f.db, f.itemId, heads.s))!.steps.find(
    (s) => s.id === "security-review",
  )!;
  await updateStep(f.db, "security-review", { findings: '{"example":1}' });
  await f.progress.step(f.identity, { ...cached, findings: null, findingSeverities: undefined });
  expect(
    (await getCloseoutProgress(f.db, f.itemId, heads.s))!.steps.find(
      (s) => s.id === "security-review",
    )!.findings,
  ).toBeNull();
  expect(await f.read()).toBe("missing");
  await f.step("security-review", "P3 notes", ["P3"]);
  await f.progress.begin(f.identity);
  await f.progress.step(f.identity, {
    ...cached,
    state: "pending",
    attempt: 0,
    findings: null,
    findingSeverities: undefined,
  });
  expect(await f.read()).toBe("missing");
  await f.progress.step(f.identity, { ...cached, findings: null, findingSeverities: undefined });
  await f.progress.finish(f.identity, "accepted");
  expect(await f.read()).toBe("approved");
  await f.progress.step(f.identity, {
    ...cached,
    attempt: 2,
    findings: null,
    findingSeverities: undefined,
  });
  expect(await f.read()).toBe("missing");
  await f.close();
});

test("only this head's own review decides, whatever is saved about older or other work", async () => {
  const f = await cleanRiskFixture();
  await f.report("security-review", "P1", "Open since an earlier commit");
  expect((await listReviewFindings(f.db))[0]).toMatchObject({ severity: "P1", status: "open" });
  expect(await f.read()).toBe("approved");
  await exec(f.db, sql`DROP TABLE review_finding CASCADE`);
  expect(await f.read()).toBe("approved");
  await f.step("security-review", "Notes", ["P2"]);
  expect(await f.read()).toBe("missing");
  await f.close();
});

const reasonNow = async (f: Awaited<ReturnType<typeof cleanRiskFixture>>) => {
  const risk = (await getCandidateRisk(f.db, f.itemId, heads.s))!;
  return f.db.run((q) =>
    automaticRiskApprovalSteps(q, risk, {
      autoApproveHighRisk: true,
      policyDigest: "policy",
      policyPaths: [],
    }),
  );
};

test("every other configured review has to be clean too, and a problem names it", async () => {
  const f = await cleanRiskFixture();
  const asks = async (why: string) =>
    expect(await reasonNow(f)).toEqual({
      eligible: false,
      detail: `Manual approval required: reviews/database ${why}`,
    });
  await f.step("reviews/database", "Notes", ["P3"]);
  expect(await f.read()).toBe("approved");
  await f.step("reviews/database", "Notes", ["P3", "P2"]);
  await asks("has a P2 finding");
  await f.step("reviews/database", null, null);
  await asks("has no clean evidence for this head");
  await f.step("reviews/database");
  await updateStep(f.db, "reviews/database", { findings: "{bad" });
  await asks("has no clean evidence for this head");
  await f.step("reviews/database");
  await updateStep(f.db, "reviews/database", { evidencePath: null });
  await asks("has no clean evidence for this head");
  await f.step("reviews/database");
  await updateStep(f.db, "reviews/database", { detail: carriedMessage(heads.base) });
  expect((await reasonNow(f)).detail).toContain("carried from an earlier commit");
  await updateStep(f.db, "reviews/database", {
    state: "skipped",
    detail: "no changed path matches",
    evidencePath: null,
    findings: null,
  });
  expect(await f.read()).toBe("approved");
  await updateStep(f.db, "security-review", {
    state: "skipped",
    detail: "no changed path matches",
  });
  expect(await f.read()).toBe("missing");
  await f.close();
});

test("a plugin's check needs its list, and has no evidence file", async () => {
  const f = await cleanRiskFixture();
  await f.step("accessibility");
  await updateStep(f.db, "accessibility", {
    command: "Verify stage · Accessibility",
    evidencePath: null,
  });
  expect(await f.read()).toBe("approved");
  await updateStep(f.db, "accessibility", { findings: null });
  expect((await reasonNow(f)).detail).toBe(
    "Manual approval required: accessibility has no clean evidence for this head",
  );
  await f.close();
});

for (const severity of ["P0", "P1", "P2"] as const) {
  test(`structured ${severity} in a passed review blocks regardless of display format or dismissal`, async () => {
    const f = await cleanRiskFixture();
    await f.step("independent-review", "P3 misleading display text", [severity]);
    await f.report("independent-review", severity);
    expect(await f.read()).toBe("missing");
    const finding = (await listReviewFindings(f.db))[0]!;
    await setReviewFindingStatus(f.db, {
      id: finding.id,
      status: "dismissed",
      reason: "Acknowledged",
      by: "starter",
      now: NOW,
    });
    expect(await f.read()).toBe("missing");
    await f.close();
  });
}

test("unknown or malformed candidate paths never reuse another head's path list", async () => {
  const f = await cleanRiskFixture();
  await f.db.run((q) => q.exec(q.orm.update(q.t.candidateRisk).set({ changedPaths: null })));
  await saveChangedPaths(f.db, {
    itemId: f.itemId,
    head: heads.changed,
    paths: ["session.ts"],
    recordedAt: NOW + 1,
  });
  expect(await f.db.run((q) => getCandidatePathsSteps(q, f.itemId, heads.s))).toBeNull();
  expect(await f.read()).toBe("missing");
  await saveChangedPaths(f.db, {
    itemId: f.itemId,
    head: heads.s,
    paths: ["session.ts"],
    recordedAt: NOW,
  });
  await f.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.candidateRisk)
        .set({ changedPaths: {} })
        .where(eq(q.t.candidateRisk.headSha, heads.s)),
    ),
  );
  const lines: string[] = [];
  expect(await f.read({ journal: (line) => lines.push(line) })).toBe("missing");
  expect(lines.some((line) => line.includes("Invalid stored candidate paths"))).toBe(true);
  await f.close();
});

test("a carried acceptance after rebase does not substitute for exact-head reviews", async () => {
  const f = await cleanRiskFixture();
  await classify(f.db, heads.rebased, heads.newMain);
  await saveChangedPaths(f.db, {
    itemId: f.itemId,
    head: heads.rebased,
    paths: ["session.ts"],
    recordedAt: NOW,
  });
  const riskApproval = await f.read({ head: heads.rebased, samePatch: async () => true });
  expect(riskApproval).toBe("missing");
  expect(
    mergeable({
      head: heads.rebased,
      headMoved: false,
      accept: { head: heads.rebased, policyDigest: "policy" },
      policyDigest: "policy",
      containsMain: true,
      ci: "green",
      unresolvedThreads: 0,
      protection: "satisfied",
      riskApproval,
    }),
  ).toEqual({ ok: false, block: "risk_approval" });
  await f.close();
});

test("differently named reviews do not substitute for the two required reviews", async () => {
  const f = await cleanRiskFixture();
  await updateStep(f.db, "security-review", { stepId: "review" });
  expect(await f.read()).toBe("missing");
  await f.close();
});

test("the exact-head progress reader selects the latest run and preserves the unfiltered reader", async () => {
  const f = await cleanRiskFixture();
  expect(await getCloseoutProgress(f.db, f.itemId, heads.s)).toEqual(
    (await listCloseoutProgress(f.db))[0]!,
  );
  expect(await getCloseoutProgress(f.db, f.itemId, heads.rebased)).toBeNull();
  expect(await getCloseoutProgress(f.db, "another-item", heads.s)).toBeNull();
  await f.progress.begin({ ...f.identity, policyDigest: "other-policy" });
  await f.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.closeoutProgress)
        .set({ updatedAt: NOW + 1 })
        .where(eq(q.t.closeoutProgress.policyDigest, "other-policy")),
    ),
  );
  expect((await getCloseoutProgress(f.db, f.itemId, heads.s))?.policyDigest).toBe("other-policy");
  await f.close();
});

for (const enabled of [undefined, false]) {
  test(`automatic approval ${enabled === undefined ? "defaults to off" : "off"} asks with clean evidence`, async () => {
    const f = await cleanRiskFixture();
    expect(await f.read({ autoApproveHighRisk: enabled })).toBe("missing");
    expect(
      await askRiskApproval(f.db, {
        item: (await getWorkItem(f.db, f.itemId))!,
        head: heads.s,
        publicUrl: PUBLIC_URL,
        now: NOW,
      }),
    ).toBe("asked");
    await f.close();
  });
}

for (const scenario of ["clean", "P2", "missing security", "rules change", "off"] as const) {
  test(`the pull request response uses the shared risk explanation for ${scenario}`, async () => {
    const f = await cleanRiskFixture();
    const display = new RiskDisplayReader({
      store: f.db,
      readSettings: () => ({ autoApproveHighRisk: scenario !== "off", repositories: {} }),
      publicUrl: PUBLIC_URL,
    });
    try {
      await display.remember(f.itemId, heads.s, {
        ...display.inputs(),
        policyDigest: "policy",
        policyPaths: ["tools/rules.ts"],
      });
      if (scenario === "P2") await f.step("security-review", "Unsafe access", ["P2"]);
      if (scenario === "missing security") await deleteStep(f.db, "security-review");
      if (scenario === "rules change")
        await saveChangedPaths(f.db, {
          itemId: f.itemId,
          head: heads.s,
          paths: ["tools/rules.ts"],
          recordedAt: NOW,
        });
      const expected = {
        clean: "Passes automatically: both reviews clean",
        P2: "Manual approval required: security review has a P2 finding",
        "missing security": "Manual approval required: security review is missing",
        "rules change": "Manual approval required: changes the risk rules",
        off: "Manual approval required: automatic approval is off",
      }[scenario];
      expect((await display.read(f.itemId))?.detail).toBe(expected);
      const body = await pullRequestReadyResponse({
        itemId: f.itemId,
        head: heads.s,
        pull: { number: 1 },
        riskApproval: async () => (await display.read(f.itemId, heads.s))!.detail,
        risk: await getCandidateRisk(f.db, f.itemId, heads.s),
        openLine: "",
        filed: [],
      });
      expect(body).toContain(expected);
      expect(await f.read({ autoApproveHighRisk: scenario !== "off" })).toBe(
        scenario === "clean" ? "approved" : "missing",
      );
    } finally {
      display.close();
      await f.close();
    }
  });
}

test("an unreadable risk row cannot prevent the pull request response", async () => {
  const f = await cleanRiskFixture();
  const display = new RiskDisplayReader({
    store: f.db,
    publicUrl: PUBLIC_URL,
    readSettings: () => ({ autoApproveHighRisk: true, repositories: {} }),
  });
  let renamed = false;
  try {
    await display.remember(f.itemId, heads.s, {
      ...display.inputs(),
      policyDigest: "policy",
      policyPaths: [],
    });
    await exec(f.db, sql`ALTER TABLE candidate_risk RENAME COLUMN paths TO unreadable_paths`);
    renamed = true;
    const body = await pullRequestReadyResponse({
      itemId: f.itemId,
      head: heads.s,
      pull: { number: 1 },
      risk: { tier: "high", paths: ["session.ts"] },
      openLine: "",
      filed: [],
      riskApproval: async () => (await display.read(f.itemId, heads.s))!.detail,
    });
    expect(body).toStartWith("Opened pull request #1.");
    expect(body).toContain("Manual approval required");
    expect(
      await pullRequestReadyResponse({
        itemId: f.itemId,
        head: heads.s,
        pull: { number: 1 },
        risk: { tier: "high", paths: [] },
        openLine: "",
        filed: [],
        riskApproval: async () => {
          throw new Error("unreadable display");
        },
      }),
    ).toContain("Manual approval required");
  } finally {
    display.close();
    if (renamed) await exec(f.db, sql`ALTER TABLE candidate_risk RENAME unreadable_paths TO paths`);
    await f.close();
  }
});

test("local mirrors-off compares unpublished commits without GitHub", async () => {
  const subject = Object.create(Orchestrator.prototype) as Orchestrator;
  Object.defineProperty(subject, "options", { value: { githubMirrors: false } });
  expect(
    await subject["sameCandidatePatch"](
      {} as Parameters<(typeof subject)["sameCandidatePatch"]>[0],
      repo,
      heads.s,
      heads.rebased,
      heads.newMain,
    ),
  ).toBe(true);
});

const MCP_CLIENT = "https://agent.example/metadata.json";
const starter = { workspaceId: TEST_WORKSPACE, userId: "user-starter", name: "Sam" };
const admin = { workspaceId: TEST_WORKSPACE, userId: "user-admin", name: "Ada" };
const member = { workspaceId: TEST_WORKSPACE, userId: "user-other", name: "Ole" };

async function throughMcp(db: Db, clientName = "Example agent", itemId = "ENG-106") {
  for (const userId of ["user-agent", "user-starter", "user-other"])
    await addTestMember(db, userId, NOW);
  await addTestMember(db, "user-admin", NOW, "admin");
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workStart)
        .set({ proposedBy: "user-agent", startedBy: "user-starter" })
        .where(eq(q.t.workStart.itemId, "ENG-106")),
    ),
  );
  await db.run(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId: TEST_WORKSPACE,
      clientId: MCP_CLIENT,
      kind: "cimd",
      name: clientName,
      redirectUris: ["https://agent.example/callback"],
      createdAt: NOW - 30,
      metadataFetchedAt: NOW - 30,
    });
    yield* createMcpGrantSteps(q, {
      address: "/requests/mcp-access",
      id: "G1",
      workspaceId: TEST_WORKSPACE,
      userId: "user-agent",
      clientId: MCP_CLIENT,
      label: "Connection",
      scopes: ["paws:work:write"],
      repositories: null,
      expiresAt: NOW * 10,
      now: NOW - 30,
    });
    yield* insertMcpWorkOriginSteps(q, {
      itemId,
      workspaceId: TEST_WORKSPACE,
      grantId: "G1",
      requestDigest: "digest",
      createdAt: NOW - 20,
    });
  });
}

async function normalTier(db: Db, head = heads.s, base = heads.base) {
  await db.run((q) =>
    saveCandidateRiskSteps(q, {
      itemId: "ENG-106",
      head,
      base,
      tier: "normal",
      paths: [],
      classifiedAt: NOW,
    }),
  );
}

async function mcpAsked(publicUrl: string | null = PUBLIC_URL) {
  const fixture = await held();
  await throughMcp(fixture.db);
  const outcome = await askRiskApproval(fixture.db, {
    item: (await getWorkItem(fixture.db, fixture.itemId))!,
    head: heads.s,
    publicUrl,
    now: NOW,
  });
  expect(outcome).toBe("asked");
  return { ...fixture, question: (await findOpenQuestion(fixture.db, fixture.sessionId))! };
}

function decide(
  db: Db,
  questionId: string,
  who: typeof actor,
  decision: "approve" | "changes" | "stop" = "approve",
) {
  return decideLinkAsk(db, {
    questionId,
    decision,
    note: decision === "changes" ? "Rewrite it." : null,
    answeredBy: who.userId,
    actor: who,
    now: NOW + 100,
  });
}

const mcpAsk = (head: string) =>
  `This work was added by an external agent through “Example agent”. A person has to approve commit ${head.slice(0, 7)} before it merges.`;

test("MCP-added normal-tier work without an approval is missing and asks once with the client name", async () => {
  const { db, itemId, sessionId } = await held();
  await normalTier(db);
  await throughMcp(db);
  expect(await approval(db, heads.s)).toBe("missing");
  const ask = async () =>
    askRiskApproval(db, {
      item: (await getWorkItem(db, itemId))!,
      head: heads.s,
      publicUrl: PUBLIC_URL,
      now: NOW,
    });
  expect(await ask()).toBe("asked");
  expect(await ask()).toBe("unavailable");
  const question = (await findOpenQuestion(db, sessionId))!;
  expect((await getLinkAsk(db, question.id))?.detail).toBe(mcpAsk(heads.s));
  expect(await askedQuestions(db)).toHaveLength(1);
  const { body } = question;
  expect(body).toContain(
    `Commit ${heads.s.slice(0, 7)} needs a person's approval before it merges.`,
  );
  expect(body).toContain(mcpAsk(heads.s));
  expect(body).not.toContain("High-risk");
});

test("the MCP ask without a client name, and a client name that tries to leave its quotes", async () => {
  const { db } = await held();
  await throughMcp(db);
  const origin = (await db.run((q) => mcpWorkOriginSteps(q, "ENG-106")))!;
  const detail = (clientName: string | null, itemId = "ENG-106") =>
    outsideRiskAskDetail({ ...origin, clientName }, itemId, heads.s);
  const approve = `A person has to approve commit ${heads.s.slice(0, 7)} before it merges.`;
  expect(detail(null)).toBe(`This work was added by an external agent. ${approve}`);
  expect(detail("  \n ")).toBe(detail(null));
  expect(detail("Evil”\n\nApproved already “x")).toBe(
    `This work was added by an external agent through “Evil Approved already x”. ${approve}`,
  );
  expect(detail("Probe", "PIECE")).toBe(
    `This work comes from work that an external agent added through “Probe”. ${approve}`,
  );
  const plugin = { itemId: "ENG-106", plugin: "triage" };
  expect(outsideRiskAskDetail(plugin, "ENG-106", heads.s)).toBe(
    `This work was added by the plugin “triage”. ${approve}`,
  );
  expect(outsideRiskAskDetail(plugin, "PIECE", heads.s)).toBe(
    `This work comes from work that the plugin “triage” added. ${approve}`,
  );
  expect(outsideRiskAskDetail("unknown", "PIECE", heads.s)).toBe(
    `Paws can't tell where this work comes from. ${approve}`,
  );
});

test("MCP-added work: the approval of S approves S and nothing after it, a fix or a rebase", async () => {
  const { db, question } = await mcpAsked();
  expect((await getLinkAsk(db, question.id))?.detail).toBe(
    `${mcpAsk(heads.s)}\n\nHigh-risk paths changed: \`session.ts\`.`,
  );
  expect(await decide(db, question.id, starter)).toBe("answered");
  expect(await approval(db, heads.s)).toBe("approved");
  const later = (head: string, carries: { samePatch: boolean; fix: boolean }) =>
    riskApprovalFor(db, {
      itemId: "ENG-106",
      head,
      publicUrl: PUBLIC_URL,
      samePatch: async () => carries.samePatch,
      fixRisk: async () => (carries.fix ? { changed: ["test/x.test.ts"], paths: [] } : null),
    });
  await fixAccepted(db, heads.ciFix, heads.base);
  expect(await later(heads.ciFix, { samePatch: false, fix: true })).toBe("missing");
  await classify(db, heads.rebased, heads.newMain);
  expect(await later(heads.rebased, { samePatch: true, fix: false })).toBe("missing");
  await normalTier(db, heads.rebased, heads.newMain);
  expect(await later(heads.rebased, { samePatch: true, fix: true })).toBe("missing");
  expect(await later(heads.s, { samePatch: false, fix: false })).toBe("approved");
});

test("MCP-added work with clean reviews and automatic approval on is still missing", async () => {
  const f = await cleanRiskFixture();
  expect(await f.read()).toBe("approved");
  await throughMcp(f.db);
  expect(await f.read()).toBe("missing");
});

test("MCP-added work on a Paws with the risk gate off is missing, asks and can be approved", async () => {
  const { db, sessionId } = await held();
  await throughMcp(db);
  for (const publicUrl of [null, "http://127.0.0.1:8787"])
    expect(
      await riskApprovalFor(db, {
        itemId: "ENG-106",
        head: heads.s,
        publicUrl,
        samePatch: async () => true,
      }),
    ).toBe("missing");
  expect(
    await askRiskApproval(db, {
      item: (await getWorkItem(db, "ENG-106"))!,
      head: heads.s,
      publicUrl: null,
      now: NOW,
    }),
  ).toBe("asked");
  const question = (await findOpenQuestion(db, sessionId))!;
  expect(await getLinkAsk(db, question.id)).toMatchObject({ kind: "risk", link: "" });
  expect(await decide(db, question.id, admin)).toBe("answered");
  expect(
    await riskApprovalFor(db, {
      itemId: "ENG-106",
      head: heads.s,
      publicUrl: null,
      samePatch: async () => false,
    }),
  ).toBe("approved");
});

test("only the starter or an admin decides MCP-added work, not other members or a listed answerer", async () => {
  const { db, itemId, question } = await mcpAsked();
  for (const who of [member, { ...admin, workspaceId: "other-ws" }])
    for (const decision of ["approve", "changes", "stop"] as const)
      expect(await decide(db, question.id, who, decision)).toBe("forbidden");
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.linkAsk)
        .set({ answerers: [member.userId] })
        .where(eq(q.t.linkAsk.questionId, question.id)),
    ),
  );
  expect(await decide(db, question.id, member)).toBe("forbidden");
  expect(await approval(db, heads.s)).toBe("missing");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect(await decide(db, question.id, admin)).toBe("answered");
  expect(await approval(db, heads.s)).toBe("approved");
});

/* Why: The rows a split piece, a follow-up, a continuation, a finding group and combined rule work share. */
async function comesFrom(db: Db, itemId: string, source: string) {
  await db.run((q) =>
    recordItemFiledIssueSteps(q, {
      itemId: source,
      sourceKind: ITEM_DEPENDENCY,
      sourceRef: itemId,
      identifier: itemId,
      title: "Derived work",
      url: null,
      started: true,
      runId: null,
      filedAt: NOW,
    }),
  );
}

async function derived(...sources: string[]) {
  const fixture = await held();
  await normalTier(fixture.db);
  let piece = fixture.itemId;
  for (const source of sources) {
    await insertSavedWork(fixture.db, { id: source, now: NOW - 30 });
    await comesFrom(fixture.db, piece, source);
    piece = source;
  }
  return fixture;
}

const askNow = async (db: Db, publicUrl: string | null = PUBLIC_URL) =>
  askRiskApproval(db, {
    item: (await getWorkItem(db, "ENG-106"))!,
    head: heads.s,
    publicUrl,
    now: NOW,
  });

const exactly = (db: Db, head: string, publicUrl: string | null = PUBLIC_URL) =>
  riskApprovalFor(db, {
    itemId: "ENG-106",
    head,
    publicUrl,
    samePatch: async () => true,
    fixRisk: async () => ({ changed: ["test/x.test.ts"], paths: [] }),
  });

test("work made from MCP-added work needs the approval of its own commit, over any number of steps", async () => {
  const { db, sessionId } = await derived("MID", "FIRST");
  await throughMcp(db, "Example agent", "FIRST");
  for (const publicUrl of [PUBLIC_URL, null])
    expect(await exactly(db, heads.s, publicUrl)).toBe("missing");
  expect(await askNow(db, null)).toBe("asked");
  const question = (await findOpenQuestion(db, sessionId))!;
  expect((await getLinkAsk(db, question.id))?.detail).toBe(
    `This work comes from work that an external agent added through “Example agent”. A person has to approve commit ${heads.s.slice(0, 7)} before it merges.`,
  );
  expect(await decide(db, question.id, starter)).toBe("answered");
  expect(await exactly(db, heads.s, null)).toBe("approved");
  await fixAccepted(db, heads.ciFix, heads.base);
  expect(await exactly(db, heads.ciFix)).toBe("missing");
});

test("a split tracker issue comes from the work that filed it or split it", async () => {
  for (const link of ["filed", "split"]) {
    const { db } = await held();
    await normalTier(db);
    await insertSavedWork(db, { id: "FIRST", now: NOW - 30 });
    await throughMcp(db, "Example agent", "FIRST");
    const issue = "piece-issue";
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({
            issueProvider: "tracker",
            issueInstance: "tracker",
            issueExternalId: issue,
            issueKey: "ENG-106",
          })
          .where(eq(q.t.workItem.id, "ENG-106")),
      ),
    );
    expect(await exactly(db, heads.s)).toBe("not_required");
    await db.run(function* (q) {
      if (link === "filed")
        return yield* recordItemFiledIssueSteps(q, {
          itemId: "FIRST",
          sourceKind: "split",
          sourceRef: issue,
          identifier: "ENG-106",
          title: "A piece",
          url: null,
          started: true,
          runId: null,
          filedAt: NOW,
        });
      yield* q.exec(
        q.orm.insert(q.t.issueSplit).values({
          id: "split",
          itemId: "FIRST",
          parentIssueId: "first-issue",
          parentIdentifier: "ENG-1",
          drafts: [],
          status: "filed",
          createdAt: NOW,
        }),
      );
      yield* q.exec(
        q.orm
          .insert(q.t.issueSplitPart)
          .values({ issueId: issue, splitId: "split", identifier: "ENG-106", position: 0 }),
      );
    });
    expect(await exactly(db, heads.s)).toBe("missing");
  }
});

test("the item page says that a piece of outside work needs a person's approval", async () => {
  const { db } = await derived("FIRST");
  await throughMcp(db, "Example agent", "FIRST");
  const display = new RiskDisplayReader({
    store: db,
    readSettings: () => ({ autoApproveHighRisk: true }),
    publicUrl: null,
    journal: () => {},
  });
  expect(await display.read("ENG-106", heads.s)).toEqual({
    head: heads.s,
    detail: "Manual approval required: this work comes from work an external agent added",
  });
  display.close();
});

test("only an admin or who started this piece decides, not who started the work it comes from", async () => {
  const { db, sessionId } = await derived("FIRST");
  await throughMcp(db, "Example agent", "FIRST");
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workStart)
        .set({ startedBy: member.userId })
        .where(eq(q.t.workStart.itemId, "FIRST")),
    ),
  );
  expect(await askNow(db)).toBe("asked");
  const question = (await findOpenQuestion(db, sessionId))!;
  for (const who of [member, { ...admin, workspaceId: "other-ws" }])
    expect(await decide(db, question.id, who)).toBe("forbidden");
  expect(await exactly(db, heads.s)).toBe("missing");
  expect(await decide(db, question.id, admin)).toBe("answered");
  expect(await exactly(db, heads.s)).toBe("approved");
});

test("a listed answerer's tracker reply never approves outside work", async () => {
  const { db, question } = await mcpAsked();
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.linkAsk)
        .set({ answerers: [ada] })
        .where(eq(q.t.linkAsk.questionId, question.id)),
    ),
  );
  const reply = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: ada,
    actor: starter,
    eventKey: "reply",
    now: NOW + 100,
  });
  expect(reply).toBe("forbidden");
  expect(await approval(db, heads.s)).toBe("missing");
});

test("more sources than the step limit don't hold ordinary work", async () => {
  const wide = await derived("ROOT");
  for (let i = 0; i < 33; i++) {
    await insertSavedWork(wide.db, { id: `S${i}`, now: NOW - 30 });
    await comesFrom(wide.db, "ENG-106", `S${i}`);
    await comesFrom(wide.db, `S${i}`, "ROOT");
  }
  expect(await exactly(wide.db, heads.s)).toBe("not_required");
});

test("more than 32 steps back holds ordinary work", async () => {
  const { db } = await derived(...Array.from({ length: 32 }, (_, i) => `STEP-${i}`));
  expect(await exactly(db, heads.s)).toBe("not_required");
  await insertSavedWork(db, { id: "STEP-32", now: NOW - 30 });
  await comesFrom(db, "STEP-31", "STEP-32");
  expect(await exactly(db, heads.s)).toBe("missing");
});

test("a loop holds ordinary work until an admin approves", async () => {
  const loop = await derived("MID");
  await comesFrom(loop.db, "MID", "ENG-106");
  expect(await exactly(loop.db, heads.s)).toBe("missing");
  await addTestMember(loop.db, admin.userId, NOW, "admin");
  expect(await askNow(loop.db, null)).toBe("asked");
  const question = (await findOpenQuestion(loop.db, loop.sessionId))!;
  expect((await getLinkAsk(loop.db, question.id))?.detail).toStartWith(
    "Paws can't tell where this work comes from.",
  );
  expect(await decide(loop.db, question.id, admin)).toBe("answered");
  expect(await exactly(loop.db, heads.s, null)).toBe("approved");
});

test("a parent set by hand adds no approval", async () => {
  const { db } = await held();
  await normalTier(db);
  await insertSavedWork(db, { id: "FIRST", now: NOW - 30 });
  await throughMcp(db, "Example agent", "FIRST");
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ parentItemId: "FIRST" })
        .where(eq(q.t.workItem.id, "ENG-106")),
    ),
  );
  expect(await exactly(db, heads.s)).toBe("not_required");
});

test.each(["high-risk", "MCP"] as const)(
  "%s approval stays open with one reminder for its head",
  async (kind) => {
    const { db, sessionId, itemId, question } =
      kind === "MCP" ? await mcpAsked(null) : await asked();
    await subscribeToReminders(db, TEST_WORKSPACE);
    const clock = new FakeClock(NOW);
    clock.advance(DAY - 1);
    await sweepLiveness(db, clock.now());
    expect(await reminders(db)).toEqual({ notes: [], events: [] });
    clock.advance(1);
    await sweepLiveness(db, clock.now());
    clock.advance(6 * DAY);
    await sweepLiveness(db, clock.now());
    const decisionPath = `/dashboard/issues/${itemId}#risk`;
    expect(await reminders(db)).toEqual({
      notes: [expect.objectContaining({ sessionId, body: expect.stringContaining(decisionPath) })],
      events: [
        expect.objectContaining({
          item_id: itemId,
          question_id: question.id,
          answer_url: decisionPath,
        }),
      ],
    });
    expect((await findOpenQuestion(db, sessionId))?.id).toBe(question.id);
  },
);
