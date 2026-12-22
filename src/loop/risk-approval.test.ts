import { Orchestrator } from "./orchestrator";
import { RiskDisplayReader } from "./risk-display";
import { pullRequestReadyResponse } from "./pull-request-response";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { eq, like, sql } from "drizzle-orm";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { carriedMessage, fixChangedPaths, samePatch } from "../closeout-spec";
import { JOB_KIND, riskCarryOverReason } from "../core";
import {
  applyWorkItemEvent,
  recordReviewFindings,
  listReviewFindings,
  setReviewFindingStatus,
  beginImplementRun,
  enqueueJob,
  enqueueOutboxOnce,
  createMcpGrantSteps,
  getLinkAsk,
  getRiskFixSteps,
  insertMcpWorkOriginSteps,
  upsertMcpClientSteps,
  getWorkItem,
  insertQueuedItem,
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
import { findOpenQuestion, LINK_ASK_REMINDER_MS } from "../questions";
import { saveSchedulingContextSteps } from "../scheduler";
import { createFakeTracker } from "../linear";
import { deliverLinearOutbox } from "./dispatch";
import { decideLinkAsk, guideLinkAsk } from "./link-ask";
import { mergeable } from "../merge";
import { classifyPathsRisk } from "./candidate-risk";
import {
  askRiskApproval,
  mcpRiskAskDetail,
  riskApprovalFor,
  RISK_REPLY_NOTE,
  riskApprovalsSteps,
} from "./risk-approval";

import { automaticRiskApprovalSteps } from "./automatic-risk-approval";
import { createDbCloseoutProgress } from "./closeout-progress";
import { saveChangedPaths, seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
const PUBLIC_URL = "https://paws.example/";
const actor = { workspaceId: "ws", userId: "user-lead", name: "Lea" };

/** A repository with head S, the same patch rebased onto a newer main, and a changed patch. */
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
  // Fixes Paws made on S after the approval: one for CI that only changes a test, one that
  // changes auth code, and the CI fix again on the newer main.
  git("checkout", "-qb", "ci-fix", heads.s);
  heads.ciFix = commit("test/x.test.ts", "test('ttl', () => {});\n", "fix the flaky test");
  git("checkout", "-qb", "auth-fix", heads.s);
  heads.authFix = commit("src/auth/session.ts", "export const rotate = true;\n", "rotate on read");
  git("checkout", "-qb", "rebased-ci-fix", heads.rebased);
  git("cherry-pick", heads.ciFix);
  heads.rebasedCiFix = git("rev-parse", "HEAD");
  // A patch that changes auth code and a test, and main taking the same test on its own: the
  // rebase drops the test from the patch, which is a changed patch, not a fix.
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

/** Closeout accepted high-risk head S, its pull request is open, and the lane holds it. */
async function held(head = heads.s, base = heads.base) {
  const store = await tempStore();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= store.close());
  open.push(close);
  const { db } = store;
  const item = await insertQueuedItem(db, {
    id: "ENG-106",
    sessionKey: "ses_1",
    title: "Token rotation",
  });
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "turn_ended");
  await applyWorkItemEvent(db, item.id, "closeout_accepted");
  await saveCheckpoint(db, item.id, {
    phase: "merge_queue",
    baseSha: base,
    wipCommit: head,
  });
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ delegatedBy: "delegator" })
        .where(eq(q.t.workItem.id, item.id)),
    ),
  );
  await db.run((q) =>
    saveSchedulingContextSteps(q, { itemId: item.id, projectId: "project", projectLeadId: "lead" }),
  );
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-lead", linearUserId: "lead", name: "Lea", email: "lea@example.com" }),
  );
  // The merge job that published the pull request, and its response in Linear.
  await enqueueJob(db, {
    queue: JOB_KIND.merge,
    payload: { itemId: item.id },
    now: NOW - 5,
  });
  await enqueueOutboxOnce(db, {
    target: "linear",
    op: "activity",
    orderingKey: "ses_1",
    idempotencyKey: `pull-request-ready:${item.id}:0`,
    payload: { id: crypto.randomUUID(), sessionId: "ses_1", kind: "response", body: "Opened #1." },
    now: NOW - 4,
  });
  await classify(db, head, base);
  return { db, close, itemId: item.id };
}

