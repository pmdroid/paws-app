import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createLiveStatusProvider } from "../src/dashboard";
import {
  insertLinkAsk,
  insertQueuedItem,
  recordLinkAskDecision,
  saveCandidateRiskSteps,
  saveCheckpoint,
} from "../src/db";
import { RiskDisplayReader, riskApprovalFor } from "../src/loop";
import { tempStore } from "./pglite";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(publicUrl: string | null = "https://paws.example") {
  const { db, close } = await tempStore();
  cleanup.push(close);
  const now = 1_700_000_000_000;
  const item = await insertQueuedItem(db, { id: "risk-item", sessionKey: "risk-session", now });
  await db.run((q) =>
    saveCandidateRiskSteps(q, {
      itemId: item.id,
      head: "head",
      base: "base",
      tier: "high",
      paths: ["AGENTS.md"],
      changedPaths: ["AGENTS.md"],
      classifiedAt: now,
    }),
  );
  const reader = new RiskDisplayReader({ store: db, publicUrl, journal: () => {} });
  const provider = createLiveStatusProvider(db, {
    env: {},
    riskApproval: async (id) => reader.read(id),
  });
  const shown = async () => (await provider.issue(item.id))?.risk;
  return { db, item, reader, shown };
}

async function approve({ db, item }: Awaited<ReturnType<typeof fixture>>, head: string) {
  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.question).values({
        id: "q-risk",
        itemId: item.id,
        sessionId: "risk-session",
        kind: "link",
        body: "Risk",
        status: "open",
        createdAt: 1,
      }),
    ),
  );
  await insertLinkAsk(db, {
    questionId: "q-risk",
    itemId: item.id,
    kind: "risk",
    headCommit: head,
    link: "https://paws.example/risk",
    title: "Risk",
    detail: "Approve",
    answerers: ["person"],
    createdAt: 1,
  });
  await recordLinkAskDecision(db, "q-risk", {
    decision: "approve",
    note: null,
    decidedBy: "person",
    now: 2,
  });
}

test("the item page says that a person has to approve, and then who did", async () => {
  const f = await fixture();
  expect((await f.shown())?.approval).toBe("Manual approval required");
  await approve(f, "head");
  expect((await f.shown())?.approval).toBe("Approved: a person approved this commit");
});

test("an approval that the gate carried over is shown, and never lets anything through by itself", async () => {
  const f = await fixture();
  await approve(f, "earlier-head");
  expect((await f.shown())?.approval).toBe("Manual approval required");
  const gate = (same: boolean) =>
    riskApprovalFor(f.db, {
      onHumanApproval: (approval) => f.reader.remember(f.item.id, "head", approval),
      itemId: f.item.id,
      head: "head",
      publicUrl: "https://paws.example",
      samePatch: async () => same,
    });
  expect(await gate(true)).toBe("approved");
  expect((await f.shown())?.approval).toBe("Approved: an earlier human approval carries over");
  expect(await gate(false)).toBe("missing");
});

test("an approval in a check is shown for its commit only", async () => {
  const f = await fixture();
  f.reader.remember(f.item.id, "head", { head: "earlier-head", kind: "check" });
  expect((await f.shown())?.approval).toBe("Approved: a person approved these files in a check");
  f.reader.remember(f.item.id, "head");
  expect((await f.shown())?.approval).toBe("Manual approval required");
});

test("the page follows the rebased commit while the checkpoint still names the old one", async () => {
  const f = await fixture();
  await saveCheckpoint(f.db, f.item.id, {
    phase: "merge_queue",
    wipCommit: "head",
    baseSha: "base",
  });
  f.reader.remember(f.item.id, "rebased-head");
  expect(await f.shown()).toMatchObject({
    head: "rebased-head",
    approval: "Manual approval required",
  });
});

test("a corrupt classified-risk row does not fail the item page", async () => {
  const f = await fixture();
  await f.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.candidateRisk)
        .set({ paths: "{" })
        .where(eq(q.t.candidateRisk.itemId, f.item.id)),
    ),
  );
  expect((await f.shown())?.approval).toBe("Manual approval required");
});

test("with the risk gate off, the page doesn't ask for an approval", async () => {
  const f = await fixture(null);
  expect((await f.shown())?.approval).toBe("Risk gate is off: approval is not required");
});
