import { afterEach, expect, test } from "bun:test";
import {
  appendCloseoutOutput,
  beginImplementRun,
  enqueueOutbox,
  enterMergeQueue,
  finishCloseoutProgress,
  insertQueuedItem,
  joinMergeQueue,
  recordPushOutage,
  savePullRequestText,
  upsertCloseoutStep,
  type Db,
} from "../../../db";
import { parseMergeQueueResponse } from "../contract";
import { createLiveStatusProvider } from "./provider";
import { seed } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";
import { queriesDuring } from "../../../../test/query-log";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

/* Why: The status line counts the checks, so it reads these once for the whole page, without their output. */
const STATUS_TABLES = ["closeout_step", "closeout_progress"];
const DETAIL_TABLES = [
  "closeout_round",
  "agent_closeout_event",
  "evidence",
  "runner_transcript",
  "runner_transcript_chunk",
  "ci_round",
  "review_finding",
  "visual_review",
];

async function queued(db: Db, id: string, session: string, at: number) {
  const head = "c".repeat(40);
  const item = await insertQueuedItem(db, {
    id,
    title: `Title ${id}`,
    sessionKey: session,
    now: at,
  });
  await beginImplementRun(db, item.id, at);
  await enterMergeQueue(db, item.id, {
    phase: "merge_queue",
    baseSha: head,
    wipCommit: head,
  });
  await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: session,
    idempotencyKey: `${item.id}:pr:${at}`,
    payload: {
      sessionId: session,
      kind: "response",
      body: `Opened https://github.com/acme/platform/pull/${at}.`,
    },
    now: at,
  });
  await joinMergeQueue(db, {
    itemId: item.id,
    repository: "acme/platform",
    now: at * 10,
  });
  const identity = {
    taskId: item.id,
    base: head,
    head,
    policyDigest: "sha256:p",
    policyPath: null,
  };
  await upsertCloseoutStep(
    db,
    item.id,
    identity,
    {
      id: "test",
      cause: "result",
      kind: "command",
      state: "failed",
      command: "bun test",
      detail: null,
      attempt: 1,
      timeoutSeconds: null,
      startedAt: at,
      finishedAt: at,
      exitCode: 1,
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
  await appendCloseoutOutput(db, item.id, identity, "test", "stderr", "check output", false, at);
  await finishCloseoutProgress(db, item.id, identity, "accepted", at);
}

test("the merge queue reads queue facts, issue summaries and banners for the reader's sessions only", async () => {
  const { db, close } = await tempStore();
  open.push(close);
  const now = Date.now();
  await queued(db, "ENG-1", "ses_mine", 1);
  await queued(db, "ENG-2", "ses_mine", 2);
  await queued(db, "ENG-3", "ses_other", 3);
  await insertQueuedItem(db, { id: "ENG-4", title: "Not merging", sessionKey: "ses_mine", now: 4 });
  await savePullRequestText(db, "ENG-1", { title: "Export worker", body: "", evidence: "" }, now);
  await recordPushOutage(db, {
    repository: "acme/platform",
    error: "denied",
    jobId: null,
    installationUrl: null,
    now,
    delayMs: () => 60_000,
  });
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "w", linearOrganizationId: "org", name: "W", createdAt: 0 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "w", repository: "acme/platform", teamId: "team" }),
    (q) =>
      q.orm.insert(q.t.linearSession).values({
        sessionId: "ses_mine",
        organizationId: "org",
        oauthClientId: "fixture",
        appUserId: "app",
        teamId: "team",
        installationObservedAt: 1,
        createdAt: 0,
      }),
  );

  const provider = createLiveStatusProvider(db, { sessionIds: ["ses_mine"], env: {} });
  let read: unknown;
  const reads = await queriesDuring(db, async () => (read = await provider.mergeQueue()));
  const parsed = parseMergeQueueResponse(JSON.parse(JSON.stringify(read)));
  if (!parsed.ok) throw new Error(parsed.error);
  const queue = parsed.response;

  expect(queue.entries.map((entry) => [entry.position, entry.itemId, entry.waitingFor])).toEqual([
    [1, "ENG-1", "ci"],
    [2, "ENG-2", "ahead"],
  ]);
  expect(queue.entries[1]?.detail).toBe("Starts when #1 merges");
  expect(queue.entries[1]?.after).toEqual({ itemId: "ENG-1", files: [] });
  const status = expect.objectContaining({ means: "waiting" });
  expect(queue.issues).toEqual([
    {
      id: "ENG-2",
      mergePhase: "queued",
      status,
      title: "Title ENG-2",
      owner: null,
      ownerId: null,
      project: null,
      pr: { number: 2, url: "https://github.com/acme/platform/pull/2", state: "open" },
      branch: "paws/ENG-2",
    },
    {
      id: "ENG-1",
      mergePhase: "queued",
      status,
      title: "Title ENG-1",
      owner: null,
      ownerId: null,
      project: null,
      pr: {
        number: 1,
        url: "https://github.com/acme/platform/pull/1",
        title: "Export worker",
        state: "open",
      },
      branch: "paws/ENG-1",
    },
  ]);
  expect(queue.pushOutages.map((outage) => outage.repository)).toEqual(["acme/platform"]);
  expect(JSON.stringify(queue)).not.toContain("check output");
  for (const table of DETAIL_TABLES)
    expect(reads.join("\n")).not.toMatch(new RegExp(`\\b${table}\\b`));
  for (const table of STATUS_TABLES)
    expect(reads.filter((query) => query.includes(`from "${table}"`)).length).toBeLessThanOrEqual(
      1,
    );
  const riskReads = reads.filter((query) => /\bcandidate_risk\b/.test(query));
  expect(riskReads).toHaveLength(1);
  expect(riskReads[0]).toStartWith('select "item_id", "changed_paths"::text from "candidate_risk"');
  const issueReads = await queriesDuring(db, () => provider.issue("ENG-1"));
  expect(issueReads.join("\n")).toMatch(/\bcloseout_step\b/);
});
