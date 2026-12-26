import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { recordConfirmedRemoteMerge, type Db } from "../src/db";
import { createFakeRunnerReleases } from "../packages/plugin-github/src/github";
import { blockingIssuesSteps, itemReadiness } from "../src/intake";
import {
  createFakeIssueProvider,
  fakeIssueProviderDefinition,
  type IssueDependency,
} from "../src/plugins";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSources } from "./wire-sources";

const MERGE = "a".repeat(40);
let store: { db: Db; close(): Promise<void> };
let stop = async () => {};

beforeEach(async () => {
  store = await tempStore();
});

afterEach(async () => {
  await stop();
  await store.close();
});

async function waiting(labels: readonly string[]) {
  const { db } = store;
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "One", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "member",
        linearUserId: "linear-member",
        name: "Member",
        email: "member@example.test",
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "member",
        role: "admin",
        source: "manual",
        active: 1,
        checkedAt: Date.now(),
        revokedAt: null,
      }),
  );
  const provider = createFakeIssueProvider({ instance: "fake" });
  const releases = createFakeRunnerReleases();
  const deploys = new Set<string>();
  const { intake, blockerHolds } = await wireSources(db, {
    issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
    releases: releases.lookup,
    deployed: async (sha) => deploys.has(sha),
  });
  stop = () => intake.stop();
  provider.users.set("actor", { id: "actor", name: "Member", email: "member@example.test" });
  const send = async (event: Parameters<typeof provider.record>[0]) => {
    provider.record(event);
    await intake.pollOnce("fake");
    await intake.drain();
  };
  const start = async (externalId: string) => {
    provider.addIssue({ externalId, key: externalId.toUpperCase(), title: externalId });
    await send({ externalId, event: "start_requested", actorId: "actor" });
    const rows = await db.run((q) =>
      q.all(
        q.orm
          .select({ id: q.t.workItem.id })
          .from(q.t.workItem)
          .where(eq(q.t.workItem.issueExternalId, externalId)),
      ),
    );
    if (rows.length !== 1) throw new Error(`Expected work for ${externalId}.`);
    return rows[0]!.id;
  };
  const blocker = await start("first");
  const blockedBy = (dependency: Exclude<IssueDependency, string> | null) =>
    provider.blockers.set("second", dependency ? [dependency] : []);
  blockedBy({ externalId: "first", labels });
  const item = await start("second");
  return {
    blockerHolds,
    blockedBy,
    deploys,
    releases,
    hold: () => itemReadiness(db, item, "start"),
    reasons: () => db.run((q) => blockingIssuesSteps(q, item)),
    merge: async () => {
      await recordConfirmedRemoteMerge(db, {
        itemId: blocker,
        repositoryOwner: "acme",
        repositoryName: "web",
        pullNumber: 7,
        pullUrl: "https://github.com/acme/web/pull/7",
        mergeSha: MERGE,
        confirmedAt: Date.now(),
      });
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, blocker)),
      );
    },
    closeBlocker: async (
      outcome: "completed" | "cancelled" | "withdrawn",
      now: readonly string[] = labels,
    ) => {
      blockedBy(
        outcome === "completed" ? { externalId: "first", labels: now, closed: true } : null,
      );
      await send({ externalId: "first", event: "issue_closed", outcome });
    },
  };
}

function runnerOn(runnerVersion: string) {
  const at = Date.now();
  return seed(
    store.db,
    (q) =>
      q.orm
        .insert(q.t.runner)
        .values({
          isolation: "issue_vm",
          ...{ id: "runner", workspaceId: "workspace", ownerUserId: "member", name: "r" },
          ...{ status: "active", createdAt: at, lastSeenAt: at },
        })
        .onConflictDoNothing(),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "runner", runnerVersion, reportedAt: at })
        .onConflictDoUpdate({ target: q.t.runnerHostStatus.runnerId, set: { runnerVersion } }),
  );
}

test("a blocker labelled needs deploy holds its dependent until the running Paws has its merge", async () => {
  const f = await waiting(["Needs Deploy"]);
  expect(await f.hold()).toBe("blocked");
  expect(await f.reasons()).toEqual(["FIRST"]);

  await f.merge();
  await f.closeBlocker("completed");
  await f.blockerHolds.check();
  expect(await f.hold()).toBe("blocked");
  expect(await f.reasons()).toEqual(["waiting for the FIRST fix to be deployed"]);

  f.deploys.add(MERGE);
  await f.blockerHolds.check();
  expect(await f.hold()).toBeNull();
});

test("a blocker labelled needs runner release waits for a release and a runner that has it", async () => {
  const f = await waiting(["needs runner release"]);
  await f.merge();
  await f.closeBlocker("completed");
  await f.blockerHolds.check();
  expect(f.releases.calls).toEqual([{ repository: "acme/web", mergeSha: MERGE }]);
  expect(await f.reasons()).toEqual(["waiting for a runner release with FIRST"]);

  f.releases.releases.set(MERGE, "v9.9.9");
  await f.blockerHolds.check();
  expect(await f.hold()).toBe("blocked");
  await f.blockerHolds.check();
  expect(f.releases.calls).toHaveLength(2);

  await runnerOn("9.9.8");
  expect(await f.hold()).toBe("blocked");
  await runnerOn("9.9.9");
  expect(await f.hold()).toBeNull();
});

test("a label given to the blocker after its dependent was delegated still holds it", async () => {
  const f = await waiting([]);
  await f.merge();
  expect(await f.hold()).toBeNull();
  await f.closeBlocker("completed", ["needs deploy"]);
  expect(await f.hold()).toBe("blocked");
});

test("removing the label releases the dependent of a closed blocker", async () => {
  const f = await waiting(["needs deploy"]);
  await f.closeBlocker("completed");
  await f.blockerHolds.check();
  expect(await f.hold()).toBe("blocked");
  f.blockedBy({ externalId: "first", labels: [], closed: true });
  await f.blockerHolds.check();
  expect(await f.hold()).toBeNull();
});

test("a cancelled blocker holds nothing, whatever its label", async () => {
  const f = await waiting(["needs deploy"]);
  await f.closeBlocker("cancelled");
  expect(await f.hold()).toBeNull();
});

test("a blocker taken back from Paws is still open, so its dependent keeps waiting", async () => {
  const f = await waiting([]);
  expect(await f.hold()).toBe("blocked");
  await f.closeBlocker("withdrawn");
  expect(await f.hold()).toBe("blocked");
});

test("a closed blocker without such a label is no blocker", async () => {
  const f = await waiting(["bug"]);
  expect(await f.hold()).toBe("blocked");
  await f.closeBlocker("completed");
  expect(await f.hold()).toBeNull();
});
