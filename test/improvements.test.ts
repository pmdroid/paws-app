import { afterEach, describe, expect, test } from "bun:test";
import {
  beginRetroCollection,
  claimImprovementDelivery,
  createRetro,
  decideImprovement,
  getImprovement,
  listImprovementDeliveries,
  recordImprovementProposal,
  recordRetroEvidence,
  saveRetroSettingsRevision,
  settleImprovementDelivery,
  type Db,
} from "../src/db";
import {
  inboxCounts,
  createFakeIssueLookup,
  decideInboxItem,
  improvementDetail,
  listInboxItemsSteps,
  type ImprovementAccess,
} from "../src/improvements";
import { tempStore } from "./pglite";

const REPO = "acme/app";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function seed() {
  const { db, close } = await tempStore();
  closers.push(close);
  await db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
    ),
  );
  return db;
}

const listInboxItems = (db: Db, access: ImprovementAccess) =>
  db.run((q) => listInboxItemsSteps(q, access));

describe("retro improvements share one inbox", () => {
  test("a second retro improvement reuses the known issue and keeps its own evidence", async () => {
    const db = await seed();
    const { revision } = await saveRetroSettingsRevision(db, {
      workspaceId: "ws",
      prompt: "Review {{digest}}",
      agentProfile: {},
      repositories: [REPO],
      outputLimits: {},
      executionLimits: {},
      schedule: {},
      createdBy: "ada",
      now: 1,
    });
    await createRetro(db, {
      id: "r1",
      workspaceId: "ws",
      windowStart: 0,
      windowEnd: 10,
      origin: "manual",
      settingsRevision: revision,
      now: 1,
    });
    await beginRetroCollection(db, { retroId: "r1", now: 2 });
    await recordRetroEvidence(db, "r1", [
      {
        evidenceId: "e1",
        repository: REPO,
        sourceKind: "linear_question",
        sourceRef: "question:1",
        occurredAt: 1,
        excerpt: "Same repair",
      },
      {
        evidenceId: "e2",
        repository: REPO,
        sourceKind: "linear_question",
        sourceRef: "question:2",
        occurredAt: 2,
        excerpt: "Same push",
      },
    ]);
    const propose = (key: string, evidence: string, verificationCriterion: string) =>
      recordImprovementProposal(db, {
        workspaceId: "ws",
        repository: REPO,
        source: { kind: "retro_item", key },
        proposal: {
          title: key,
          problem: "Repeated repair",
          proposedChange: "Durable recovery",
          actionStep: "issue",
          verificationCriterion,
          evidence: [evidence],
        },
        now: 7,
      });
    const linked = await propose("r1/git", "retro:r1:e1", "No repair questions");
    const pending = await propose("r1/push", "retro:r1:e2", "");
    await decideImprovement(db, {
      improvementId: linked.improvementId,
      expectedVersion: 1,
      review: { kind: "accept", proposalVersion: 1, intent: { kind: "link", issueId: "issue-20" } },
      actor: "ada",
      now: 8,
    });
    const delivery = (await listImprovementDeliveries(db, linked.improvementId))[0]!;
    await claimImprovementDelivery(db, {
      deliveryId: delivery.id,
      owner: "w",
      now: 9,
      leaseMs: 100,
    });
    await settleImprovementDelivery(db, {
      deliveryId: delivery.id,
      attempt: 1,
      owner: "w",
      outcome: "succeeded",
      remote: { id: "issue-20", identifier: "PAS-20" },
      now: 10,
    });
    const items = await listInboxItems(db, { workspaceId: "ws" });
    const linkedItem = items.find((i) => i.improvement.id === linked.improvementId)!;
    expect(linkedItem.proposal.evidence).toEqual(["retro:r1:e1"]);
    expect(linkedItem.criterion).toBe("No repair questions");
    expect(linkedItem.lifecycle).toBe("linked");
    const reviewer = { workspaceId: "ws", userId: "ada", role: "admin" as const, teamIds: [] };
    const open = items.find((i) => i.lifecycle === "needs_review")!;
    expect(open.improvement.id).toBe(pending.improvementId);
    const detail = (await improvementDetail(db, reviewer, open.improvement.id))!;
    expect(detail.evidence.map((e) => e.ref)).toEqual(["retro:r1:e2"]);
    expect(detail.proposals).toHaveLength(1);
    expect(detail.candidates).toEqual([
      {
        issue: expect.objectContaining({ id: "issue-20", identifier: "PAS-20" }),
        improvements: [linked.improvementId],
      },
    ]);
    await db.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.workspaceRepository)
          .values({ workspaceId: "ws", repository: REPO, teamId: "team" }),
      ),
    );
    const lookup = createFakeIssueLookup([
      { id: "issue-20", identifier: "PAS-20", url: null, teamId: "team", state: "closed" },
    ]).lookup;
    const link = (allowClosed: boolean) =>
      decideInboxItem(db, {
        reviewer,
        improvementId: open.improvement.id,
        expectedVersion: open.improvement.version,
        request: {
          kind: "accept",
          proposalVersion: open.proposal.version,
          verificationCriterion: "No repeats",
          intent: { kind: "link", issue: "PAS-20", allowClosed },
        },
        lookup,
        now: () => 11,
      });
    expect(await link(false)).toMatchObject({ status: "conflict", reason: "issue_closed" });
    expect(await link(true)).toMatchObject({ status: "decided" });
    expect((await getImprovement(db, linked.improvementId))!.issue!.id).toBe("issue-20");
    expect(await listInboxItems(db, { workspaceId: "ws", repositories: ["acme/other"] })).toEqual(
      [],
    );
    expect(inboxCounts(items)).toMatchObject({ daily: 0, weekly: 2, missingCriterion: 1 });
  });
});
