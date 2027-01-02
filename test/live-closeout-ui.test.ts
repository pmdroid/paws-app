import { openStoreWithAgents } from "./agent-facts";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  accrueAwake,
  appendCloseoutOutput,
  applyWorkItemEvent,
  beginImplementRun,
  claimNextJob,
  enqueueJob,
  enqueueOutbox,
  enterMergeQueue,
  ensureCloseoutProgress,
  finishCloseoutProgress,
  getCloseoutProgress,
  recoverOnStartup,
  insertQueuedItem,
  markRun,
  saveCheckpoint,
  upsertCloseoutStep,
  type CloseoutProgressIdentity,
  type CloseoutStepWrite,
  type Db,
} from "../src/db";
import { eq } from "drizzle-orm";
import { seed } from "./pglite-fixtures";
import { copyMigratedPglite, tempStore } from "./pglite";
import { handleStatusRequest } from "../src/dashboard";
import { render, type RenderModel } from "../src/dashboard/src/client/render";
import { attemptsOf, checkKey } from "../src/dashboard/src/client/closeout";
import { openedView } from "../src/dashboard/test/fixtures";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import type {
  IssueDetailResponse,
  StatusCheck,
  StatusItem,
  StatusRun,
  StatusVerdict,
} from "../src/dashboard/src/contract";

type Status = {
  items: StatusItem[];
  runs: StatusRun[];
  details: Map<string, IssueDetailResponse>;
};

const open: (() => Promise<void>)[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

async function database(): Promise<Db> {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

async function persisted(dir: string): Promise<{ db: Db; close(): Promise<void> }> {
  const opened = await openStoreWithAgents({ url: null, pgliteDir: dir });
  return { db: opened.store, close: () => opened.close() };
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "paws-74-ui-"));
  dirs.push(dir);
  return dir;
}

function sha(char: string): string {
  return char.repeat(40);
}

function policy(char: string): string {
  return `sha256:${char.repeat(64)}`;
}

function identity(
  taskId: string,
  head: string,
  digest: string,
  base = sha("c"),
): CloseoutProgressIdentity {
  return {
    taskId,
    base,
    head,
    policyDigest: digest,
    policyPath: ".agents/closeout.yaml",
  };
}

function step(
  id: string,
  state: CloseoutStepWrite["state"],
  patch: Partial<CloseoutStepWrite> = {},
): CloseoutStepWrite {
  return {
    id,
    cause: state === "pending" ? "round" : state === "running" ? "progress" : "result",
    kind: "command",
    state,
    command: "bun test",
    detail: null,
    attempt: 1,
    timeoutSeconds: 30,
    startedAt: 1,
    finishedAt: state === "running" || state === "pending" ? null : 2,
    exitCode: state === "passed" ? 0 : null,
    timedOut: false,
    timeoutReason: null,
    truncated: false,
    logPath: null,
    evidencePath: null,
    findings: null,
    ordinal: 0,
    ...patch,
  };
}

function portable(
  kind: "logs" | "evidence",
  digest: string,
  head: string,
  checkId: string,
): string {
  const hex = digest.slice("sha256:".length);
  const ext = kind === "logs" ? "log" : "json";
  return `${kind}/${hex}/${head}/${checkId}/1.${ext}`;
}

async function seedVerifying(db: Db, id: string, head: string, now: number): Promise<void> {
  const started = await beginImplementRun(db, id, now, {
    phase: "verifying",
    baseSha: sha("c"),
    wipCommit: head,
  });
  await markRun(db, started.run.id, "ended", now);
  await applyWorkItemEvent(db, id, "turn_ended");
  await saveCheckpoint(db, id, {
    phase: "verifying",
    baseSha: sha("c"),
    wipCommit: head,
  });
}

async function acceptVerdict(
  db: Db,
  id: string,
  head: string,
  body: string,
  now: number,
): Promise<void> {
  await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: "session",
    idempotencyKey: `${id}:verdict:${head}:accepted`,
    payload: { sessionId: "session", kind: "response", body },
    now,
  });
}