const exec = (db: Db, statement: ReturnType<typeof sql>) => db.orm.execute(statement);

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

/** Every table's contents as one digest, to show a read wrote nothing. */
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
  return { ...fixture, question: (await findOpenQuestion(fixture.db, "ses_1"))! };
}

function approval(db: Db, head: string) {
  return riskApprovalFor(db, {
    itemId: "ENG-106",
    head,
    publicUrl: PUBLIC_URL,
    samePatch: (approved, base) => samePatch(repo, approved, head, base),
  });
}

/** The repository's high-risk globs in Workspace › Merging. */
const HIGH_RISK = ["session.ts", "src/auth/**"];

/** `riskApprovalFor` as the orchestrator wires it: the fix's own files, classified. */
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

/** A person approved S on the Risk card. */
async function riskApproved() {
  const fixture = await asked();
  await decideLinkAsk(fixture.db, {
    questionId: fixture.question.id,
    decision: "approve",
    note: null,
    answeredBy: "delegator",
    actor,
    now: NOW + 100,
  });
  return fixture;
}

/** The fix at `head` passed Closeout and the lane holds it again. */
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

test("a high-risk head is asked with a link: Markdown, options, the link on the session", async () => {
  const { db, itemId, question } = await asked();
  expect(await approval(db, heads.s)).toBe("missing");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect(question.kind).toBe("link");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    kind: "risk",
    headCommit: heads.s,
    link: "https://paws.example/dashboard/issues/ENG-106#risk",
    answerers: ["delegator", "lead"],
    detail: "High-risk paths changed: `session.ts`.",
  });
  const elicitations = (await listOutbox(db)).filter((row) => row.op === "elicitation");
  expect(elicitations).toHaveLength(1);
  const payload = elicitations[0]!.payload as { options: unknown[]; body: string };
  expect(payload.options).toEqual([`Approve ${heads.s.slice(0, 7)}`, "Request changes", "Stop"]);
  expect(payload.body).toContain(`High-risk changes in ${heads.s.slice(0, 7)} need your approval.`);
  expect(payload.body).toContain("High-risk paths changed: `session.ts`.");
  expect(payload.body).toContain(
    "Decide in Paws: https://paws.example/dashboard/issues/ENG-106#risk",
  );
  expect(payload.body).toContain("Choose an option above, or reply to send the agent guidance.");
  expect((await listJobs(db)).find((job) => job.queue === JOB_KIND.linkAskReminder)?.runAt).toBe(
    NOW + LINK_ASK_REMINDER_MS,
  );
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
  // A head Paws could not classify is not read as normal.
  expect(await approval(db, heads.changed)).toBe("missing");
});

test("Approve on the Risk card binds to S and sends the item back to the merge queue", async () => {
  const { db, itemId, question } = await asked();
  const outcome = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: "delegator",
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
      body: `Lea approved the high-risk changes in ${heads.s.slice(0, 7)} in Paws. The pull request joins the merge queue.`,
    },
  ]);
  // The link leaves the session once the approval is decided.
  expect(
    (await listOutbox(db)).some(
      (row) => row.idempotencyKey === `link-ask-url-removed:${question.id}`,
    ),
  ).toBe(true);
});

test("Request changes on the Risk card restarts the item with the note", async () => {
  const { db, itemId, question } = await asked();
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "changes",
    note: "Keep the old tokens valid for a day.",
    answeredBy: "lead",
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

test("a Linear reply requests changes and never approves, even when it says approve", async () => {
  const { db, itemId, question } = await asked();
  expect(
    await guideLinkAsk(db, {
      questionId: question.id,
      eventKey: "reply-1",
      body: "approve",
      answeredBy: "delegator",
      now: NOW + 100,
    }),
  ).toBe(true);
  expect(await approval(db, heads.s)).toBe("missing");
  expect(await db.run((q) => riskApprovalsSteps(q, itemId))).toEqual([]);
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    decision: null,
    closedReason: "guidance",
  });
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  expect(await resumes(db)).toEqual([
    expect.objectContaining({ reason: "review", handoff: expect.stringContaining("approve") }),
  ]);
  expect(await activities(db)).toEqual([
    { key: `risk-approval:reply:${question.id}`, kind: "thought", body: RISK_REPLY_NOTE },
  ]);
});

