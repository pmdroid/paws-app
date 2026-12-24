import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutbox,
  enterMergeQueue,
  insertQueuedItem,
  listDashboardOutboxSteps,
  type Db,
} from "../../../db";
import { createLiveStatusProvider } from "./provider";
import { issueRecords } from "../../test/issue-records";
import { seed } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";

const T0 = Date.parse("2026-11-01T10:00:00.000Z");
const HEAD = "a".repeat(40);

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const close of open.splice(0)) await close();
});

async function item(db: Db, id: string, at: number) {
  await insertQueuedItem(db, {
    id,
    teamName: "PAS",
    title: `Task ${id}`,
    sessionKey: `session-${id}`,
    branchName: `paws/${id}`,
    now: at,
  });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIdentifier: id, linearIssueId: `lin-${id}` })
      .where(eq(q.t.workItem.id, id)),
  );
}

let sequence = 0;
async function row(
  db: Db,
  op: string,
  idempotencyKey: string,
  orderingKey: string | undefined,
  body: string,
  kind = "thought",
) {
  sequence += 1;
  await enqueueOutbox(db, {
    target: "linear",
    op,
    orderingKey,
    idempotencyKey,
    payload: { sessionId: orderingKey ?? "none", kind, body },
    now: T0 + 10_000 + sequence,
  });
}

async function world(): Promise<{ db: Db; runs: Record<string, string> }> {
  setSystemTime(new Date(T0));
  const { db, close } = await tempStore();
  open.push(close);
  const runs: Record<string, string> = {};
  await item(db, "PAS-1", T0);
  runs["PAS-1"] = (await beginImplementRun(db, "PAS-1", T0 + 1)).run.id;
  await item(db, "PAS-2", T0 + 1_000);
  runs["PAS-2"] = (await beginImplementRun(db, "PAS-2", T0 + 1_001)).run.id;
  await enterMergeQueue(db, "PAS-2", {
    phase: "merge_queue",
    baseSha: "b".repeat(40),
    wipCommit: HEAD,
  });
  await item(db, "PAS-3", T0 + 2_000);
  runs["PAS-3"] = (await beginImplementRun(db, "PAS-3", T0 + 2_001)).run.id;
  await applyWorkItemEvent(db, "PAS-3", "blocking_question");
  for (const id of ["PAS-1", "PAS-2", "PAS-3"]) {
    const run = runs[id]!;
    const session = `session-${id}`;
    await row(db, "activity", `${run}:turn-1`, session, `${id} run thought`);
    await row(db, "activity", `${id}:note`, undefined, `${id} item note`, "response");
    await row(db, "activity", `cap:${id}:1`, session, `${id} capped`);
    await row(db, "activity", `fail:${id}:1`, undefined, `${id} failed once`, "error");
    await row(db, "activity", `session:${id}:a`, session, `Posted for ${id} in session`);
    await row(db, "activity", `session:${id}:b`, session, "Session line without identifier");
    await row(db, "elicitation", `ask:q-${id}`, session, `Which way for ${id}?`);
    await row(db, "comment", `${run}:comment`, session, `${id} comment op`);
    await row(db, "activity", `${id}:verdict:${HEAD}:accepted`, session, "Closeout: accepted");
  }
  await row(db, "activity", "PAS-2:pr:4", "session-PAS-2", "Opened https://github.com/o/r/pull/4.");
  await row(db, "comment", "PAS-1:pr:9", undefined, "Opened https://github.com/o/r/pull/9.");
  return { db, runs };
}

async function unrelated(db: Db) {
  await row(db, "activity", "PAS-99:note", "session-PAS-99", "Another item's note");
  await row(db, "activity", "run-elsewhere:turn", "session-PAS-99", "Another run");
  await row(db, "elicitation", "ask:q-other", "session-other", "Not ours");
  await row(db, "comment", "session:PAS-1:c", "session-PAS-1", "PAS-1 comment in session");
  await row(db, "activity", "PAS-99:pr:12", undefined, "Opened https://github.com/o/r/pull/12.");
}

