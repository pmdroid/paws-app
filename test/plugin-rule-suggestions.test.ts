import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createExtensions } from "../src/extensions";
import { createProbeCollection, handleProbeCollectionRequest } from "../src/probe-collector";
import { saveSteps, snapshotSteps } from "../src/probe-collector/storage";
import {
  createMcpGrantSteps,
  filedIssueOriginsSteps,
  followUpAccessibleSteps,
  followUpsAccessibleSteps,
  getWorkItemSteps,
  insertMcpWorkOriginSteps,
  ITEM_DEPENDENCY,
  markPersonMergeSteps,
  recordConfirmedRemoteMerge,
  itemFiledIssuesSteps,
  nativeItemVisibilityKey,
  outsideOriginSteps,
  readSetting,
  webhookItemScopeSteps,
  workspaceSessionIds,
  updateSetting,
  upsertMcpClientSteps,
  workspacePluginSwitchesSteps,
  setWorkspacePluginSwitchSteps,
  workStartsForKeyPrefixSteps,
  type Db,
  type Q,
  workStartSteps,
} from "../src/db";
import type { ReviewCompletedEvent, RuleSource } from "../src/plugins";
import plugin from "../packages/plugin-rule-suggestions/src";
import { tempStore } from "./pglite";
import { insertWorkItemSteps, insertWorkStartSteps, seed } from "./pglite-fixtures";
import { savePluginValues } from "./plugin-values";
import { openedPull, ruleCollection, type Pull } from "./rule-collection-fixture";
import { MCP_ADDRESS } from "./signed-in-plugins";

const actor = { workspaceId: "w", userId: "ada", repository: "acme/widgets" };
const key = (workspaceId: string) =>
  JSON.stringify(["probes.collect", workspaceId, actor.repository]);
