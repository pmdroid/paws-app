import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createMcpGrantSteps,
  getWorkItemSteps,
  mcpStartRequestSteps,
  mcpWorkOriginSteps,
  workStartForKeySteps,
  type Db,
} from "../src/db";
import {
  createLiveWorkWriter,
  WORK_WRITE_LIMITS,
  type AddWorkRequest,
  type AddWorkResult,
  type RuntimeReadScope,
  type WriteRefusal,
} from "../src/mcp";
import { reviseWork } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ORIGIN = "https://paws.example.test";

function scope(grantId = "grant-bo", extra: Partial<RuntimeReadScope> = {}): RuntimeReadScope {
  return {
    workspaceId: "workspace",
    userId: "bo",
    grantId,
    clientId: "client",
    repositories: ["acme/widgets"],
    sessions: null,
    write: true,
    startRepositories: [],
    grantRepositories: null,
    ...extra,
  };
}

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({ id: "bo", githubId: 2, name: "Bo", email: "b@x.t" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "bo",
        role: "member",
        source: "invite",
        active: 1,
        checkedAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values(
        ["widgets", "gadgets"].map((repo) => ({
          repository: `acme/${repo}`,
          owner: "acme",
          repo,
          remoteUrl: `https://github.com/acme/${repo}.git`,
          defaultBranch: "main",
          refreshedAt: 1,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.mcpClient).values({
        workspaceId: "workspace",
        clientId: "client",
        kind: "registered",
        name: "Probe",
        redirectUris: ["http://127.0.0.1/callback"],
        createdAt: 1,
      }),
  );
  for (const id of ["grant-bo", "grant-bo-2"])
    await db.transaction((q) =>
      createMcpGrantSteps(q, {
        id,
        workspaceId: "workspace",
        userId: "bo",
        clientId: "client",
        label: "Probe",
        scopes: ["paws:runtime:read", "paws:work:write"],
        repositories: null,
        expiresAt: 10_000_000,
        now: 1,
      }),
    );
  return db;
}

const work: AddWorkRequest = {
  title: "Fix the widget count",
  brief: "The count is off by one.",
  repository: "Acme/Widgets",
  mode: "code",
  idempotencyKey: "client-key-1",
};

function added(result: AddWorkResult | WriteRefusal): AddWorkResult {
  if ("refused" in result) throw new Error(`refused: ${result.code}`);
  return result;
}

async function savedItems(store: Db): Promise<number> {
  const rows = await store.run((q) =>
    q.all(q.orm.select({ id: q.t.workStart.itemId }).from(q.t.workStart)),
  );
  return rows.length;
}

async function itemIdOf(store: Db, grantId: string, key: string): Promise<string> {
  const start = await store.run((q) =>
    workStartForKeySteps(q, "workspace", `mcp:${grantId}:${key}`),
  );
  return start!.itemId;
}

test("a valid call saves one proposed item with its origin and starts nothing", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  const result = added(await writer.addWork(scope(), work));
  expect(result).toMatchObject({
    state: "proposed",
    created: true,
    replayed: false,
    repository: "acme/widgets",
  });
  const itemId = await itemIdOf(store, "grant-bo", work.idempotencyKey);
  const origin = await store.run((q) => mcpWorkOriginSteps(q, itemId));
  expect(origin).toMatchObject({ itemId, grantId: "grant-bo", workspaceId: "workspace" });
  expect(origin!.requestDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(await store.run((q) => mcpStartRequestSteps(q, itemId))).toBeNull();
  expect((await store.run((q) => getWorkItemSteps(q, itemId)))?.state).toBe("proposed");
});

test("the same request again is a replay and saves nothing", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const first = added(await writer.addWork(scope(), { ...work, labels: ["bug"] }));
  const again = added(await writer.addWork(scope(), { ...work, labels: ["bug"] }));
  expect(again).toMatchObject({ id: first.id, created: false, replayed: true });
  expect(await savedItems(store)).toBe(1);
});

test("the same key with a changed title is an idempotency conflict", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  added(await writer.addWork(scope(), work));
  const conflict = await writer.addWork(scope(), { ...work, title: "Something else entirely" });
  expect(conflict).toMatchObject({ refused: true, code: "idempotency_conflict" });
  expect(JSON.stringify(conflict)).not.toContain("Something else entirely");
  expect(await writer.addWork(scope(), { ...work, labels: ["bug"] })).toMatchObject({
    code: "idempotency_conflict",
  });
  expect(await savedItems(store)).toBe(1);
});

test("a replay after a person edited the item still answers with the stored item", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const first = added(await writer.addWork(scope(), work));
  const itemId = await itemIdOf(store, "grant-bo", work.idempotencyKey);
  const revised = await reviseWork(store, {
    actor: { workspaceId: "workspace", userId: "bo" },
    itemId,
    title: "Fix the widget count, edited",
  });
  expect(revised.ok).toBe(true);
  const again = added(await writer.addWork(scope(), work));
  expect(again).toMatchObject({ id: first.id, replayed: true });
  expect((await store.run((q) => getWorkItemSteps(q, itemId)))?.title).toBe(
    "Fix the widget count, edited",
  );
});