async function snapshotOf(db: Db, now: number, env: NodeJS.ProcessEnv = {}): Promise<Status> {
  const provider = createLiveStatusProvider(db, { now: () => new Date(now), env });
  const list = await provider.issues();
  const withLogs = async (itemId: string, attempt: number, checks: readonly StatusCheck[]) => {
    const logged: StatusCheck[] = [];
    for (const check of checks)
      logged.push({
        ...check,
        ...(await provider.checkLog({ itemId, attempt, checkId: check.id })),
      });
    return logged;
  };
  const details = new Map<string, IssueDetailResponse>();
  for (const item of list.issues) {
    const detail = await provider.issue(item.id);
    if (detail === null) continue;
    const verdicts: StatusVerdict[] = [];
    for (const verdict of detail.verdicts) {
      const attempts = attemptsOf(verdict);
      const checks = await withLogs(verdict.itemId, attempts.at(-1)!.number, verdict.checks);
      const logged: NonNullable<StatusVerdict["attempts"]> = [];
      for (const attempt of verdict.attempts ?? [])
        logged.push({
          ...attempt,
          checks: await withLogs(verdict.itemId, attempt.number, attempt.checks),
        });
      verdicts.push({ ...verdict, checks, ...(verdict.attempts ? { attempts: logged } : {}) });
    }
    details.set(item.id, { ...detail, verdicts });
  }
  const all = [...details.values()];
  return {
    items: all.map((entry) => entry.issue),
    runs: all.flatMap((entry) => entry.runs),
    details,
  };
}

function verdictOf(snapshot: Status, id: string): StatusVerdict {
  const verdict = snapshot.details.get(id)?.verdicts.find((entry) => entry.itemId === id);
  if (verdict === undefined) throw new Error(`missing verdict ${id}`);
  return verdict;
}

function paint(snapshot: Status, id: string, checkId: string): string {
  const item = snapshot.items.find((entry) => entry.id === id);
  const runId =
    item?.runId && snapshot.runs.some((run) => run.id === item.runId)
      ? item.runId
      : snapshot.runs.find((run) => run.itemId === id)?.id;
  if (!runId) throw new Error(`missing run for ${id}`);
  const latest = attemptsOf(verdictOf(snapshot, id)).at(-1)?.number ?? 1;
  const model: RenderModel = {
    route: { view: "issues", id },
    phase: "ready",
    issue: snapshot.details.get(id) ?? null,
    error: null,
    engineUrl: "http://127.0.0.1:8787",
    closeout: openedView({ [checkKey(id, latest, checkId)]: true }),
  };
  return render(model).content;
}