test("Stop stops the item and leaves the pull request open", async () => {
  const { db, itemId, question } = await asked();
  const outcome = await decideLinkAsk(db, {
    questionId: question.id,
    decision: "stop",
    note: null,
    answeredBy: "lead",
    actor,
    now: NOW + 100,
  });
  expect(outcome).toBe("answered");
  expect((await getWorkItem(db, itemId))?.state).toBe("cancelled");
  expect(await getLinkAsk(db, question.id)).toMatchObject({
    closedReason: "cancelled",
    decidedBy: "lead",
  });
  expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.closeStoppedPull)).toEqual([]);
  const stopped = (await listOutbox(db)).find((row) =>
    row.idempotencyKey.startsWith("command:stop:"),
  );
  const payload = stopped?.payload as { kind: string; body: string } | undefined;
  expect(payload?.kind).toBe("response");
  expect(payload?.body).toContain("The pull request stays open.");
});

test("someone who is neither the delegator nor the lead cannot answer", async () => {
  const { db, itemId, question } = await asked();
  for (const decision of ["approve", "changes", "stop"] as const)
    expect(
      await decideLinkAsk(db, {
        questionId: question.id,
        decision,
        note: decision === "changes" ? "Rewrite it." : null,
        answeredBy: "someone",
        actor,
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
      answeredBy: "lead",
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
    answeredBy: "delegator",
    actor,
    now: NOW + 100,
  });
  // The same patch on a newer main.
  await classify(db, heads.rebased, heads.newMain);
  expect(await approval(db, heads.rebased)).toBe("approved");
  // Any change to the patch asks again.
  await classify(db, heads.changed, heads.newMain);
  expect(await approval(db, heads.changed)).toBe("missing");
});

test("the ask, its link and the decision reach Linear after the pull request response", async () => {
  const { db, question } = await asked();
  const tracker = createFakeTracker();
  const delivered = new Set<number>();
  const deliver = async () => {
    for (const row of await listOutbox(db, "ses_1")) {
      if (delivered.has(row.id)) continue;
      delivered.add(row.id);
      await deliverLinearOutbox(row, tracker, async () => {}, undefined, db);
    }
  };
  await deliver();
  expect(tracker.questions).toHaveLength(1);
  expect(tracker.sessionUpdates).toContainEqual(
    expect.objectContaining({
      addedExternalUrls: [
        { label: "Review risk", url: "https://paws.example/dashboard/issues/ENG-106#risk" },
      ],
    }),
  );
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "changes",
    note: "Split it.",
    answeredBy: "lead",
    actor,
    now: NOW + 100,
  });
  // Ordinary progress stays quiet after the pull request response.
  await enqueueOutboxOnce(db, {
    target: "linear",
    op: "activity",
    orderingKey: "ses_1",
    idempotencyKey: "progress:1",
    payload: { id: crypto.randomUUID(), sessionId: "ses_1", kind: "thought", body: "Reading." },
    now: NOW + 200,
  });
  await deliver();
  const bodies = tracker.progress.map((update) => update.body);
  expect(bodies.some((body) => body?.includes("requested changes to"))).toBe(true);
  expect(bodies).not.toContain("Reading.");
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
  // The carry-over names the approved head and why.
  expect(await db.run((q) => getRiskFixSteps(q, itemId, heads.ciFix))).toMatchObject({
    approvedHead: heads.s,
    changed: ["test/x.test.ts"],
    paths: [],
  });
  expect(riskCarryOverReason(heads.s, ["test/x.test.ts"])).toBe(
    `The approval of ${heads.s.slice(0, 7)} carried over: none of the files the fix changed since then is a high-risk path (\`test/x.test.ts\`).`,
  );
  // Nobody is asked again.
  expect((await listOutbox(db)).filter((row) => row.op === "elicitation")).toHaveLength(1);
  expect((await getWorkItem(db, itemId))?.state).toBe("merge_queue");
});

