import { fixtureRepositoryConfig } from "./fixture-agents";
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
  type WorkItemRecord,
} from "../src/db";
import {
  createFakeTracker,
  createLinearIssueProvider,
  createLinearRepositoryMethods,
} from "../packages/plugin-linear/src/linear";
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

async function chosen(
  itemId: string,
  sourceRepositorySuggestions?: Awaited<
    ReturnType<typeof wireSources>
  >["sourceRepositorySuggestions"],
  sourceRepositoryHints?: Awaited<ReturnType<typeof wireSources>>["sourceRepositoryHints"],
): Promise<string | null> {
  const clock = new FakeClock(Date.now() + 1_000);
  const jobs = new JobLoop(store.db, clock);
  attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: store.db,
    admission: workspaceAdmission(store.db),
    jobs,
    outbox: new OutboxDispatcher(store.db, clock),
    pawsRoot: tempHome(),
    clock,
    repositories: [],
    ...(sourceRepositoryHints ? { sourceRepositoryHints } : {}),
    ...(sourceRepositorySuggestions ? { sourceRepositorySuggestions } : {}),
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

test("the source's suggestion picks the repository when the issue names none", async () => {
  const wired = await wireSources(store.db, {
    issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
  });
  stops.push(() => wired.intake.stop());
  provider.repositorySuggestions.set("iss-1", [
    { repository: "acme/two", confidence: 0.9 },
    { repository: "acme/one", confidence: 0.2 },
  ]);
  expect(await chosen(await start({}), wired.sourceRepositorySuggestions)).toBe("acme/two");
});

const repoLabel = (name: string) => ({ labels: { nodes: [{ name, parent: { name: "repo" } }] } });
const project = repoLabel("acme/three");
const parent = repoLabel("acme/two");
for (const [kind, issue, expected] of [
  [
    "last eligible comment",
    {
      ...repoLabel("acme/one"),
      comments: {
        nodes: [
          { body: "[repo=outside/other]", createdAt: "2026-01-03" },
          { body: "[repo=acme/three]", createdAt: "2026-01-02" },
          { body: "[repo=acme/two]", createdAt: "2026-01-01" },
        ],
      },
    },
    "acme/three",
  ],
  ["parent label", { parent, project }, "acme/two"],
  ["project label", { project }, "acme/three"],
] as const) {
  test("the plugin reads the repository from the " + kind, async () => {
    const linear = createLinearIssueProvider({
      tracker: {
        ...createFakeTracker(),
        ...createLinearRepositoryMethods({
          query: async (_query, variables) => (variables?.["id"] === "iss-1" ? { issue } : null),
        }),
      },
      webhookSecret: async () => null,
      connection: async () => ({ connected: true }),
    });
    const wired = await wireSources(store.db, {
      issueProviders: [
        {
          instance: "fake",
          definition: fakeIssueProviderDefinition,
          provider: { ...provider, repositoryHints: linear.repositoryHints! },
        },
      ],
    });
    stops.push(() => wired.intake.stop());
    expect(await chosen(await start({}), undefined, wired.sourceRepositoryHints)).toBe(expected);
  });
}

test("cancelling a hints read stops waiting even if the plugin ignores the signal", async () => {
  const pending = Promise.withResolvers<null>();
  const wired = await wireSources(store.db, {
    issueProviders: [
      {
        instance: "fake",
        definition: fakeIssueProviderDefinition,
        provider: { ...provider, repositoryHints: () => pending.promise },
      },
    ],
  });
  stops.push(() => wired.intake.stop());
  const controller = new AbortController();
  const result = wired.sourceRepositoryHints(
    { instance: "fake", externalId: "iss-1" },
    controller.signal,
  );
  controller.abort();
  pending.resolve(null);
  await expect(result).rejects.toThrow();
});

test("an unavailable hints read keeps the saved issue labels", async () => {
  const itemId = await start({ labels: ["acme/one"] });
  expect(
    await chosen(itemId, undefined, async () => {
      throw new Error("offline");
    }),
  ).toBe("acme/one");
});

test("Linear's own suggestions reach Paws through the plugin", async () => {
  const tracker = createFakeTracker();
  tracker.repositorySuggestions.set("issue-1", [
    { hostname: "github.com", repositoryFullName: "acme/two", confidence: 0.8 },
  ]);
  const linear = createLinearIssueProvider({
    tracker,
    webhookSecret: async () => null,
    connection: async () => ({ connected: true, account: null }) as never,
  });
  expect(await linear.suggestRepositories!("issue-1", ["acme/one", "acme/two"])).toEqual([
    { repository: "acme/two", confidence: 0.8 },
  ]);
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

test("the project's background from the issue's source goes into the agent's brief", async () => {
  const wired = await wireSources(store.db, {
    issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
  });
  stops.push(() => wired.intake.stop());
  const itemId = await start({ title: "Count the shelves" });
  const clock = new FakeClock(Date.now());
  const orchestrator = attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: store.db,
    jobs: new JobLoop(store.db, clock),
    outbox: new OutboxDispatcher(store.db, clock),
    pawsRoot: tempHome(),
    clock,
    repositories: [],
    journal: () => {},
    sourceProjectOverview: wired.sourceProjectOverview,
  }) as unknown as { workContext(item: WorkItemRecord): Promise<string> };
  const brief = async () => orchestrator.workContext((await getWorkItem(store.db, itemId))!);
  const unavailable = "Project context from the issue's source is not available right now.";

  provider.failures.set("projectOverview", [new Error("The tracker is down.")]);
  expect(await brief()).toContain(unavailable);

  provider.overviews.set("iss-1", "Shelves are counted twice a day.");
  expect(await brief()).toContain("Shelves are counted twice a day.");

  // Invariant: A later failure keeps what was read before.
  provider.failures.set("projectOverview", [new Error("The tracker is down.")]);
  clock.advance(60 * 60_000);
  expect(await brief()).toContain("Shelves are counted twice a day.");
  expect(await brief()).not.toContain(unavailable);
});

test("Linear gives its project's overview through the plugin, and nothing for an issue without one", async () => {
  const tracker = createFakeTracker();
  tracker.projectOverviews.set("issue-1", { name: "Shelves", content: "Count every shelf." });
  const linear = createLinearIssueProvider({
    tracker,
    webhookSecret: async () => null,
    connection: async () => ({ connected: true, account: null }) as never,
  });
  expect(await linear.projectOverview!("issue-1")).toBe(
    "Project overview: Shelves\n\nCount every shelf.",
  );
  expect(await linear.projectOverview!("issue-2")).toBeNull();
});
