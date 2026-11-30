import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { reviewFindingKey } from "../core";
import {
  acceptedImprovementsForFindings,
  claimImprovementDelivery,
  claimReviewFindingIssue,
  decideImprovement,
  getImprovement,
  listImprovementDeliveries,
  PG_MIGRATIONS_FOLDER,
  recordImprovementProposal,
  settleImprovementDelivery,
  type Db,
  type ImprovementSource,
} from "./index";
import { insertWorkItem, seed } from "../../test/pglite-fixtures";
import { rows, tempStore } from "../../test/pglite";

const REASON = "Daily findings are no longer filed from Improvements";
const MIGRATION = readFileSync(
  join(PG_MIGRATIONS_FOLDER, "0065_reject_daily_finding_improvements.sql"),
  "utf8",
);

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function store(): Promise<Db> {
  const opened = await tempStore();
  close = opened.close;
  await seed(opened.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: 0 }),
  );
  await insertWorkItem(opened.db, "A");
  return opened.db;
}

function finding(id: number) {
  return { repository: "o/r", location: "src/a.ts:3", text: `bug ${id}` };
}

async function daily(db: Db, id: number) {
  await seed(db, (q) =>
    q.orm.insert(q.t.reviewFinding).values({
      id,
      dedupeKey: reviewFindingKey(finding(id)),
      repository: "o/r",
      path: "src/a.ts",
      lines: "3",
      severity: "P2",
      review: "correctness",
      text: `bug ${id}`,
      bugClass: "logic",
      why: "pre-existing",
      firstItemId: "A",
      firstHead: "h",
      firstSeenAt: 0,
      lastItemId: "A",
      lastHead: "h",
      lastSeenAt: 0,
    }),
  );
  return await propose(db, { kind: "daily_finding", key: `o/r#${id}:digest` });
}

async function propose(db: Db, source: ImprovementSource) {
  const { improvementId } = await recordImprovementProposal(db, {
    workspaceId: "ws",
    repository: "o/r",
    source,
    proposal: {
      title: `Improve ${source.key}`,
      problem: "A problem.",
      proposedChange: "A change.",
      actionStep: "issue",
      verificationCriterion: "It holds.",
      evidence: [],
    },
    now: 1,
  });
  return improvementId;
}

async function accept(db: Db, id: string) {
  const result = await decideImprovement(db, {
    improvementId: id,
    expectedVersion: (await getImprovement(db, id))!.version,
    review: { kind: "accept", proposalVersion: 1, intent: { kind: "create" } },
    actor: "user-1",
    now: 5,
  });
  expect(result.ok).toBe(true);
}

async function settle(db: Db, id: string, outcome: "succeeded" | "unknown") {
  const [delivery] = await listImprovementDeliveries(db, id);
  await claimImprovementDelivery(db, { deliveryId: delivery!.id, owner: "w", now: 10, leaseMs: 1 });
  await settleImprovementDelivery(db, {
    deliveryId: delivery!.id,
    attempt: 1,
    owner: "w",
    outcome,
    ...(outcome === "succeeded"
      ? { remote: { id: "issue-1", identifier: "PAS-1", url: "https://linear.app/x" } }
      : { error: "Response lost" }),
    now: 11,
  });
}

function claim(db: Db, id: number) {
  return claimReviewFindingIssue(db, {
    key: String(id).padStart(64, "0"),
    finding: finding(id),
    itemId: null,
    by: "someone",
    now: 20,
  });
}

test("the migration rejects undelivered daily finding improvements and frees their findings", async () => {
  const db = await store();
  const accepted = await daily(db, 1);
  await accept(db, accepted);
  const uncertain = await daily(db, 2);
  await accept(db, uncertain);
  await settle(db, uncertain, "unknown");
  const delivered = await daily(db, 3);
  await accept(db, delivered);
  await settle(db, delivered, "succeeded");
  const draft = await daily(db, 4);
  const retro = await propose(db, { kind: "retro_item", key: "r1/item" });
  await accept(db, retro);
  const before = {
    delivered: await getImprovement(db, delivered),
    retro: await getImprovement(db, retro),
  };
  expect((await acceptedImprovementsForFindings(db, "ws", [1, 2, 3, 4])).length).toBe(3);
  expect(await claim(db, 1)).toBe(false);

  await rows(db, sql.raw(MIGRATION));

  for (const id of [accepted, uncertain, draft])
    expect(await getImprovement(db, id)).toMatchObject({
      reviewState: "rejected",
      reviewReason: REASON,
    });
  expect(await getImprovement(db, delivered)).toEqual(before.delivered);
  expect(await getImprovement(db, retro)).toEqual(before.retro);
  expect(
    (await acceptedImprovementsForFindings(db, "ws", [1, 2, 3, 4])).map((row) => row.id),
  ).toEqual([delivered]);
  expect(await claim(db, 1)).toBe(true);
  expect(await claim(db, 2)).toBe(true);
  expect(await claim(db, 4)).toBe(true);
});