const candidate = (id: string) => ({
  id,
  summary: "Keep " + id,
  decidable: true,
  breaks: [],
  sources: [{ source: "S1", kind: "doc", url: "AGENTS.md", quote: "No cycles" }],
});
const prior = {
  jobId: 42,
  collection: {
    id: "old",
    main: "abc1234",
    omitted: 2,
    candidates: [candidate("one"), candidate("two")],
  },
};
const current = plugin();
const rules = current.ruleSuggestions!;
const event: ReviewCompletedEvent = {
  name: "review.completed",
  id: "e1",
  itemId: "one",
  head: "a".repeat(40),
  occurredAtMs: 10,
  repository: actor.repository,
  findings: [
    {
      review: "api",
      severity: "P2",
      location: "a.ts:2",
      explanation: "No cycles",
      why: "pre-existing",
      key: "stable",
    },
  ],
};
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function setup() {
  const { db, close } = await tempStore();
  closers.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values(["w", "other"].map((id) => ({ id, name: id, createdAt: 1 }))),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        ["ada", "member"].map((id, index) => ({
          id,
          name: id,
          email: id + "@example.test",
          githubId: index + 1,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        ["w", "other"].flatMap((workspaceId) =>
          ["ada", "member"].map((userId) => ({
            workspaceId,
            userId,
            role: userId === "ada" ? "admin" : "member",
            source: "manual",
            active: 1,
            checkedAt: 1,
          })),
        ),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceRepository).values(
        ["w", "other"].map((workspaceId) => ({
          workspaceId,
          repository: actor.repository,
          teamId: "t",
        })),
      ),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        owner: "acme",
        repo: "widgets",
        repository: actor.repository,
        remoteUrl: "https://example.test/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
  );
  const extensions = createExtensions(db, "/unused", [current]);
  const open = () =>
    createProbeCollection({
      store: db,
      pawsRoot: "/unused",
      secretsDir: "/unused",
      clientId: async () => "",
      plugin: () => extensions.suggestions,
      locate: () => null,
    });
  const enable = (workspaceId = "w") =>
    savePluginValues(db, current.definition, workspaceId, {
      enabled: true,
      default_for_repositories: false,
    });
  return { db, extensions, open, enable };
}

test("review subscriptions honor repository selection and persist distinct examples through restart and replay", async () => {
  const { db, open, enable, extensions } = await setup();
  const file = { vm: { packages: [] }, mainCommit: "abcd", plugins: ["rule-suggestions"] };
  expect(await extensions.reviewJob("w", file, event)).toBeUndefined();
  await enable();
  expect(await extensions.reviewJob("w", { ...file, plugins: [] }, event)).toBeUndefined();
  const job = await extensions.reviewJob("w", file, event);
  expect(job?.queue).toBe("probes.review");
  const [{ why, ...finding }] = event.findings as [ReviewCompletedEvent["findings"][number]];
  const accepted = (length: number) =>
    extensions.reviewed("w", file, {
      ...{ name: event.name, id: event.id, at: event.occurredAtMs },
      data: {
        ...{ itemId: event.itemId, repository: event.repository, head: event.head },
        findings: Array.from({ length }, () => ({ ...finding, reason: why })),
      },
    });
  expect((await accepted(1)).job).toEqual({
    ...job!,
    payload: { workspaceId: "w", event: { ...event, truncated: false } },
  });
  expect((await accepted(200)).job?.payload.event).toMatchObject({ truncated: true });
  expect((await accepted(200)).job?.payload.event.findings).toHaveLength(100);
  const service = open();
  await service.review(job!.payload);
  await open().review(job!.payload);
  await service.review({
    workspaceId: "w",
    event: { ...event, id: "e2", itemId: "two", occurredAtMs: 12 },
  });
  await service.review({ workspaceId: "w", event: { ...event, id: "old", occurredAtMs: 1 } });
  const local = { ...event, id: "local", repository: "local:fixture" };
  await service.review({ workspaceId: "w", event: local });
  const read = (scope = actor) => db.transaction((q) => snapshotSteps(q, scope));
  expect((await read()).state.examples?.rows[0]?.items.map((i) => i.at)).toEqual([12, 10]);
  expect(
    (await read({ ...actor, repository: local.repository })).state.examples?.rows[0]?.items,
  ).toHaveLength(1);
  expect((await read({ ...actor, workspaceId: "other" })).state.examples).toBeUndefined();
  const revision = (await db.run((q) => workspacePluginSwitchesSteps(q, "w"))).revision;
  await db.transaction((q) =>
    setWorkspacePluginSwitchSteps(
      q,
      actor,
      { id: "agent-tool:rule-suggestions", enabled: false, expectedRevision: revision },
      Date.now(),
    ),
  );
  expect(await extensions.reviewJob("w", file, event)).toBeUndefined();
  expect((await service.start({ ...actor, action: "read" })).status).toBe(409);
  expect((await read()).state.examples?.rows).toHaveLength(1);
  expect(await db.run((q) => workStartsForKeyPrefixSteps(q, "w", "probes:"))).toHaveLength(0);
});

test("full or truncated input retains previous evidence and reports the limit", () => {
  const full = rules.onEvent(
    { rows: [], full: false },
    {
      ...event,
      findings: Array.from({ length: 101 }, (_, i) => ({ ...event.findings[0]!, key: String(i) })),
    },
  );
  expect(full.full).toBeTrue();
  expect(full.rows).toHaveLength(100);
  expect(rules.onEvent(full, { ...event, id: "next", findings: [], truncated: true })).toEqual(
    full,
  );
});

test("the package cites only included sources, bounds oversized guidance and keeps proof requirements", () => {
  const docs = Array.from({ length: 25 }, () =>
    rules.document("AGENTS.md", "file", "a".repeat(23000))!,
  );
  expect(rules.document("AGENTS.md", "file", "")).toBeNull();
  const sources = rules.sources([], [], docs);
  const { prompt, omitted, included } = rules.prompt("acme/widgets", sources, sources.length);
  expect(prompt.length).toBeLessThanOrEqual(400000);
  expect(omitted).toBeGreaterThan(0);
  expect(omitted + included.length).toBe(25);
  expect(rules.prompt("acme/widgets", sources, 2).omitted).toBe(23);
  const reply = {
    candidates: [
      candidate("one"),
      { ...candidate("two"), sources: [{ source: "S1" }, { source: "S25" }] },
    ],
  };
  const candidates = rules.candidates(reply, included);
  expect(candidates.map((c) => c.id)).toEqual(["one"]);
  expect(rules.brief("aaa1111", candidates)).toContain("collected at aaa1111");
  const examples = rules.onEvent({ rows: [], full: false }, event);
  const first: RuleSource = rules.sources([], examples.rows, [])[0]!;
  expect(first.itemIds).toEqual(["one"]);
  expect(first.text).toBe("No cycles");
});

test("repeated upgrades preserve original rows and a previous Keep, validate choices and start exactly one task", async () => {
  const { open, enable, db } = await setup();
  const service = open();
  await enable();
  await enable("other");
  await updateSetting(db, key("w"), () => JSON.stringify(prior));
  await updateSetting(db, key("other"), () =>
    JSON.stringify({ ...prior, collection: { ...prior.collection, id: "elsewhere" } }),
  );
  const read = { ...actor, action: "read" };
  expect((await service.start({ ...read, userId: "member" })).status).toBe(403);
  expect((await service.start({ ...read, repository: "acme/secret" })).status).toBe(403);
  expect((await service.start({ ...read, workspaceId: "other" })).body).toMatchObject({
    collection: { id: "elsewhere" },
  });
  expect((await service.start(read)).body).toMatchObject({
    collection: { id: "old", revision: 1 },
  });
  expect(await open().start(read)).toEqual(await service.start(read));
  expect((await service.start({ ...actor, action: "collect" })).status).toBe(409);
  const keep = { ...actor, action: "keep", id: "old", revision: 1, keep: ["one", "two"] };
  expect((await service.start({ ...keep, keep: [] })).status).toBe(400);
  expect((await service.start({ ...keep, keep: ["one", "unknown"] })).status).toBe(400);
  expect((await service.start({ ...keep, revision: 2 })).status).toBe(409);
  const results = await Promise.all([service.start(keep), service.start(keep)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const starts = await db.run((q) => workStartsForKeyPrefixSteps(q, "w", "probes:old:"));
  expect(starts).toHaveLength(1);
  expect(await workspaceSessionIds(db, "w", "member", "")).toContain(
    nativeItemVisibilityKey(starts[0]!.itemId),
  );
  expect((await open().start(read)).body).toMatchObject({
    collection: { itemId: starts[0]!.itemId, kept: ["one", "two"] },
  });
  expect(await readSetting(db, key("w"))).toEqual(JSON.stringify(prior));
  await service.run(actor, new AbortController().signal, 42);
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ revokedAt: 100 })
        .where(eq(q.t.workspaceMember.userId, "ada")),
    ),
  );
  expect((await service.start(read)).status).toBe(403);
  expect((await service.start(keep)).status).toBe(403);
});

