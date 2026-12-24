import { afterEach, beforeEach, expect, test } from "bun:test";
import { mergeLaneKey } from "../src/config";
import { FakeClock } from "../src/core";
import {
  delegatedLinearUserId,
  getWorkItem,
  getWorkItemProjectIdSteps,
  getWorkItemRepository,
  itemOwnerUserIdSteps,
  JobLoop,
  OutboxDispatcher,
  refreshRepositoryCatalog,
  type Db,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import {
  createFakeIssueProvider,
  fakeIssueProviderDefinition,
  type FakeIssueProvider,
} from "../src/plugins";
import { findOpenQuestion } from "../src/questions";
import { projectLeadId } from "../src/scheduler";
import { tempHome } from "./helpers";
import { workspaceAdmission, workspaceDispatchPg } from "./fake-workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSources } from "./wire-sources";

let store: { db: Db; close(): Promise<void> };
let provider: FakeIssueProvider;
let stops: (() => Promise<void>)[];

beforeEach(async () => {
  store = await tempStore();
  provider = createFakeIssueProvider({ instance: "fake" });
  stops = [];
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
  );
  for (const id of ["member", "lead"]) {
    await seed(store.db, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id,
        linearUserId: `linear-${id}`,
        name: id,
        email: `${id}@example.test`,
      }),
    );
    await seed(store.db, (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: id,
        role: "member",
        source: "manual",
        active: 1,
        checkedAt: 1,
      }),
    );
    provider.users.set(`actor-${id}`, {
      id: `actor-${id}`,
      name: id,
      email: `${id}@example.test`,
    });
  }
  await refreshRepositoryCatalog(store.db, async () =>
    ["one", "two", "three"].map((repo) => ({
      owner: "acme",
      repo,
      remoteUrl: `/synthetic-paws-remotes/${repo}.git`,
      defaultBranch: "main",
    })),
  );
});

afterEach(async () => {
  for (const stop of stops) await stop();
  await store.close();
});

async function start(issue: Partial<Parameters<FakeIssueProvider["addIssue"]>[0]>) {
  const { intake } = await wireSources(store.db, {
    issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
  });
  stops.push(() => intake.stop());
  provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it", ...issue });
  provider.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-member" });
  await intake.pollOnce("fake");
  await intake.drain();
  const row = await store.db.run((q) =>
    q.one(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
  );
  if (!row) throw new Error("Expected started work.");
  return row.id;
}

/** Runs the item's first job up to its agent, and returns the repository it got. */
async function chosen(itemId: string): Promise<string | null> {
  const clock = new FakeClock(Date.now() + 1_000);
  const jobs = new JobLoop(store.db, clock);
  attachOrchestrator({
    store: store.db,
    admission: workspaceAdmission(store.db),
    jobs,
    outbox: new OutboxDispatcher(store.db, clock),
    pawsRoot: tempHome(),
    clock,
    repositories: [],
    launch: () => {
      throw new Error("Fixture stops before agent launch");
    },
  });
  expect(await workspaceDispatchPg(store.db, { now: clock.now() })).toEqual([itemId]);
  await jobs.tick();
  const repository = await getWorkItemRepository(store.db, itemId);
  return repository && `${repository.owner}/${repository.repo}`;
}

test("a label on the issue picks the repository", async () => {
  expect(await chosen(await start({ labels: ["bug", "Acme/Two"] }))).toBe("acme/two");
});

test("the last mention in the issue text wins over a label", async () => {
  const description = "First [repo=acme/one], no: [repo=acme/three].";
  expect(await chosen(await start({ description, labels: ["acme/two"] }))).toBe("acme/three");
});

test("the only repository linked to the issue's team is used", async () => {
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: "workspace", repository: "Acme/Two", teamId: "team-1" }),
  );
  const team = { id: "team-1", name: "Core" };
  expect(await chosen(await start({ team, labels: ["acme/one"] }))).toBe("acme/two");
});

test("another workspace's links for the same team id don't narrow the choice", async () => {
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "other", linearOrganizationId: "org-2", name: "Other", createdAt: 1 }),
  );
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: "other", repository: "acme/two", teamId: "team-1" }),
  );
  const team = { id: "team-1", name: "Core" };
  expect(await chosen(await start({ team, labels: ["acme/one"] }))).toBe("acme/one");
});

test("two repository labels ask with just those two", async () => {
  const itemId = await start({ labels: ["acme/two", "acme/one"] });
  expect(await chosen(itemId)).toBeNull();
  const item = await getWorkItem(store.db, itemId);
  const question = await findOpenQuestion(store.db, item!.sessionId);
  expect(question?.body).toContain("Which repository");
  expect(JSON.stringify(question)).toContain("acme/one");
  expect(JSON.stringify(question)).not.toContain("acme/three");
});

test("the issue's project and starter set the merge lane, and its lead may decide", async () => {
  const itemId = await start({
    project: { id: "project-1", name: "Widgets" },
    projectLead: "actor-lead",
  });
  const lane = await store.db.run(function* (q) {
    return mergeLaneKey({
      id: itemId,
      project: yield* getWorkItemProjectIdSteps(q, itemId),
      owner: yield* itemOwnerUserIdSteps(q, itemId),
    });
  });
  expect(lane).toBe("project-1:member");
  expect(await delegatedLinearUserId(store.db, itemId)).toBe("linear-member");
  expect(await projectLeadId(store.db, itemId)).toBe("linear-lead");
});