test("the same client key under a second connection saves a second item", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const first = added(await writer.addWork(scope("grant-bo"), work));
  const second = added(await writer.addWork(scope("grant-bo-2"), work));
  expect(second).toMatchObject({ created: true, replayed: false });
  expect(second.id).not.toBe(first.id);
  expect(await savedItems(store)).toBe(2);
});

test("two concurrent calls with one key leave one item", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const [a, b] = await Promise.all([writer.addWork(scope(), work), writer.addWork(scope(), work)]);
  expect(added(a).id).toBe(added(b).id);
  expect([added(a).replayed, added(b).replayed].sort()).toEqual([false, true]);
  expect(await savedItems(store)).toBe(1);
});

test("the 21st unfinished item is refused until one finishes", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const cap = WORK_WRITE_LIMITS.maxUnfinishedPerMember;
  for (let i = 0; i < cap; i++) {
    const via = i % 2 === 0 ? "grant-bo" : "grant-bo-2";
    added(await writer.addWork(scope(via), { ...work, idempotencyKey: `key-${i}` }));
  }
  const over = await writer.addWork(scope(), { ...work, idempotencyKey: "key-over" });
  expect(over).toMatchObject({ refused: true, code: "work_cap_reached" });
  expect(await savedItems(store)).toBe(cap);
  // A retry of a saved request is still answered at the cap.
  expect(added(await writer.addWork(scope(), { ...work, idempotencyKey: "key-0" })).replayed).toBe(
    true,
  );

  const finished = await itemIdOf(store, "grant-bo-2", "key-1");
  await seed(store, (q) =>
    q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, finished)),
  );
  const next = added(await writer.addWork(scope(), { ...work, idempotencyKey: "key-over" }));
  expect(next).toMatchObject({ created: true });
});

test("unknown, unconnected and outside-the-consent repositories answer the same not_found", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const limited = scope("grant-bo", { grantRepositories: ["acme/widgets"] });
  const answers = [
    await writer.addWork(scope(), { ...work, repository: "nobody/nothing", idempotencyKey: "a" }),
    await writer.addWork(scope(), { ...work, repository: "acme/unlinked", idempotencyKey: "b" }),
    await writer.addWork(limited, { ...work, repository: "acme/gadgets", idempotencyKey: "c" }),
  ];
  for (const answer of answers) expect(answer).toEqual(answers[0]!);
  expect(answers[0]).toMatchObject({ refused: true, code: "not_found" });
  expect(JSON.stringify(answers)).not.toContain("gadgets");
  expect(await savedItems(store)).toBe(0);

  // The member's own repository access is not checked; an empty repository is fine.
  const outsideMember = scope("grant-bo", { repositories: [] });
  expect(
    added(await writer.addWork(outsideMember, { ...work, repository: "acme/gadgets" })).repository,
  ).toBe("acme/gadgets");
  const { repository: _none, ...noRepository } = work;
  expect(
    added(await writer.addWork(scope(), { ...noRepository, idempotencyKey: "empty" })).repository,
  ).toBeNull();
});

test("a 201-character title and a key with a space are refused with nothing saved", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const longTitle = "t".repeat(WORK_WRITE_LIMITS.maxTitleChars + 1);
  const title = await writer.addWork(scope(), { ...work, title: longTitle });
  expect(title).toMatchObject({ refused: true, code: "invalid_input" });
  expect(JSON.stringify(title)).not.toContain(longTitle);
  expect(await writer.addWork(scope(), { ...work, idempotencyKey: "has space" })).toMatchObject({
    refused: true,
    code: "invalid_input",
  });
  expect(await writer.addWork(scope(), { ...work, idempotencyKey: "k".repeat(65) })).toMatchObject({
    code: "invalid_input",
  });
  expect(
    await writer.addWork(scope(), {
      ...work,
      brief: "b".repeat(WORK_WRITE_LIMITS.maxBriefChars + 1),
    }),
  ).toMatchObject({ code: "invalid_input" });
  expect(await savedItems(store)).toBe(0);
});
