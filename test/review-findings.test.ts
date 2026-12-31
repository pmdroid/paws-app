import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { PAWS_CLOSEOUT_NAME, PAWS_CLOSEOUT_VERSION } from "../src/closeout-spec/evaluate";
import { reviewFindingKey } from "../src/core";
import {
  bindWorkItemRepository,
  finishCloseoutProgress,
  insertQueuedItem,
  listReviewFindings,
  recordReviewFindings,
  markReviewFindingFiled,
  reviewFindingItemsSteps,
  setReviewFindingStatus,
  upsertCloseoutStep,
  type Db,
} from "../src/db";
import { acceptedReviewEvent } from "../src/loop/review-findings";
import { formatFixFeedback } from "../src/closeout";
import { failedReviewFindings, recordAcceptedFindings, reviewFindingGroups } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const BASE = "b".repeat(40);
const DIGEST = `sha256:${"ef".repeat(32)}`;
const REPOSITORY = {
  owner: "acme",
  repo: "platform",
  remoteUrl: "https://github.com/acme/platform",
};

type Raw = { severity: "P0" | "P1" | "P2" | "P3"; location: string; explanation: string };

async function accept(
  db: Db,
  home: string,
  input: {
    itemId: string;
    head: string;
    at: number;
    findings: Raw[];
    failOn?: "P0" | "P1" | "P2" | "P3" | null;
    preExisting?: number[];
    review?: string;
    rejected?: boolean;
  },
): Promise<void> {
  const review = input.review ?? "independent-review";
  const evidencePath = `evidence/policy/${input.head}/${review}/1.json`;
  const file = join(home, "closeout", "evidence", input.itemId, evidencePath);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      specVersion: "0.1",
      recordType: "review",
      task: input.itemId,
      itemId: review,
      base: BASE,
      head: input.head,
      policyDigest: DIGEST,
      attempt: 1,
      evaluator: { name: PAWS_CLOSEOUT_NAME, version: PAWS_CLOSEOUT_VERSION },
      producer: { session: "reviewer", model: "model-b", provider: "other" },
      findings: input.findings.map((finding) => ({ ...finding, evidence: "e" })),
      artifacts: [],
    }),
  );
  const identity = {
    taskId: input.itemId,
    base: BASE,
    head: input.head,
    policyDigest: DIGEST,
    policyPath: null,
  };
  await upsertCloseoutStep(
    db,
    input.itemId,
    identity,
    {
      id: review,
      kind: "review",
      state: input.rejected ? "failed" : "passed",
      command: "",
      detail: null,
      attempt: 1,
      timeoutSeconds: null,
      startedAt: input.at,
      finishedAt: input.at,
      exitCode: null,
      timedOut: false,
      timeoutReason: null,
      truncated: false,
      logPath: null,
      evidencePath,
      findings: null,
      ordinal: 0,
      failOn: input.failOn === undefined ? "P1" : input.failOn,
      preExisting: input.preExisting ?? [],
    },
    input.at,
  );
  await finishCloseoutProgress(
    db,
    input.itemId,
    identity,
    input.rejected ? "rejected" : "accepted",
    input.at,
  );
}

async function item(db: Db, id: string): Promise<void> {
  await insertQueuedItem(db, { id, sessionKey: `session-${id}`, now: 1 });
  await bindWorkItemRepository(db, id, REPOSITORY);
}

const STALE: Raw = {
  severity: "P1",
  location: "src/legacy.ts:4",
  explanation: "unchecked null: the handler reads the user before the check.",
};
const MINOR: Raw = {
  severity: "P2",
  location: "src/new.ts:10-12",
  explanation: "Naming: the flag reads backwards.",
};
const BLOCKING: Raw = {
  severity: "P1",
  location: "src/new.ts:20",
  explanation: "race: two writers commit the same row.",
};

