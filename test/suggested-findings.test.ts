import { expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import {
  getSuggestionTurnSteps,
  suggestedFindings,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  recordPullComment,
  type Db,
} from "../src/db";
import { eq } from "drizzle-orm";
import {
  openFindingsSection,
  parseFindingDecisions,
  recordAgentFindingDecisions,
  startSuggestionTurn,
  handSuggestions,
  withDecisions,
  type OpenFinding,
} from "../src/loop";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const HOUR = 3_600_000;
const closers = new Map<Db, () => Promise<void>>();

function closeStore(db: Db): Promise<void> {
  return closers.get(db)!();
}

function toMergeQueue(db: Db, id: string, awakeMs?: number): Promise<void> {
  return seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ state: "merge_queue", awakeMs })
      .where(eq(q.t.workItem.id, id)),
  );
}

async function mergeQueueItem(id: string, awakeMs = 0) {
  const { db, close } = await tempStore();
  closers.set(db, close);
  await insertQueuedItem(db, { id, sessionKey: `session-${id}`, now: 1, maxAwakeMs: 2 * HOUR });
  await toMergeQueue(db, id, awakeMs);
  return db;
}

async function resumeJobs(db: Db, itemId: string) {
  return (await listJobs(db)).filter(
    (job) =>
      job.queue === JOB_KIND.resume &&
      (job.payload as { itemId?: string }).itemId === itemId &&
      job.status === "pending",
  );
}

function startTurn(db: Db, input: Parameters<typeof startSuggestionTurn>[1]) {
  return startSuggestionTurn(db, input);
}

test("own_turn starts exactly one suggestion restart from merge_queue, and none for a second head", async () => {
  const db = await mergeQueueItem("acme-1");
  try {
    expect(
      await startTurn(db, { itemId: "acme-1", head: "a".repeat(40), suggestions: 1, now: 5 }),
    ).toBe("started");
    expect((await getWorkItem(db, "acme-1"))?.state).toBe("queued");
    expect((await resumeJobs(db, "acme-1")).map((job) => job.jobKey)).toEqual([
      "suggested-findings:acme-1",
    ]);
    await toMergeQueue(db, "acme-1");
    expect(
      await startTurn(db, { itemId: "acme-1", head: "b".repeat(40), suggestions: 2, now: 9 }),
    ).toBe("none");
    expect(await db.run((q) => getSuggestionTurnSteps(q, "acme-1"))).toMatchObject({
      outcome: "started",
      head: "a".repeat(40),
    });
  } finally {
    await closeStore(db);
  }
});

test("own_turn starts nothing without suggestions or when another restart is already coming", async () => {
  const db = await mergeQueueItem("acme-2");
  try {
    expect(
      await startTurn(db, { itemId: "acme-2", head: "a".repeat(40), suggestions: 0, now: 5 }),
    ).toBe("none");
    expect(await db.run((q) => getSuggestionTurnSteps(q, "acme-2"))).toBeNull();
    await recordPullComment(db, {
      itemId: "acme-2",
      pullNumber: 7,
      commentId: 11,
      source: "conversation",
      reviewId: null,
      author: "octocat",
      body: "Please rename this.",
      path: null,
      line: null,
      receivedAt: 4,
    });
    expect(
      await startTurn(db, { itemId: "acme-2", head: "a".repeat(40), suggestions: 1, now: 5 }),
    ).toBe("skipped");
    expect((await getWorkItem(db, "acme-2"))?.state).toBe("merge_queue");
    expect(await resumeJobs(db, "acme-2")).toEqual([]);
  } finally {
    await closeStore(db);
  }
});

test("own_turn skips the suggestion restart under 45 minutes of awake budget and records why", async () => {
  const db = await mergeQueueItem("acme-3", 2 * HOUR - 44 * 60_000);
  try {
    expect(
      await startTurn(db, { itemId: "acme-3", head: "a".repeat(40), suggestions: 1, now: 5 }),
    ).toBe("skipped");
    expect((await getWorkItem(db, "acme-3"))?.state).toBe("merge_queue");
    expect(await db.run((q) => getSuggestionTurnSteps(q, "acme-3"))).toMatchObject({
      outcome: "skipped",
      reason: expect.stringContaining("44 minutes of the awake budget remain, under 45"),
    });
  } finally {
    await closeStore(db);
  }
});

test("decisions are read only from the Finding decisions lines of handed ids", () => {
  const handed = new Set(["F1a2b3c", "F4d5e6f"]);
  expect(
    parseFindingDecisions(
      [
        "I looked at both.",
        "F4d5e6f fixed: before the section, so ignored",
        "",
        "**Finding decisions**",
        "- **F1a2b3c** fixed: kept the grant's resource",
        "F4d5e6f declined: needs a schema change",
        "F999999 declined: not handed",
        "",
        "F1a2b3c is fine, I think",
        "F4d5e6f fixed: after the section, so ignored",
      ].join("\n"),
      handed,
    ),
  ).toEqual(
    new Map([
      ["F1a2b3c", { decision: "fixed", reason: "kept the grant's resource" }],
      ["F4d5e6f", { decision: "declined", reason: "needs a schema change" }],
    ]),
  );
});