test("a fix that changes a high-risk path asks again and lists only that change", async () => {
  const { db, itemId } = await riskApproved();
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
  const ask = (await findOpenQuestion(db, "ses_1"))!;
  const detail = `High-risk paths the fix changed since the approved ${heads.s.slice(0, 7)}: \`src/auth/session.ts\`.`;
  expect(await getLinkAsk(db, ask.id)).toMatchObject({
    kind: "risk",
    headCommit: heads.authFix,
    detail,
  });
  // The whole pull request also changes `session.ts`; the ask leaves it out.
  expect((await getLinkAsk(db, ask.id))?.detail).not.toContain("`session.ts`");
  const elicitations = (await listOutbox(db)).filter((row) => row.op === "elicitation");
  expect(elicitations).toHaveLength(2);
  expect((elicitations[1]!.payload as { body: string }).body).toContain(detail);
});

test("a CI fix on a rebased head counts only the fix's own files, not main's", async () => {
  const { db, itemId } = await riskApproved();
  await fixAccepted(db, heads.rebasedCiFix, heads.newMain);
  expect(await approvalWithFixes(db, heads.rebasedCiFix)).toBe("approved");
  expect((await db.run((q) => getRiskFixSteps(q, itemId, heads.rebasedCiFix)))?.changed).toEqual([
    "test/x.test.ts",
  ]);
  // A rebase alone still follows samePatch and records no fix.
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
  // Settings now lists the tests too: the same fix no longer keeps the approval.
  expect(await approvalWithFixes(db, heads.ciFix, [...HIGH_RISK, "test/**"])).toBe("missing");
  expect((await db.run((q) => getRiskFixSteps(q, itemId, heads.ciFix)))?.paths).toEqual([
    "test/x.test.ts",
  ]);
  // A fix Paws can no longer read forgets the earlier carry-over instead of trusting it.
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
  const { db, itemId } = await asked(heads.both);
  const question = (await findOpenQuestion(db, "ses_1"))!;
  await decideLinkAsk(db, {
    questionId: question.id,
    decision: "approve",
    note: null,
    answeredBy: "delegator",
    actor,
    now: NOW + 100,
  });
  await fixAccepted(db, heads.absorbed, heads.mainWithTest);
  // The rebased patch lost the test main already had: not samePatch, and no fix was made.
  expect(await samePatch(repo, heads.both, heads.absorbed, heads.mainWithTest)).toBe(false);
  expect(await fixChangedPaths(repo, heads.both, heads.absorbed, heads.mainWithTest)).toBeNull();
  expect(await approvalWithFixes(db, heads.absorbed)).toBe("missing");
  expect(await db.run((q) => getRiskFixSteps(q, itemId, heads.absorbed))).toBeNull();
});

/** Stored results, as reported through Closeout's real progress adapter. */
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
    expect(await findOpenQuestion(f.db, "ses_1")).not.toBeNull();
  }
  return verdict;
}

