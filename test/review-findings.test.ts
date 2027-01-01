import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { PAWS_CLOSEOUT_NAME, PAWS_CLOSEOUT_VERSION } from "../src/closeout-spec/evaluate";
import {
  bindWorkItemRepository,
  finishCloseoutProgress,
  insertQueuedItem,
  upsertCloseoutStep,
  type Db,
} from "../src/db";
import { acceptedReviewEvent } from "../src/loop/review-findings";
import { formatFixFeedback } from "../src/closeout";
import { failedReviewFindings, reviewFindingGroups } from "../src/loop";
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
      cause: "result",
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