test("a review's event names what was left out and stays one event when Paws accepts it again", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  try {
    const head = "a".repeat(40);
    const many = (length: number, explanation: string): Raw[] =>
      Array.from({ length }, (_, i) => ({ ...MINOR, location: `src/${i}.ts:1`, explanation }));
    const source = { head, now: 100, pawsRoot: home, repository: "acme/platform" };
    const eventOf = async (itemId: string, ...reviews: Raw[][]) => {
      await item(db, itemId);
      for (const [i, findings] of reviews.entries())
        await accept(db, home, {
          ...{ itemId, head, at: 100, findings, preExisting: [0], review: `review-${i}` },
        });
      return (await acceptedReviewEvent(db, { ...source, itemId }))!;
    };
    const clean = await eventOf("clean", []);
    expect(clean.data).toEqual({
      ...{ itemId: "clean", repository: "acme/platform", head, findings: [] },
    });

    const long = await eventOf("long", many(150, "Slow."), [STALE, ...many(50, "Slow.")]);
    expect(long.data.truncated).toBe(true);
    expect(long.data.findings).toHaveLength(200);
    expect(long.data.findings[0]).toMatchObject({ severity: "P1", reason: "pre-existing" });

    const odd = { ...MINOR, location: `a\0${"b".repeat(498)}\u{1f600}`, explanation: "\0Slow." };
    const [clear] = (await eventOf("odd", [odd])).data.findings;
    expect(clear).toMatchObject({
      ...{ location: `a${"b".repeat(498)}\ufffd`, explanation: "Slow." },
    });

    const big = await eventOf("big", many(200, "é".repeat(2000)));
    expect(big.data.truncated).toBe(true);
    expect(big.data.findings.length).toBeGreaterThan(100);
    expect(Buffer.byteLength(JSON.stringify(big.data.findings))).toBeLessThanOrEqual(256 * 1024);

    await db.transaction((q) =>
      q.exec(q.orm.update(q.t.workItem).set({ version: 9 }).where(eq(q.t.workItem.id, "clean"))),
    );
    expect((await acceptedReviewEvent(db, { ...source, itemId: "clean", now: 900 }))?.id).toBe(
      clean.id,
    );
    expect(new Set([clean.id, long.id, big.id]).size).toBe(3);

    const lost = await acceptedReviewEvent(db, { ...source, itemId: "clean", pawsRoot: "/gone" });
    expect(lost?.data).toMatchObject({ findings: [], truncated: true });
  } finally {
    await close();
  }
});

test("an accepted head stores its two non-blocking findings and not the waived blocking one", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  try {
    await item(db, "item-a");
    await accept(db, home, {
      itemId: "item-a",
      head: "a".repeat(40),
      at: 100,
      findings: [STALE, MINOR, BLOCKING],
      preExisting: [0],
    });
    const source = {
      itemId: "item-a",
      head: "a".repeat(40),
      now: 100,
      pawsRoot: home,
      repository: "acme/platform",
    };
    const event = await acceptedReviewEvent(db, source);
    expect(event?.data.findings.map((f) => f.reason)).toEqual(["pre-existing", "below failOn"]);
    expect((await acceptedReviewEvent(db, { ...source, now: 150 }))?.id).toBe(event?.id);
    expect(await acceptedReviewEvent(db, { ...source, head: "c".repeat(40) })).toBeNull();
    const result = await recordAcceptedFindings(db, {
      itemId: "item-a",
      head: "a".repeat(40),
      pawsRoot: home,
      now: 1000,
    });
    expect(result).toEqual({ recorded: 2, gone: 0 });
    const rows = await listReviewFindings(db);
    expect(rows.map((row) => [row.path, row.lines, row.severity, row.why, row.bugClass])).toEqual([
      ["src/new.ts", "10-12", "P2", "below failOn", "naming"],
      ["src/legacy.ts", "4", "P1", "pre-existing", "unchecked null"],
    ]);
    expect(rows.every((row) => row.status === "open" && row.itemCount === 1)).toBe(true);
    expect(rows[0]).toMatchObject({
      repository: "acme/platform",
      review: "independent-review",
      first: { itemId: "item-a", head: "a".repeat(40), at: 1000 },
      last: { itemId: "item-a", head: "a".repeat(40), at: 1000 },
    });
    expect(rows.some((row) => row.text.startsWith("race"))).toBe(false);
  } finally {
    await close();
  }
});