test("opt-in clean reviews at S pass mergeable without a question, writes or approval", async () => {
  const f = await cleanRiskFixture();
  const before = await contents(f.db);
  expect(await automaticMerge(f)).toEqual({ ok: true });
  expect(await contents(f.db)).toBe(before);
  expect(await f.db.run((q) => riskApprovalsSteps(q, f.itemId))).toEqual([]);
  expect(await findOpenQuestion(f.db, "ses_1")).toBeNull();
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
    // The policy file deliberately matches no high-risk glob. Only session.ts is in risk.paths.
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

test("P3 snapshots pass before the shared finding import, regardless of display text", async () => {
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

for (const severity of ["P2", "P3"] as const) {
  test(`shared reports can veto but cannot authorize this head's ${severity} review`, async () => {
    const f = await cleanRiskFixture();
    await f.step("security-review", "Original report", [severity]);
    await f.report("security-review", severity, "Same finding");
    await insertQueuedItem(f.db, { id: "other-item", sessionKey: "other-session", title: "Other" });
    await recordReviewFindings(f.db, {
      itemId: "other-item",
      repository: "acme/repo",
      head: heads.changed,
      seenAt: NOW + 1,
      findings: [
        {
          severity: severity === "P2" ? "P3" : "P2",
          review: "independent-review",
          location: "session.ts:12",
          text: "Same finding",
          bugClass: "review",
          why: "below failOn",
        },
      ],
      reviewed: [],
    });
    expect((await listReviewFindings(f.db))[0]?.severity).toBe(severity === "P2" ? "P3" : "P2");
    expect(await f.read()).toBe("missing");
    await f.close();
  });
}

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
      by: "user-lead",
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

test("a new or reopened finding at S revokes automatic eligibility", async () => {
  const f = await cleanRiskFixture();
  expect(await f.read()).toBe("approved");
  await f.report("security-review", "P2", "Unsafe reuse");
  expect(await f.read()).toBe("missing");
  const finding = (await listReviewFindings(f.db))[0]!;
  await setReviewFindingStatus(f.db, {
    id: finding.id,
    status: "dismissed",
    reason: "Reviewed",
    by: "user-lead",
    now: NOW,
  });
  expect(await f.read()).toBe("approved");
  await setReviewFindingStatus(f.db, {
    id: finding.id,
    status: "open",
    by: "user-lead",
    now: NOW + 1,
  });
  expect(await automaticMerge(f)).toEqual({ ok: false, block: "risk_approval" });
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
  test(`the sole PR response uses the shared risk explanation for ${scenario}`, async () => {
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
      // Deliver the production PR response through canReportProgress, then try a later thought.
      const payload = {
        id: crypto.randomUUID(),
        sessionId: "ses_1",
        itemId: f.itemId,
        kind: "response",
        body,
      };
      await f.db.run((q) =>
        q.exec(
          q.orm
            .update(q.t.outbox)
            .set({ payload })
            .where(like(q.t.outbox.idempotencyKey, "pull-request-ready:%")),
        ),
      );
      await enqueueOutboxOnce(f.db, {
        target: "linear",
        op: "activity",
        orderingKey: "ses_1",
        idempotencyKey: "late-risk-status",
        payload: {
          id: crypto.randomUUID(),
          sessionId: "ses_1",
          kind: "thought",
          body: "Later risk update",
        },
        now: NOW,
      });
      const tracker = createFakeTracker();
      for (const row of await listOutbox(f.db, "ses_1"))
        await deliverLinearOutbox(row, tracker, async () => {}, undefined, f.db);
      expect(tracker.progress).toHaveLength(1);
      expect(tracker.progress[0]?.body).toBe(body);
      expect(await f.read({ autoApproveHighRisk: scenario !== "off" })).toBe(
        scenario === "clean" ? "approved" : "missing",
      );
    } finally {
      display.close();
      await f.close();
    }
  });
}

test("an unreadable risk row cannot prevent the sole pull-request response", async () => {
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

// Work an external agent added through MCP: only a person's approval of the exact head counts.

const MCP_CLIENT = "https://agent.example/metadata.json";
const starter = { workspaceId: "ws", userId: "user-starter", name: "Sam" };
const admin = { workspaceId: "ws", userId: "user-admin", name: "Ada" };
const member = { workspaceId: "ws", userId: "user-other", name: "Ole" };

/** ENG-106 came in through a member's MCP connection, and the starter started it. */
async function throughMcp(db: Db, clientName = "Example agent") {
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "user-agent", linearUserId: "agent-owner", name: "Al", email: "al@example.com" },
        { id: "user-starter", linearUserId: "starter", name: "Sam", email: "sam@example.com" },
        { id: "user-admin", linearUserId: "admin", name: "Ada", email: "ada@example.com" },
        { id: "user-other", linearUserId: "other", name: "Ole", email: "ole@example.com" },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        (["user-agent", "user-starter", "user-admin", "user-other"] as const).map((userId) => ({
          workspaceId: "ws",
          userId,
          role: userId === "user-admin" ? "admin" : "member",
          source: "linear",
          active: 1,
          checkedAt: NOW,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workStart).values({
        itemId: "ENG-106",
        workspaceId: "ws",
        idempotencyKey: "mcp-key",
        mode: "code",
        proposedBy: "user-agent",
        proposedAt: NOW - 20,
        startedBy: "user-starter",
        startedAt: NOW - 15,
      }),
  );
  await db.run(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId: "ws",
      clientId: MCP_CLIENT,
      kind: "cimd",
      name: clientName,
      redirectUris: ["https://agent.example/callback"],
      createdAt: NOW - 30,
      metadataFetchedAt: NOW - 30,
    });
    yield* createMcpGrantSteps(q, {
      id: "G1",
      workspaceId: "ws",
      userId: "user-agent",
      clientId: MCP_CLIENT,
      label: "Connection",
      scopes: ["paws:work:write"],
      repositories: null,
      expiresAt: NOW * 10,
      now: NOW - 30,
    });
    yield* insertMcpWorkOriginSteps(q, {
      itemId: "ENG-106",
      workspaceId: "ws",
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
  return { ...fixture, question: (await findOpenQuestion(fixture.db, "ses_1"))! };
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
  const { db, itemId } = await held();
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
  // The item waits on the ask now; asking again opens nothing.
  expect(await ask()).toBe("unavailable");
  const question = (await findOpenQuestion(db, "ses_1"))!;
  expect((await getLinkAsk(db, question.id))?.detail).toBe(mcpAsk(heads.s));
  const elicitations = (await listOutbox(db)).filter((row) => row.op === "elicitation");
  expect(elicitations).toHaveLength(1);
  const body = (elicitations[0]!.payload as { body: string }).body;
  expect(body).toContain(
    `Commit ${heads.s.slice(0, 7)} needs a person's approval before it merges.`,
  );
  expect(body).toContain(mcpAsk(heads.s));
  expect(body).not.toContain("High-risk");
});

test("the MCP ask without a client name, and a client name that tries to leave its quotes", () => {
  expect(mcpRiskAskDetail(null, heads.s)).toBe(
    `This work was added by an external agent. A person has to approve commit ${heads.s.slice(0, 7)} before it merges.`,
  );
  expect(mcpRiskAskDetail("  \n ", heads.s)).toBe(mcpRiskAskDetail(null, heads.s));
  expect(mcpRiskAskDetail("Evil”\n\nApproved already “x", heads.s)).toBe(
    `This work was added by an external agent through “Evil Approved already x”. A person has to approve commit ${heads.s.slice(0, 7)} before it merges.`,
  );
});

test("MCP-added work: the approval of S approves S and nothing after it, a fix or a rebase", async () => {
  const { db, question } = await mcpAsked();
  // A high-risk head keeps its paths under the external-agent text.
  expect((await getLinkAsk(db, question.id))?.detail).toBe(
    `${mcpAsk(heads.s)}\n\nHigh-risk paths changed: \`session.ts\`.`,
  );
  expect(await decide(db, question.id, starter)).toBe("answered");
  expect(await approval(db, heads.s)).toBe("approved");
  // For other work a fix that changes no high-risk path, or the same patch after a rebase,
  // carries the approval of S over. Here neither does, whatever the comparison says.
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
  const { db } = await held();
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
  const question = (await findOpenQuestion(db, "ses_1"))!;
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

test("only the starter or an admin decides MCP-added work, not other members or the Linear answerers", async () => {
  const { db, itemId, question } = await mcpAsked();
  for (const who of [member, actor, { ...admin, workspaceId: "other-ws" }])
    for (const decision of ["approve", "changes", "stop"] as const)
      expect(await decide(db, question.id, who, decision)).toBe("forbidden");
  // The delegator and the project lead are the ask's Linear answerers; they approve nothing here.
  expect(
    await decideLinkAsk(db, {
      questionId: question.id,
      decision: "approve",
      note: null,
      answeredBy: "delegator",
      actor,
      now: NOW + 100,
    }),
  ).toBe("forbidden");
  expect(await approval(db, heads.s)).toBe("missing");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  expect(await decide(db, question.id, admin)).toBe("answered");
  expect(await approval(db, heads.s)).toBe("approved");
});
