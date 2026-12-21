import { afterEach, expect, test } from "bun:test";
import {
  applyWorkItemEventSteps,
  clearMcpWorkStartRequestSteps,
  createMcpGrantSteps,
  insertMcpWorkOriginSteps,
  mcpWorkOriginSteps,
  mcpWorkOriginsSteps,
  requestMcpWorkStartSteps,
  revokeMcpGrantSteps,
  unfinishedMcpWorkCountSteps,
  upsertMcpClientSteps,
  type Db,
  type Q,
  type Steps,
} from "../src/db";
import { saveWork, type SaveWorkInput } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const W = "workspace";
const CLIENT = "https://client.example/metadata.json";
const NOW = 1_000_000;

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: W, linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" },
        { id: "bo", linearUserId: "linear-bo", name: "Bo", email: "bo@example.test" },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        ["ada", "bo"].map((userId) => ({
          workspaceId: W,
          userId,
          role: "member",
          source: "linear",
          active: 1,
          checkedAt: 1,
        })),
      ),
  );
  await db.run(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId: W,
      clientId: CLIENT,
      kind: "cimd",
      name: "Example agent",
      redirectUris: ["https://client.example/callback"],
      createdAt: 0,
      metadataFetchedAt: 0,
    });
    for (const [id, userId] of [
      ["G1", "ada"],
      ["G2", "ada"],
      ["G3", "bo"],
    ] as const)
      yield* createMcpGrantSteps(q, {
        id,
        workspaceId: W,
        userId,
        clientId: CLIENT,
        label: `Connection ${id}`,
        scopes: ["paws:runtime:read"],
        repositories: null,
        expiresAt: NOW * 10,
        now: NOW,
      });
  });
  return db;
}

function request(key: string, userId = "ada"): SaveWorkInput {
  return {
    actor: { workspaceId: W, userId },
    title: `Work ${key}`,
    brief: "Do the thing.",
    mode: "code",
    idempotencyKey: key,
    now: NOW,
  };
}

/** Save a proposed item as `add_work` would: the start command's save, then its MCP origin. */
async function addThroughMcp(db: Db, key: string, grantId: string, userId = "ada") {
  const saved = await saveWork(db, request(key, userId));
  if (!saved.ok) throw new Error(saved.refusal.message);
  await db.run((q) =>
    insertMcpWorkOriginSteps(q, {
      itemId: saved.item.id,
      workspaceId: W,
      grantId,
      requestDigest: `digest-${key}`,
      now: NOW,
    }),
  );
  return saved.item.id;
}

function counted<T>(body: (q: Q) => Steps<T>) {
  return function* (q: Q): Steps<{ value: T; queries: number }> {
    const steps = body(q);
    let queries = 0;
    let next = steps.next();
    while (!next.done) {
      queries += 1;
      next = steps.next(yield next.value);
    }
    return { value: next.value, queries };
  };
}

test("work added through add_work returns its connection, client name and request digest", async () => {
  const db = await openStore();
  const itemId = await addThroughMcp(db, "k1", "G1");
  expect(await db.run((q) => mcpWorkOriginSteps(q, itemId))).toEqual({
    itemId,
    workspaceId: W,
    grantId: "G1",
    clientId: CLIENT,
    clientName: "Example agent",
    userId: "ada",
    requestDigest: "digest-k1",
    createdAt: NOW,
    startRequest: null,
  });
});

test("work from the New work form has no MCP origin", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request("form-token"));
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(await db.run((q) => mcpWorkOriginSteps(q, saved.item.id))).toBeNull();
  expect((await db.run((q) => mcpWorkOriginsSteps(q, [saved.item.id]))).size).toBe(0);
});

test("the client name is still returned after the connection is revoked", async () => {
  const db = await openStore();
  const itemId = await addThroughMcp(db, "k1", "G1");
  await db.run((q) =>
    revokeMcpGrantSteps(q, {
      workspaceId: W,
      userId: "ada",
      grantId: "G1",
      now: NOW + 1,
      reason: "member",
    }),
  );
  const origin = await db.run((q) => mcpWorkOriginSteps(q, itemId));
  expect(origin?.clientName).toBe("Example agent");
  expect(origin?.grantId).toBe("G1");
});

test("the count covers unfinished MCP work across a member's connections, proposed items included", async () => {
  const db = await openStore();
  const first = await addThroughMcp(db, "k1", "G1");
  await addThroughMcp(db, "k2", "G2");
  await addThroughMcp(db, "k3", "G3", "bo");
  const form = await saveWork(db, request("form-token"));
  if (!form.ok) throw new Error(form.refusal.message);
  expect(await db.run((q) => unfinishedMcpWorkCountSteps(q, W, "ada"))).toBe(2);
  await db.run((q) => applyWorkItemEventSteps(q, first, "cancel", { now: NOW + 1 }));
  expect(await db.run((q) => unfinishedMcpWorkCountSteps(q, W, "ada"))).toBe(1);
  expect(await db.run((q) => unfinishedMcpWorkCountSteps(q, W, "bo"))).toBe(1);
});

test("the many-items reader answers a page of items with one query", async () => {
  const db = await openStore();
  const ids = [
    await addThroughMcp(db, "k1", "G1"),
    await addThroughMcp(db, "k2", "G2"),
    await addThroughMcp(db, "k3", "G3", "bo"),
  ];
  const form = await saveWork(db, request("form-token"));
  if (!form.ok) throw new Error(form.refusal.message);
  const { value, queries } = await db.run(
    counted((q) => mcpWorkOriginsSteps(q, [...ids, form.item.id])),
  );
  expect(queries).toBe(1);
  expect([...value.keys()].sort()).toEqual([...ids].sort());
  expect(value.get(ids[2]!)?.userId).toBe("bo");
});

test("a start request is kept until a person acts, and the first request wins", async () => {
  const db = await openStore();
  const itemId = await addThroughMcp(db, "k1", "G1");
  expect(
    await db.run((q) => requestMcpWorkStartSteps(q, { itemId, grantId: "G2", now: NOW + 5 })),
  ).toBe(true);
  await db.run((q) => requestMcpWorkStartSteps(q, { itemId, grantId: "G1", now: NOW + 9 }));
  expect((await db.run((q) => mcpWorkOriginSteps(q, itemId)))?.startRequest).toEqual({
    at: NOW + 5,
    grantId: "G2",
  });
  await db.run((q) => clearMcpWorkStartRequestSteps(q, itemId));
  expect((await db.run((q) => mcpWorkOriginSteps(q, itemId)))?.startRequest).toBeNull();
  const form = await saveWork(db, request("form-token"));
  if (!form.ok) throw new Error(form.refusal.message);
  expect(
    await db.run((q) =>
      requestMcpWorkStartSteps(q, { itemId: form.item.id, grantId: "G1", now: NOW }),
    ),
  ).toBe(false);
});