const grantTeam = (db: Db, userId: string, teamId: string) =>
  seed(db, (q) => q.orm.insert(q.t.workspaceUserTeam).values({ workspaceId: "w", userId, teamId }));

const linearWorkspaceSteps = (q: Q) =>
  q.exec(
    q.orm
      .update(q.t.workspace)
      .set({ linearOrganizationId: "org" })
      .where(eq(q.t.workspace.id, "w")),
  );

function* teamItemSteps(q: Q, teamId: string) {
  yield* insertWorkItemSteps(q, teamId);
  yield* insertWorkStartSteps(q, teamId, actor);
  yield* q.exec(
    q.orm
      .update(q.t.workItem)
      .set({
        linearIssueId: null,
        linearIdentifier: null,
        issueProvider: "linear",
        issueExternalId: teamId,
        issueKey: teamId,
        teamId,
      })
      .where(eq(q.t.workItem.id, teamId)),
  );
}

test("Keep inherits every review source's visibility even when the selection cites only one", async () => {
  const { db, open, enable } = await setup();
  await enable();
  const grant = (userId: string, teamId: string) => grantTeam(db, userId, teamId);
  await grant("ada", "t");
  await grant("member", "t");
  await db.transaction(function* (q) {
    yield* linearWorkspaceSteps(q);
    for (const teamId of ["t", "private"]) yield* teamItemSteps(q, teamId);
    const row = yield* snapshotSteps(q, actor);
    row.state.itemIds = ["t", "private", "t"];
    row.state.collection = {
      ...prior.collection,
      revision: 1,
      candidates: ["t", "private"].map((id) => ({
        ...candidate(id),
        sources: [
          {
            source: id,
            kind: "closeout_finding" as const,
            url: "closeout:" + id + "/api@abcd",
            quote: "Review excerpt",
          },
        ],
      })),
    };
    yield* saveSteps(q, actor, row);
  });
  const keep = { ...actor, action: "keep", id: "old", revision: 1, keep: ["t"] };
  const service = open();
  expect((await service.start(keep)).status).toBe(403);
  expect(await db.run((q) => workStartsForKeyPrefixSteps(q, "w", "probes:old:"))).toHaveLength(0);
  await grant("ada", "private");
  const kept = await service.start(keep);
  expect(kept.status).toBe(200);
  const { itemId } = kept.body as { itemId: string };
  const visible = (userId: string) => workspaceSessionIds(db, "w", userId, "");
  const child = nativeItemVisibilityKey(itemId);
  expect(await visible("ada")).toContain(child);
  expect(await visible("member")).toContain(nativeItemVisibilityKey("t"));
  expect(await visible("member")).not.toContain(child);
  const links = await db.run((q) => filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId));
  expect(links.map((row) => row.itemId).sort()).toEqual(["private", "t"]);
  expect(await db.run((q) => outsideOriginSteps(q, itemId))).toBeNull();
  await db.transaction(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId: "w",
      clientId: "https://agent.example/metadata.json",
      kind: "cimd",
      name: "Example agent",
      redirectUris: ["https://agent.example/callback"],
      createdAt: 1,
      metadataFetchedAt: 1,
    });
    yield* createMcpGrantSteps(q, {
      address: MCP_ADDRESS,
      id: "grant",
      workspaceId: "w",
      userId: "ada",
      clientId: "https://agent.example/metadata.json",
      label: "Probe",
      scopes: ["paws:work:write"],
      repositories: null,
      expiresAt: 100,
      now: 1,
    });
    yield* insertMcpWorkOriginSteps(q, {
      itemId: "private",
      workspaceId: "w",
      grantId: "grant",
      requestDigest: "digest",
      createdAt: 1,
    });
  });
  expect(await db.run((q) => outsideOriginSteps(q, itemId))).toMatchObject({ itemId: "private" });
  expect(await db.run((q) => itemFiledIssuesSteps(q, "t", "source"))).toEqual([]);
  expect(
    await db.run(function* (q) {
      const item = (yield* getWorkItemSteps(q, itemId))!;
      return yield* webhookItemScopeSteps(q, { ...item, projectId: item.projectId ?? null });
    }),
  ).toBeNull();
  await grant("member", "private");
  expect(await visible("member")).toContain(child);
  const both = (userId: string) =>
    db.run(function* (q) {
      const viewer = { workspaceId: "w", userId };
      const many = yield* followUpsAccessibleSteps(q, [itemId, "t", "private"], viewer);
      return [yield* followUpAccessibleSteps(q, itemId, viewer), many.has(itemId)];
    });
  expect(await both("member")).toEqual([true, true]);
  await seed(db, (q) =>
    q.orm.delete(q.t.workspaceUserTeam).where(eq(q.t.workspaceUserTeam.userId, "ada")),
  );
  expect(await visible("ada")).not.toContain(child);
  expect(await db.run((q) => followUpAccessibleSteps(q, itemId, actor))).toBeFalse();
  expect(await both("ada")).toEqual([false, false]);
  expect((await open().start({ ...actor, action: "read" })).status).toBe(403);
});