test("the same finding on another item updates its count and last seen instead of adding a row", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  try {
    await item(db, "item-a");
    await item(db, "item-b");
    await accept(db, home, {
      itemId: "item-a",
      head: "a".repeat(40),
      at: 100,
      findings: [STALE],
      preExisting: [0],
    });
    await recordAcceptedFindings(db, {
      itemId: "item-a",
      head: "a".repeat(40),
      pawsRoot: home,
      now: 1000,
    });
    const again = {
      ...STALE,
      explanation: "Unchecked null:  the handler reads the user before the check",
    };
    await accept(db, home, {
      itemId: "item-b",
      head: "c".repeat(40),
      at: 200,
      findings: [again],
      preExisting: [0],
    });
    await recordAcceptedFindings(db, {
      itemId: "item-b",
      head: "c".repeat(40),
      pawsRoot: home,
      now: 2000,
    });
    await accept(db, home, {
      itemId: "item-b",
      head: "d".repeat(40),
      at: 300,
      findings: [again],
      preExisting: [0],
    });
    await recordAcceptedFindings(db, {
      itemId: "item-b",
      head: "d".repeat(40),
      pawsRoot: home,
      now: 3000,
    });
    const rows = await listReviewFindings(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      itemCount: 2,
      first: { itemId: "item-a", head: "a".repeat(40), at: 1000 },
      last: { itemId: "item-b", head: "d".repeat(40), at: 3000 },
    });
    expect(
      (await db.run((q) => reviewFindingItemsSteps(q, [rows[0]!.id])))
        .get(rows[0]!.id)!
        .map((entry) => entry.itemId),
    ).toEqual(["item-b", "item-a"]);
  } finally {
    await close();
  }
});

test("a finding a later accepted review of its path no longer reports is gone, and returns when seen again", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  try {
    await item(db, "item-a");
    await item(db, "item-b");
    await accept(db, home, {
      itemId: "item-a",
      head: "a".repeat(40),
      at: 100,
      findings: [STALE],
      preExisting: [0],
    });
    await recordAcceptedFindings(db, {
      itemId: "item-a",
      head: "a".repeat(40),
      pawsRoot: home,
      now: 1000,
    });
    await accept(db, home, { itemId: "item-b", head: "c".repeat(40), at: 200, findings: [] });
    await recordAcceptedFindings(db, {
      itemId: "item-b",
      head: "c".repeat(40),
      pawsRoot: home,
      now: 2000,
      changedPaths: ["src/other.ts"],
    });
    expect((await listReviewFindings(db))[0]!.status).toBe("open");
    await recordAcceptedFindings(db, {
      itemId: "item-b",
      head: "c".repeat(40),
      pawsRoot: home,
      now: 2500,
      changedPaths: ["src/legacy.ts"],
    });
    expect((await listReviewFindings(db))[0]).toMatchObject({
      status: "gone",
      statusBy: null,
      statusAt: 2500,
    });
    await accept(db, home, {
      itemId: "item-b",
      head: "d".repeat(40),
      at: 300,
      findings: [STALE],
      preExisting: [0],
    });
    await recordAcceptedFindings(db, {
      itemId: "item-b",
      head: "d".repeat(40),
      pawsRoot: home,
      now: 3000,
    });
    expect((await listReviewFindings(db))[0]).toMatchObject({
      status: "open",
      itemCount: 2,
    });
  } finally {
    await close();
  }
});

test("dismiss, reopen and filed set the status with who changed it and when", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  try {
    await item(db, "item-a");
    await accept(db, home, {
      itemId: "item-a",
      head: "a".repeat(40),
      at: 100,
      findings: [STALE],
      preExisting: [0],
    });
    await recordAcceptedFindings(db, {
      itemId: "item-a",
      head: "a".repeat(40),
      pawsRoot: home,
      now: 1000,
    });
    const [row] = await listReviewFindings(db);
    expect(
      await setReviewFindingStatus(db, {
        id: row!.id,
        status: "open",
        by: "Aisha",
        now: 1500,
      }),
    ).toBeNull();
    expect(
      await setReviewFindingStatus(db, {
        id: row!.id,
        status: "dismissed",
        reason: "Legacy module, removed next quarter.",
        by: "Aisha",
        now: 2000,
      }),
    ).toMatchObject({
      status: "dismissed",
      statusBy: "Aisha",
      statusAt: 2000,
      statusReason: "Legacy module, removed next quarter.",
    });
    expect(await listReviewFindings(db, { status: "open" })).toEqual([]);
    await recordAcceptedFindings(db, {
      itemId: "item-a",
      head: "a".repeat(40),
      pawsRoot: home,
      now: 2500,
    });
    expect((await listReviewFindings(db))[0]!.status).toBe("dismissed");
    expect(
      await setReviewFindingStatus(db, {
        id: row!.id,
        status: "open",
        by: "Ben",
        now: 3000,
      }),
    ).toMatchObject({
      status: "open",
      statusBy: "Ben",
      statusAt: 3000,
      statusReason: null,
    });
    const key = reviewFindingKey({
      repository: "Acme/Platform",
      location: "./src/legacy.ts:4:7",
      text: STALE.explanation.toUpperCase(),
    });
    expect(key).toBe(row!.key);
    expect(
      await markReviewFindingFiled(db, { key, issue: "PAS-900", by: "Ben", now: 4000 }),
    ).toMatchObject({
      status: "filed",
      filedIssue: "PAS-900",
      statusBy: "Ben",
      statusAt: 4000,
    });
    expect(
      await markReviewFindingFiled(db, {
        key: "missing",
        issue: "PAS-901",
        by: null,
        now: 4000,
      }),
    ).toBeNull();
  } finally {
    await close();
  }
});