describe("live closeout ui", () => {
  test("reopening a crashed review stops the interrupted step and shows the retry", async () => {
    const file = join(tempDir(), "pglite");
    await copyMigratedPglite(file);
    const { db: first, close } = await persisted(file);
    const now = 1_700_000_000_000;
    const id = "ENG-42";
    const current = identity(id, sha("a"), policy("a"));
    await insertQueuedItem(first, { id, now });
    await seedVerifying(first, id, current.head, now);
    const review = step("review", "running", { kind: "review" });
    await upsertCloseoutStep(first, id, current, review, now + 1);
    await close();
    const reopened = await persisted(file);
    open.push(reopened.close);
    const db = reopened.db;
    await recoverOnStartup(db, now + 2);
    expect((await getCloseoutProgress(db, id, current.head))?.steps[0]).toMatchObject({
      state: "blocked",
      detail: expect.stringMatching(/^Stopped: .+/),
      finishedAt: now + 2,
    });
    await ensureCloseoutProgress(db, id, current, now + 3, true);
    await upsertCloseoutStep(db, id, current, { ...review, attempt: 2 }, now + 4);
    expect(verdictOf(await snapshotOf(db, now + 5), id).checks[0]).toMatchObject({
      id: "review",
      state: "running",
    });
  });

  test("starting a new Closeout stops earlier steps and leaves parallel reviews alone until restart", async () => {
    const db = await database();
    const id = "ENG-43";
    const previous = identity(id, sha("a"), policy("a"));
    const current = identity(id, sha("b"), policy("b"));
    await insertQueuedItem(db, { id, now: 1 });
    await seedVerifying(db, id, current.head, 2);
    await upsertCloseoutStep(db, id, previous, step("old", "running"), 3);
    await ensureCloseoutProgress(db, id, current, 4, true);
    expect((await getCloseoutProgress(db, id, previous.head))?.steps[0]).toMatchObject({
      state: "blocked",
      finishedAt: 4,
    });
    await upsertCloseoutStep(db, id, current, step("one", "running", { kind: "review" }), 5);
    await ensureCloseoutProgress(db, id, current, 6, true);
    await upsertCloseoutStep(db, id, current, step("two", "running", { kind: "review" }), 7);
    const read = async () => (await getCloseoutProgress(db, id, current.head))?.steps;
    expect((await read())?.map((s) => s.state)).toEqual(["running", "running"]);
    await applyWorkItemEvent(db, id, "restart", { now: 8 });
    expect((await read())?.map((s) => [s.state, s.finishedAt])).toEqual([
      ["blocked", 8],
      ["blocked", 8],
    ]);
  });

  test("an interrupted review replaced by a different candidate stays behind the new result", async () => {
    const db = await database();
    const id = "ENG-45";
    const now = 1_700_000_000_000;
    const previous = identity(id, sha("a"), policy("a"));
    const current = identity(id, sha("b"), policy("b"));
    await insertQueuedItem(db, { id, now });
    await seedVerifying(db, id, current.head, now);
    await upsertCloseoutStep(db, id, previous, step("old", "running", { kind: "review" }), now + 1);
    await ensureCloseoutProgress(db, id, current, now + 2, true);
    await upsertCloseoutStep(db, id, current, step("latest", "failed"), now + 3);
    await finishCloseoutProgress(db, id, current, "rejected", now + 4);
    expect(verdictOf(await snapshotOf(db, now + 5), id)).toMatchObject({
      headSha: current.head,
      decision: "rejected",
    });
  });

  test("a superseded review with a running step cannot hide a completed Closeout", async () => {
    const db = await database();
    const id = "ENG-44";
    const now = 1_700_000_000_000;
    const previous = identity(id, sha("a"), policy("a"));
    const current = identity(id, sha("b"), policy("b"));
    await insertQueuedItem(db, { id, now });
    await seedVerifying(db, id, current.head, now);
    await upsertCloseoutStep(db, id, current, step("latest", "passed"), now + 4);
    await finishCloseoutProgress(db, id, current, "accepted", now + 5);
    await upsertCloseoutStep(db, id, previous, step("old", "running", { kind: "review" }), now + 1);
    await finishCloseoutProgress(db, id, previous, "superseded", now + 2);
    const result = verdictOf(await snapshotOf(db, now + 6), id);
    expect(result).toMatchObject({ headSha: current.head, decision: "accepted" });
    expect(result.attempts?.[0]?.decision).toBe("blocked");
  });

  test("a paused task retains its status when its prior session is lost", async () => {
    const db = await database();
    const id = "ENG-302";
    await insertQueuedItem(db, { id });
    const { run } = await beginImplementRun(db, id, 1);
    await applyWorkItemEvent(db, id, "pause");
    await markRun(db, run.id, "lost", 2);
    expect((await snapshotOf(db, 3)).runs.find((entry) => entry.itemId === id)?.state).toBe(
      "paused",
    );
  });

  test("a cap during verification shows the stopped run and its reason", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const id = "ENG-302";
    await insertQueuedItem(db, { id, title: "Capped repair", limits: { closeout: 1_000 }, now });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ sessionKey: null }).where(eq(q.t.workItem.id, id)),
    );
    await seedVerifying(db, id, sha("b"), now);
    await enqueueJob(db, { queue: "run.reverify", payload: { itemId: id }, now });
    await claimNextJob(db, { now, leaseMs: 60_000, queues: ["run.reverify"] });
    await accrueAwake(db, id, 0, now);
    await accrueAwake(db, id, 1_000, now + 1_000);
    const run = (await snapshotOf(db, now + 1_000)).runs.find((entry) => entry.itemId === id);
    expect(run?.state).toBe("stopped");
    expect(run?.summary).toBe(
      "Closeout reached its 1 min limit. Counted: implementation 0 min, Closeout under 1 min.",
    );
    expect(run?.activity.at(-1)?.kind).toBe("err");
  });

  test("shows streamed checks before closeout finishes", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const id = "ENG-74";
    const head = sha("b");
    await insertQueuedItem(db, { id, title: "Live closeout", now });
    await seedVerifying(db, id, head, now);
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "session",
      idempotencyKey: `${id}:note:done`,
      payload: {
        sessionId: "session",
        kind: "response",
        body: "Implementation finished. The completed response remains visible while Closeout checks run.",
      },
      now,
    });
    const current = identity(id, head, policy("b"));
    await ensureCloseoutProgress(db, id, current, now, true);
    await upsertCloseoutStep(
      db,
      id,
      current,
      step("typecheck", "running", {
        logPath: portable("logs", policy("b"), head, "typecheck"),
        evidencePath: portable("evidence", policy("b"), head, "typecheck"),
      }),
      now + 1,
    );
    await appendCloseoutOutput(
      db,
      id,
      current,
      "typecheck",
      "stdout",
      "line one\n<script>alert(1)</script>\nline two",
      false,
      now + 2,
    );

    const snapshot = await snapshotOf(db, now + 3);
    const verdict = verdictOf(snapshot, id);
    expect(verdict.decision).toBe("running");
    expect(verdict.sealed).toBe(false);
    expect(verdict.headSha).toBe(head);
    expect(verdict.checks.map((check) => [check.id, check.state, check.stdout])).toEqual([
      ["typecheck", "running", "line one\n<script>alert(1)</script>\nline two"],
    ]);
    const run = snapshot.runs.find((entry) => entry.itemId === id);
    expect(run?.activity.some((line) => line.text.includes("Implementation finished"))).toBe(true);
    const html = paint(snapshot, id, "typecheck");
    expect(html).toContain("data-closeout-summary>Running at");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("line one");
    expect(html).toContain("line two");
    expect(html).toContain('data-log="ENG-74:1:typecheck:stdout"');
    expect(html).not.toContain("/api/closeout-artifact?");
    expect(html).toContain("Download output");
    expect(html).toContain('aria-expanded="true"');
  });

  test("keeps a merge-queue recheck running until the new decision is stored", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const id = "ENG-75";
    const oldHead = sha("a");
    const newHead = sha("d");
    await insertQueuedItem(db, { id, title: "Recheck", now });
    await beginImplementRun(db, id, now, {
      phase: "merge_queue",
      baseSha: sha("c"),
      wipCommit: oldHead,
    });
    await enterMergeQueue(db, id, {
      phase: "merge_queue",
      baseSha: sha("c"),
      wipCommit: oldHead,
    });
    const accepted = [
      "Closeout: accepted",
      `Task: ${id}`,
      `Base: ${sha("c")}`,
      `Head: ${oldHead}`,
      "Fix attempts: 0",
      "Evaluations: 1",
      "Exit: 0",
      "Items:",
      "- stale-check (command): passed attempt 1 — previous candidate",
    ].join("\n");
    await acceptVerdict(db, id, oldHead, accepted, now + 1);
    const previous = identity(id, oldHead, policy("a"));
    await ensureCloseoutProgress(db, id, previous, now + 1, true);
    await upsertCloseoutStep(db, id, previous, step("stale-check", "passed"), now + 2);
    await finishCloseoutProgress(db, id, previous, "accepted", now + 3);

    const current = identity(id, newHead, policy("b"));
    await ensureCloseoutProgress(db, id, current, now + 4, true);
    await upsertCloseoutStep(db, id, current, step("recheck", "pending"), now + 5);
    await upsertCloseoutStep(db, id, current, step("recheck", "running"), now + 6);

    const running = verdictOf(await snapshotOf(db, now + 7), id);
    expect(running.decision).toBe("running");
    expect(running.summary).toBe("Closeout is running.");
    expect(running.summary).not.toContain("Closeout: accepted");
    expect(running.headSha).toBe(newHead);
    expect(running.policyDigest).toBe(policy("b"));
    expect(running.checks.map((check) => check.id)).toEqual(["recheck"]);
    const runningHtml = paint(await snapshotOf(db, now + 7), id, "recheck");
    expect(runningHtml).toContain("data-closeout-summary>Running at");
    expect(runningHtml).not.toContain("Closeout accepted. Waiting to merge.");

    await upsertCloseoutStep(db, id, current, step("recheck", "failed", { exitCode: 1 }), now + 8);
    await finishCloseoutProgress(db, id, current, "rejected", now + 9);
    const finished = verdictOf(await snapshotOf(db, now + 10), id);
    expect(finished.decision).toBe("rejected");
    expect(finished.summary).toBe("Closeout rejected.");
    expect(finished.headSha).toBe(newHead);
    expect(finished.checks.map((check) => [check.id, check.state])).toEqual([
      ["recheck", "failed"],
    ]);
  });

  test("lists every Closeout attempt of an item, oldest first, and renders the latest", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const id = "ENG-77";
    const firstHead = sha("a");
    const secondHead = sha("e");
    await insertQueuedItem(db, { id, title: "Fix loop", now });
    await seedVerifying(db, id, secondHead, now);
    const first = identity(id, firstHead, policy("a"));
    await ensureCloseoutProgress(db, id, first, now + 1, true);
    await upsertCloseoutStep(db, id, first, step("unit", "running"), now + 2);
    await appendCloseoutOutput(
      db,
      id,
      first,
      "unit",
      "stderr",
      "\u001b[31mFAIL\u001b[0m <x>",
      true,
      now + 3,
    );
    await upsertCloseoutStep(
      db,
      id,
      first,
      step("unit", "failed", {
        exitCode: 1,
        logPath: portable("logs", policy("a"), firstHead, "unit"),
      }),
      now + 4,
    );
    await finishCloseoutProgress(db, id, first, "rejected", now + 5);
    const second = identity(id, secondHead, policy("a"));
    await ensureCloseoutProgress(db, id, second, now + 6, true);
    await upsertCloseoutStep(db, id, second, step("unit", "passed", { exitCode: 0 }), now + 7);
    await finishCloseoutProgress(db, id, second, "accepted", now + 8);

    const snapshot = await snapshotOf(db, now + 9);
    const verdict = verdictOf(snapshot, id);
    expect(verdict.attempts?.map((entry) => [entry.number, entry.decision, entry.headSha])).toEqual(
      [
        [1, "rejected", firstHead],
        [2, "accepted", secondHead],
      ],
    );
    const failed = verdict.attempts?.[0]?.checks[0];
    expect([failed?.state, failed?.exitCode, failed?.truncated]).toEqual(["failed", 1, true]);
    const html = paint(snapshot, id, "unit");
    expect(html).toContain('data-attempt="2" aria-pressed="true"');
    expect(html).toContain('id="check-2-unit"');
    const earlier = render({
      route: { view: "issues", id },
      phase: "ready",
      issue: snapshot.details.get(id) ?? null,
      error: null,
      engineUrl: null,
      closeout: { ...openedView(), attempt: { [id]: 1 } },
    }).content;
    expect(earlier).toContain('<span class="ansi-fg-1">FAIL</span> &lt;x&gt;');
    expect(earlier).toContain("Output was cut at the size limit.");
    expect(earlier).toContain(`head=${firstHead}`);
    expect(earlier).toContain(">Full log</a> has the complete output.");
  });

  test("does not attach an older accepted verdict to another candidate or policy", async () => {
    const db = await database();
    const now = 1_700_000_000_000;
    const id = "ENG-76";
    const oldHead = sha("a");
    const newHead = sha("e");
    await insertQueuedItem(db, { id, title: "Fixer", now });
    await seedVerifying(db, id, oldHead, now);
    const accepted = [
      "Closeout: accepted",
      `Head: ${oldHead}`,
      "Items:",
      "- stale-check (command): passed attempt 1 — old head",
    ].join("\n");
    await acceptVerdict(db, id, oldHead, accepted, now + 1);
    const stale = identity(id, oldHead, policy("a"));
    await ensureCloseoutProgress(db, id, stale, now + 10, true);
    await upsertCloseoutStep(db, id, stale, step("stale-check", "passed"), now + 11);
    await finishCloseoutProgress(db, id, stale, "accepted", now + 50);
    const fresh = identity(id, newHead, policy("b"));
    await ensureCloseoutProgress(db, id, fresh, now + 12, true);
    await upsertCloseoutStep(
      db,
      id,
      fresh,
      step("fresh-check", "running", { startedAt: now + 13 }),
      now + 13,
    );

    const verdict = verdictOf(await snapshotOf(db, now + 14), id);
    expect(verdict.decision).toBe("running");
    expect(verdict.headSha).toBe(newHead);
    expect(verdict.policyDigest).toBe(policy("b"));
    expect(verdict.checks.map((check) => check.id)).toEqual(["fresh-check"]);
    expect(verdict.summary).not.toContain("stale-check");
    expect(verdict.summary).not.toContain("Closeout: accepted");

    await upsertCloseoutStep(
      db,
      id,
      fresh,
      step("fresh-check", "failed", { exitCode: 1 }),
      now + 60,
    );
    await finishCloseoutProgress(db, id, fresh, "rejected", now + 61);
    const settled = verdictOf(await snapshotOf(db, now + 62), id);
    expect(settled.decision).toBe("rejected");
    expect(settled.headSha).toBe(newHead);
    expect(settled.policyDigest).toBe(policy("b"));
    expect(settled.summary).toBe("Closeout rejected.");
    expect(settled.checks.map((check) => check.id)).toEqual(["fresh-check"]);
  });

  test("serves only the named log or evidence file and redacts secrets", async () => {
    const db = await database();
    const root = tempDir();
    const evidence = join(root, "closeout", "evidence");
    const now = 1_700_000_000_000;
    const id = "ENG-77";
    const other = "ENG-78";
    const head = sha("f");
    const digest = policy("c");
    const secret = "super-secret-token-value";
    const pat = `github_pat_${"p".repeat(24)}`;
    const ghp = `ghp_${"g".repeat(24)}`;
    await insertQueuedItem(db, { id, title: "Artifacts", now });
    await insertQueuedItem(db, { id: other, title: "Other", now: now + 1 });
    await seedVerifying(db, id, head, now);
    await seedVerifying(db, other, head, now);
    const current = identity(id, head, digest);
    const logRel = portable("logs", digest, head, "typecheck");
    const evidenceRel = portable("evidence", digest, head, "typecheck");
    await ensureCloseoutProgress(db, id, current, now, true);
    await upsertCloseoutStep(
      db,
      id,
      current,
      step("typecheck", "running", { logPath: logRel, evidencePath: evidenceRel }),
      now + 1,
    );
    const otherIdentity = identity(other, head, digest);
    await ensureCloseoutProgress(db, other, otherIdentity, now, true);
    await upsertCloseoutStep(
      db,
      other,
      otherIdentity,
      step("typecheck", "running", {
        logPath: portable("logs", digest, head, "typecheck"),
      }),
      now + 1,
    );
    const taskDir = join(evidence, id);
    const logFile = join(taskDir, ...logRel.split("/"));
    const evidenceFile = join(taskDir, ...evidenceRel.split("/"));
    mkdirSync(join(logFile, ".."), { recursive: true });
    mkdirSync(join(evidenceFile, ".."), { recursive: true });
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside-secret-value");
    writeFileSync(logFile, `token ${secret}\n${pat}\n${ghp}\nline two\n`);
    writeFileSync(evidenceFile, `{"note":"${secret}"}\n`);
    await appendCloseoutOutput(
      db,
      id,
      current,
      "typecheck",
      "stdout",
      `seen ${secret}\n`,
      false,
      now + 2,
    );
    const otherFile = join(evidence, other, ...logRel.split("/"));
    mkdirSync(join(otherFile, ".."), { recursive: true });
    writeFileSync(otherFile, "other-only\n");
    const linkedRel = portable("logs", digest, head, "linked").replace("/1.log", "/2.log");
    const link = join(taskDir, ...linkedRel.split("/"));
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(outside, link);
    await upsertCloseoutStep(
      db,
      id,
      current,
      step("linked", "running", {
        attempt: 2,
        ordinal: 1,
        logPath: linkedRel,
      }),
      now + 2,
    );
    await upsertCloseoutStep(
      db,
      id,
      current,
      step("escape", "running", {
        attempt: 1,
        ordinal: 2,
        logPath: "logs/../../outside.txt",
      }),
      now + 2,
    );

    const env = { API_KEY: secret };
    const read = (
      query: string,
      home: { evidenceRoot?: string; closeoutHome?: string } = { closeoutHome: root },
    ) =>
      handleStatusRequest(new Request(`http://127.0.0.1/api/closeout-artifact?${query}`), {
        store: db,
        env,
        staticDir: null,
        ...home,
      });
    const params = new URLSearchParams({
      item: id,
      check: "typecheck",
      kind: "log",
      head,
      policy: digest,
    });
    const log = await read(params.toString());
    expect(log?.status).toBe(200);
    const logBody = await log?.text();
    expect(logBody).toContain("[redacted]");
    expect(logBody).toContain("line two");
    expect(logBody).not.toContain(secret);
    expect(logBody).not.toContain("other-only");
    expect(logBody).not.toContain(pat);
    expect(logBody).not.toContain(ghp);
    expect(log?.headers.get("x-content-type-options")).toBe("nosniff");

    const evidenceParams = new URLSearchParams(params);
    evidenceParams.set("kind", "evidence");
    const evidenceResponse = await read(evidenceParams.toString());
    expect(evidenceResponse?.status).toBe(200);
    expect(await evidenceResponse?.text()).not.toContain(secret);

    const direct = new URLSearchParams(params);
    const fromEvidenceRoot = await read(direct.toString(), { evidenceRoot: evidence });
    expect(fromEvidenceRoot?.status).toBe(200);

    const wrongPolicy = new URLSearchParams(params);
    wrongPolicy.set("policy", policy("d"));
    expect((await read(wrongPolicy.toString()))?.status).toBe(404);
    const wrongHead = new URLSearchParams(params);
    wrongHead.set("head", sha("9"));
    expect((await read(wrongHead.toString()))?.status).toBe(404);
    const wrongItem = new URLSearchParams(params);
    wrongItem.set("item", other);
    const otherLog = await read(wrongItem.toString());
    expect(otherLog?.status).toBe(200);
    expect(await otherLog?.text()).toBe("other-only\n");
    const symlink = new URLSearchParams({
      item: id,
      check: "linked",
      kind: "log",
      head,
      policy: digest,
    });
    const escaped = await read(symlink.toString());
    expect(escaped?.status).toBe(404);
    expect(await escaped?.text()).not.toContain("outside-secret-value");
    const linkedTask = "ENG-SYMLINK";
    await insertQueuedItem(db, { id: linkedTask, now });
    const linkedIdentity = identity(linkedTask, head, digest);
    await ensureCloseoutProgress(db, linkedTask, linkedIdentity, now, true);
    await upsertCloseoutStep(
      db,
      linkedTask,
      linkedIdentity,
      step("typecheck", "passed", { logPath: logRel }),
      now + 1,
    );
    symlinkSync(taskDir, join(evidence, linkedTask), "dir");
    const crossTask = new URLSearchParams(params);
    crossTask.set("item", linkedTask);
    expect((await read(crossTask.toString()))?.status).toBe(404);
    const otherPolicyPath = portable("logs", policy("d"), head, "wrong-policy-path");
    const otherPolicyFile = join(taskDir, ...otherPolicyPath.split("/"));
    mkdirSync(join(otherPolicyFile, ".."), { recursive: true });
    writeFileSync(otherPolicyFile, "another policy's output");
    await upsertCloseoutStep(
      db,
      id,
      current,
      step("wrong-policy-path", "passed", { logPath: otherPolicyPath }),
      now + 1,
    );
    const crossPolicy = new URLSearchParams(params);
    crossPolicy.set("check", "wrong-policy-path");
    expect((await read(crossPolicy.toString()))?.status).toBe(404);
    const traversal = new URLSearchParams({
      item: id,
      check: "escape",
      kind: "log",
      head,
      policy: digest,
    });
    expect((await read(traversal.toString()))?.status).toBe(404);
    expect((await read(params.toString(), {}))?.status).toBe(404);

    const bulky = Buffer.alloc(300 * 1024, 0x61);
    bulky.write(`${secret}\n`);
    writeFileSync(logFile, bulky);
    const capped = await read(params.toString());
    const cappedBody = (await capped?.text()) ?? "";
    expect(cappedBody.length).toBeLessThanOrEqual(256 * 1024);
    expect(cappedBody).not.toContain(secret);
    expect(cappedBody).toContain("[redacted]");

    const live = verdictOf(await snapshotOf(db, now + 3, env), id);
    const streamed = live.checks.find((check) => check.id === "typecheck")?.stdout ?? "";
    expect(streamed).toContain("[redacted]");
    expect(streamed).not.toContain(secret);
  });

  test("reopens a persisted database without replaying closeout", async () => {
    const dir = tempDir();
    const file = join(dir, "pglite");
    await copyMigratedPglite(file);
    const now = 1_700_000_000_000;
    const id = "ENG-79";
    const head = sha("1");
    const { db: first, close } = await persisted(file);
    await insertQueuedItem(first, { id, title: "Persisted", now });
    await seedVerifying(first, id, head, now);
    const current = identity(id, head, policy("1"));
    await ensureCloseoutProgress(first, id, current, now, true);
    await upsertCloseoutStep(first, id, current, step("typecheck", "running"), now + 1);
    await appendCloseoutOutput(
      first,
      id,
      current,
      "typecheck",
      "stdout",
      "kept line\nsecond line",
      false,
      now + 2,
    );
    await upsertCloseoutStep(first, id, current, step("typecheck", "passed"), now + 3);
    await finishCloseoutProgress(first, id, current, "accepted", now + 3);
    const before = verdictOf(await snapshotOf(first, now + 4), id);
    await close();

    const reopened = await persisted(file);
    open.push(reopened.close);
    const again = reopened.db;
    const after = verdictOf(await snapshotOf(again, now + 5), id);
    expect(after.decision).toBe("accepted");
    expect(after.headSha).toBe(before.headSha);
    expect(after.checks.map((check) => [check.id, check.state, check.stdout])).toEqual(
      before.checks.map((check) => [check.id, check.state, check.stdout]),
    );
    expect(after.checks[0]?.stdout).toBe("kept line\nsecond line");
    const html = paint(await snapshotOf(again, now + 5), id, "typecheck");
    expect(html).toContain("kept line");
    expect(html).toContain("second line");
    expect(html).not.toContain("<script>");
  });
});