/* Why: An outside item opened pull request 8 in a Linear team that only `private` members see. */
async function outsidePull(pulls: Pull[]) {
  const { db } = await setup();
  await db.transaction(function* (q) {
    yield* linearWorkspaceSteps(q);
    yield* teamItemSteps(q, "private");
    yield* markPersonMergeSteps(q, "private", "example", 1);
  });
  await openedPull(db, "private", "Acme/Widgets", 8);
  const collection = await ruleCollection(db, actor, pulls);
  const sources = async (itemId: string) =>
    (await db.run((q) => filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId))).map((r) => r.itemId);
  return { ...collection, db, sources };
}

test("rules keep only the outside pull requests that the helper read", async () => {
  const outside = { number: 8, comments: ["Outside words"] };
  const ordinary = { number: 7, comments: ["Ordinary words"] };
  const long = { number: 7, comments: Array.from({ length: 21 }, () => "a".repeat(20_000)) };
  for (const [first, linked] of [
    [ordinary, ["private"]],
    [long, []],
  ] as const) {
    const { db, collect, keep, prompts, sources } = await outsidePull([first, outside]);
    await grantTeam(db, "ada", "private");
    await collect("S1");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.includes("Outside words")).toBe(linked.length > 0);
    expect(await sources(await keep())).toEqual([...linked]);
  }
});

