import { describe, expect, test } from "bun:test";
import {
  beginRetroCollection,
  claimImprovementDelivery,
  createRetro,
  decideImprovement,
  getImprovement,
  insertQueuedItem,
  listImprovementDeliveries,
  listReviewFindings,
  recordImprovementProposal,
  recordRetroEvidence,
  recordReviewFindings,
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
import { recordDaily } from "./improvement-fixtures";
import { tempStore } from "./pglite";

const REPO = "acme/app";
const SHARED = { title: "Shared fix", summary: "Summary", scope: "src" };

async function seed() {
  const db = (await tempStore()).db;
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
    );
    yield* q.exec(
      q.orm.insert(q.t.linearSession).values({
        sessionId: "session",
        organizationId: "org",
        oauthClientId: "fixture",
        appUserId: "app",
        teamId: "team",
        installationObservedAt: 1,
        createdAt: 0,
      }),
    );
  });
  await insertQueuedItem(db, { id: "item", sessionKey: "session", title: "Task", now: 1 });
  await recordReviewFindings(db, {
    itemId: "item",
    repository: REPO,
    head: "a".repeat(40),
    seenAt: 1000,
    reviewed: [],
    findings: ["src/a.ts:1", "src/b.ts:2", "src/c.ts:3", "src/d.ts:4"].map((location) => ({
      review: "independent",
      severity: "P2" as const,
      location,
      text: `Problem at ${location}`,
      bugClass: "timing",
      why: "pre-existing" as const,
    })),
  });
  const findings = (await listReviewFindings(db)).sort((a, b) => a.id - b.id);
  return { db, f: findings };
}

const listInboxItems = (db: Db, access: ImprovementAccess) =>
  db.run((q) => listInboxItemsSteps(q, access));
describe("daily finding sources", () => {
  test("permission loss hides items before counts", async () => {
    const { db, f } = await seed();
    await recordDaily(db, [f[0]!, f[1]!], 1, SHARED);
    for (const x of f.slice(2)) await recordDaily(db, [x], 1);
    expect(await listInboxItems(db, { workspaceId: "ws", sessionIds: ["session"] })).toHaveLength(
      3,
    );
    expect(await listInboxItems(db, { workspaceId: "ws", sessionIds: ["other"] })).toEqual([]);
    expect(await listInboxItems(db, { workspaceId: "ws", repositories: ["acme/other"] })).toEqual(
      [],
    );
    expect(inboxCounts(await listInboxItems(db, { workspaceId: "other" })).total).toBe(0);
  });
});

describe("daily findings and retros share one inbox", () => {
  test("both sources reuse one known issue and keep separate evidence", async () => {
    const { db, f } = await seed();
    const dailyId = await recordDaily(db, [f[0]!], 6, SHARED);
    for (const x of f.slice(1)) await recordDaily(db, [x], 6);
    await decideImprovement(db, {
      improvementId: dailyId,
      expectedVersion: 1,
      review: { kind: "accept", proposalVersion: 1, intent: { kind: "link", issueId: "issue-20" } },
      actor: "ada",
      now: 7,
    });
    const dailyDelivery = (await listImprovementDeliveries(db, dailyId))[0]!;
    await claimImprovementDelivery(db, {
      deliveryId: dailyDelivery.id,
      owner: "w",
      now: 8,
      leaseMs: 100,
    });
    await settleImprovementDelivery(db, {
      deliveryId: dailyDelivery.id,
      attempt: 1,
      owner: "w",
      outcome: "succeeded",
      remote: { id: "issue-20", identifier: "PAS-20" },
      now: 9,
    });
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
    ]);
    const retro = await recordImprovementProposal(db, {
      workspaceId: "ws",
      repository: REPO,
      source: { kind: "retro_item", key: "r1/git" },
      proposal: {
        title: "Git recovery",
        problem: "Repeated repair",
        proposedChange: "Durable recovery",
        actionStep: "issue",
        verificationCriterion: "No repair questions",
        evidence: ["retro:r1:e1"],
      },
      now: 7,
    });
    await decideImprovement(db, {
      improvementId: retro.improvementId,
      expectedVersion: 1,
      review: { kind: "accept", proposalVersion: 1, intent: { kind: "link", issueId: "issue-20" } },
      actor: "ada",
      now: 8,
    });
    const delivery = (await listImprovementDeliveries(db, retro.improvementId))[0]!;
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
    const retroItem = items.find((i) => i.sourceKind === "retro_item")!;
    expect(retroItem.proposal.evidence).toEqual(["retro:r1:e1"]);
    expect(retroItem.criterion).toBe("No repair questions");
    const reviewer = { workspaceId: "ws", userId: "ada", role: "admin" as const, teamIds: [] };
    const open = items.find((i) => i.lifecycle === "needs_review")!;
    const detail = (await improvementDetail(db, reviewer, open.improvement.id))!;
    expect(detail.candidates.flatMap((c) => c.improvements)).toHaveLength(2);
    expect(detail.candidates).toEqual([
      {
        issue: expect.objectContaining({ id: "issue-20", identifier: "PAS-20" }),
        improvements: expect.arrayContaining([dailyId, retroItem.improvement.id]),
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
    expect((await getImprovement(db, retroItem.improvement.id))!.issue!.id).toBe("issue-20");
    expect(await listInboxItems(db, { workspaceId: "ws", repositories: ["acme/other"] })).toEqual(
      [],
    );
    expect(inboxCounts(items)).toMatchObject({ daily: 4, weekly: 1, missingCriterion: 3 });
  });
});