test("each open finding line ends with its decision", () => {
  const finding: OpenFinding = {
    reviewId: "independent-review",
    severity: "P2",
    location: "src/grant.ts:40",
    explanation: "Swaps the stored resource.",
    why: "below failOn",
  };
  const section = openFindingsSection({
    findings: [
      {
        ...finding,
        decision: { decision: "declined", reason: "needs a schema change", head: null },
      },
      {
        ...finding,
        location: "src/meta.ts:9",
        decision: { decision: "fixed", reason: "guarded", head: "abc1234def" },
      },
    ],
    risk: null,
    link: null,
  });
  expect(section).toContain(
    "- P2 `src/grant.ts:40` Swaps the stored resource. (independent-review, below failOn; declined: needs a schema change)",
  );
  expect(section).toContain(
    "(independent-review, below failOn; fixed in abc1234, pending verification)",
  );
});

const GRANT: OpenFinding = {
  reviewId: "independent-review",
  severity: "P2",
  location: "src/grant.ts:40",
  explanation: "Swaps the stored resource.",
  why: "below failOn",
};
const META: OpenFinding = {
  ...GRANT,
  location: "src/meta.ts:9",
  explanation: "Rewrites the path.",
};

async function handedItem(id: string) {
  const db = await mergeQueueItem(id);
  await handSuggestions(db, id, [GRANT, META], 5);
  const idAt = async (location: string) =>
    (await suggestedFindings(db, id)).find((record) => record.location === location)!.findingId;
  const grant = await idAt(GRANT.location);
  const meta = await idAt(META.location);
  return { db, grant, meta };
}

test("a fixed claim stays listed, pending verification, when the next review omits it", async () => {
  const { db, grant, meta } = await handedItem("acme-4");
  try {
    await recordAgentFindingDecisions(
      db,
      "acme-4",
      `Finding decisions\n${grant} declined: needs a schema change\n${meta} fixed: kept the location`,
      "c".repeat(40),
      9,
    );
    const open = withDecisions([], await suggestedFindings(db, "acme-4"));
    expect(open).toHaveLength(2);
    expect(open).toContainEqual(
      expect.objectContaining({
        location: "src/grant.ts:40",
        decision: { decision: "declined", reason: "needs a schema change", head: "c".repeat(40) },
      }),
    );
    expect(open).toContainEqual(
      expect.objectContaining({
        location: "src/meta.ts:9",
        decision: { decision: "fixed", reason: "kept the location", head: "c".repeat(40) },
      }),
    );
    const section = openFindingsSection({ findings: open, risk: null, link: null });
    expect(section).toContain(
      "(independent-review, below failOn; fixed in ccccccc, pending verification)",
    );
    const reported = withDecisions([GRANT, META], await suggestedFindings(db, "acme-4"));
    expect(reported.map((finding) => finding.decision?.decision)).toEqual(["declined", "fixed"]);
  } finally {
    await closeStore(db);
  }
});

test("a fixed claim without a commit Paws confirmed, or in prose only, records nothing", async () => {
  const { db, grant, meta } = await handedItem("acme-5");
  try {
    expect(
      await recordAgentFindingDecisions(db, "acme-5", `${grant} fixed: kept the resource`, null, 9),
    ).toBe(0);
    expect(
      await recordAgentFindingDecisions(
        db,
        "acme-5",
        `I fixed ${meta} and ${grant}, both are fine now.`,
        "c".repeat(40),
        9,
      ),
    ).toBe(0);
    expect(
      (await suggestedFindings(db, "acme-5")).every((record) => record.decision === null),
    ).toBe(true);
    expect(withDecisions([GRANT, META], await suggestedFindings(db, "acme-5"))).toEqual([
      GRANT,
      META,
    ]);
  } finally {
    await closeStore(db);
  }
});

test("quoted or unsectioned decision lines record nothing", () => {
  const handed = new Set(["F1a2b3c"]);
  expect(parseFindingDecisions("> F1a2b3c declined: needs a schema change", handed).size).toBe(0);
  expect(parseFindingDecisions("F1a2b3c declined: needs a schema change", handed).size).toBe(0);
  expect(
    parseFindingDecisions("Finding decisions\n> F1a2b3c declined: needs a schema change", handed)
      .size,
  ).toBe(0);
});

test("a decision belongs to its finding id, not to another finding at the same location", async () => {
  const { db, grant } = await handedItem("acme-6");
  try {
    await recordAgentFindingDecisions(
      db,
      "acme-6",
      `Finding decisions\n${grant} declined: needs a schema change`,
      null,
      9,
    );
    const other: OpenFinding = { ...GRANT, explanation: "Drops the refresh token." };
    const open = withDecisions([other], await suggestedFindings(db, "acme-6"));
    expect(open[0]).toEqual(other);
    expect(open[1]).toMatchObject({
      location: GRANT.location,
      explanation: GRANT.explanation,
      decision: { decision: "declined", reason: "needs a schema change" },
    });
  } finally {
    await closeStore(db);
  }
});

test("a declined finding keeps its line and reason when the next review omits it", async () => {
  const { db, grant } = await handedItem("acme-7");
  try {
    await recordAgentFindingDecisions(
      db,
      "acme-7",
      `Finding decisions\n${grant} declined: needs a schema change`,
      null,
      9,
    );
    const section = openFindingsSection({
      findings: withDecisions([], await suggestedFindings(db, "acme-7")),
      risk: null,
      link: null,
    });
    expect(section).toContain(
      "`src/grant.ts:40` Swaps the stored resource. (independent-review, below failOn; declined: needs a schema change)",
    );
  } finally {
    await closeStore(db);
  }
});