test("the migration enqueues the backfill job only where Closeout accepted something", async () => {
  const { db, close } = await tempStore();
  try {
    expect(
      await db.run((q) =>
        q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.queue, "review-findings.backfill"))),
      ),
    ).toEqual([]);
  } finally {
    await close();
  }
});

test("finding report filters work by head alone and item", async () => {
  const { db, close } = await tempStore();
  try {
    for (const [id, head, at] of [
      ["item-a", "head-a", 10],
      ["item-b", "head-b", 20],
    ] as const) {
      await item(db, id);
      await recordReviewFindings(db, {
        itemId: id,
        repository: "acme/platform",
        head,
        seenAt: at,
        findings: [
          {
            severity: "P2",
            review: "security-review",
            location: `${id}.ts:1`,
            text: id,
            bugClass: "guard",
            why: "below failOn",
          },
        ],
        reviewed: [],
      });
    }
    expect((await listReviewFindings(db, { head: "head-a" })).map((f) => f.text)).toEqual([
      "item-a",
    ]);
    expect((await listReviewFindings(db, { itemId: "item-b" })).map((f) => f.text)).toEqual([
      "item-b",
    ]);
    expect(await listReviewFindings(db, { itemId: "item-a", head: "head-b" })).toEqual([]);
  } finally {
    await close();
  }
});

test("a review that fails with a P1 hands the agent its location and explanation", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  try {
    await item(db, "item-r");
    await accept(db, home, {
      itemId: "item-r",
      head: "d".repeat(40),
      at: 100,
      findings: [STALE, MINOR, BLOCKING],
      preExisting: [0],
      rejected: true,
    });
    const failed = await failedReviewFindings(db, "item-r", home);
    expect(reviewFindingGroups(failed)).toEqual([
      {
        reviewId: "independent-review",
        lines: [
          "P1 at src/legacy.ts:4: unchecked null: the handler reads the user before the check. (e) Pre-existing code the change did not edit: not required, does not block.",
          "P1 at src/new.ts:20: race: two writers commit the same row. (e)",
        ],
      },
    ]);
  } finally {
    await close();
  }
});

test("an accepted head hands the agent no failed findings", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  try {
    await item(db, "item-s");
    await accept(db, home, {
      itemId: "item-s",
      head: "e".repeat(40),
      at: 100,
      findings: [BLOCKING],
    });
    expect(await failedReviewFindings(db, "item-s", home)).toEqual([]);
  } finally {
    await close();
  }
});

test("finding lines cut each explanation at 1,000 characters and list at most 20", () => {
  const findings = Array.from({ length: 23 }, (_, index) => ({
    severity: "P1" as const,
    location: `src/a.ts:${index + 1}`,
    explanation: "x".repeat(1500),
    evidence: "e",
  }));
  const groups = reviewFindingGroups([{ itemId: "independent-review", findings }]);
  expect(groups).toHaveLength(1);
  expect(groups[0]!.lines).toHaveLength(21);
  expect(groups[0]!.lines[0]).toBe(`P1 at src/a.ts:1: ${"x".repeat(1000)}… (e)`);
  expect(groups[0]!.lines.at(-1)).toBe("3 more findings not shown.");
  const feedback = formatFixFeedback(
    {
      specVersion: "0.1",
      decision: "rejected",
      gate: "beforePR",
      base: BASE,
      head: "f".repeat(40),
      policy: { path: null, digest: DIGEST },
      items: [],
    } as unknown as Parameters<typeof formatFixFeedback>[0],
    [{ itemId: "independent-review", findings }],
  );
  expect(feedback.split("\n").filter((line) => line.startsWith("- review "))).toHaveLength(20);
  expect(feedback).toEndWith("- 3 more findings not shown.");
});