async function responses(db: Db, sessionIds?: string[]) {
  const provider = createLiveStatusProvider(db, {
    now: () => new Date(T0 + 60_000),
    env: {},
    project: { repo: "o/r" },
    ...(sessionIds === undefined ? {} : { sessionIds }),
  });
  return {
    issues: stable(await provider.issues()),
    records: stable(await issueRecords(provider)),
    mergeQueue: stable(await provider.mergeQueue()),
  };
}

function stable(value: unknown): string {
  return JSON.stringify(value, (key, entry: unknown) => (key === "mergePhase" ? undefined : entry))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, "<ulid>");
}

const digest = (json: string) => createHash("sha256").update(json).digest("hex");

const MAIN_RESPONSE_DIGESTS = {
  issues: "b4cdb098257c6a70f50c8445c009ae9227edfa3723b9be48b251e3b1dbd45cba",
  records: "a468f8ffab35b812caaf4275459a6de2d8a194ef76b36aeeea36bbfb652a776f",
  mergeQueue: "cb070053d3ac6151650046f377f98e7b3a447a2e926d924f47b463ac991bd7e4",
  scopedIssues: "96dfdb9ad34334bcb069aeaa6ad32802070ced2ae8ca018d055f3a45305e90a1",
  scopedRecords: "6eef2d4dc6963e5c3be5a3e626d8ae37b7f29cc7f7985d4467bd63b00ed93616",
  scopedMergeQueue: "cb070053d3ac6151650046f377f98e7b3a447a2e926d924f47b463ac991bd7e4",
};

describe("the issue list and merge queue outbox read", () => {
  test("return the same JSON as main and ignore other items' rows", async () => {
    const { db } = await world();
    const all = await responses(db);
    const scoped = await responses(db, ["session-PAS-1", "session-PAS-2"]);
    expect({
      issues: digest(all.issues),
      records: digest(all.records),
      mergeQueue: digest(all.mergeQueue),
      scopedIssues: digest(scoped.issues),
      scopedRecords: digest(scoped.records),
      scopedMergeQueue: digest(scoped.mergeQueue),
    }).toEqual(MAIN_RESPONSE_DIGESTS);
    expect(all.records).toContain("PAS-1 run thought");
    expect(all.records).toContain("Posted for PAS-3 in session");
    expect(all.mergeQueue).toContain("https://github.com/o/r/pull/4");
    await unrelated(db);
    expect(await responses(db)).toEqual(all);
    expect(await responses(db, ["session-PAS-1", "session-PAS-2"])).toEqual(scoped);
  });

  test("reads only the listed items' activity, elicitation and pull request rows", async () => {
    const { db, runs } = await world();
    await unrelated(db);
    const keys = async (orderingKeys?: string[]) =>
      (
        await db.run((q) =>
          listDashboardOutboxSteps(q, {
            itemIds: ["PAS-1"],
            runIds: [runs["PAS-1"]!],
            sessionKeys: ["session-PAS-1"],
            ...(orderingKeys === undefined ? {} : { orderingKeys }),
          }),
        )
      ).map((found) => found.idempotencyKey);
    expect(await keys()).toEqual([
      `${runs["PAS-1"]}:turn-1`,
      "PAS-1:note",
      "cap:PAS-1:1",
      "fail:PAS-1:1",
      "session:PAS-1:a",
      "session:PAS-1:b",
      "ask:q-PAS-1",
      `PAS-1:verdict:${HEAD}:accepted`,
      "PAS-1:pr:9",
    ]);
    expect(await keys(["session-PAS-1"])).toEqual([
      `${runs["PAS-1"]}:turn-1`,
      "cap:PAS-1:1",
      "session:PAS-1:a",
      "session:PAS-1:b",
      "ask:q-PAS-1",
      `PAS-1:verdict:${HEAD}:accepted`,
    ]);
    expect(await keys([])).toEqual([]);
  });
});