test("rules whose work can't start yet stay saved with everything they came from", async () => {
  const { db, collect, keep, sources } = await outsidePull([
    { number: 8, comments: ["Outside words"] },
  ]);
  await grantTeam(db, "ada", "private");
  await seed(db, (q) =>
    q.orm.insert(q.t.workflowSource).values({ workspaceId: "w", repository: "acme/mono" }),
  );
  await collect("S1");
  const itemId = await keep();
  expect(await sources(itemId)).toEqual(["private"]);
  expect((await db.run((q) => workStartSteps(q, itemId)))!.startedAt).toBeNull();
});

test("rules keep an outside item whose merged pull request isn't the one it recorded", async () => {
  const { db, collect, keep, sources } = await outsidePull([
    { number: 9, comments: ["Outside words"] },
  ]);
  await grantTeam(db, "ada", "private");
  await recordConfirmedRemoteMerge(db, {
    itemId: "private",
    repositoryOwner: "acme",
    repositoryName: "widgets",
    pullNumber: 9,
    pullUrl: null,
    mergeSha: null,
    confirmedAt: 1,
  });
  await collect("S1");
  expect(await sources(await keep())).toEqual(["private"]);
});

test("an outside pull request that the admin can't see never reaches the helper", async () => {
  const { collect, keep, prompts, sources } = await outsidePull([
    { number: 8, comments: ["Outside words"], thread: "Outside thread" },
    { number: 7, comments: ["Ordinary words"] },
  ]);
  await collect("S1");
  expect(prompts[0]).toContain("Ordinary words");
  expect(prompts[0]).not.toContain("Outside");
  expect(await sources(await keep())).toEqual([]);
});

test("losing access to an outside pull request's item stops the collection", async () => {
  const pull: Pull = { number: 8, comments: ["Outside words"] };
  const { db, collect, prompts } = await outsidePull([pull]);
  await grantTeam(db, "ada", "private");
  pull.onRead = () => seed(db, (q) => q.orm.delete(q.t.workspaceUserTeam));
  await expect(collect("S1")).rejects.toThrow("Access changed.");
  expect(prompts).toHaveLength(0);
});

test("malformed recovery data is retained and direct member requests are refused", async () => {
  const { db, open, enable } = await setup();
  await enable();
  await updateSetting(db, key("w"), () => "corrupt");
  const service = open();
  expect((await service.start({ ...actor, action: "read" })).body).toMatchObject({
    message: expect.stringContaining("recovery"),
  });
  expect(await readSetting(db, key("w"))).toBe("corrupt");
  const url = "http://localhost/api/settings/probes/collect";
  const response = await handleProbeCollectionRequest(
    new Request(url, {
      method: "POST",
      headers: { origin: "http://localhost", "x-paws-csrf": "x" },
      body: JSON.stringify({ ...actor, action: "read" }),
    }),
    { collection: service, role: "member", csrfToken: "x", ...actor },
  );
  expect(response.status).toBe(403);
});
