import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { listItemBlockerNodesSteps, type Db } from "../src/db";
import { itemReadiness } from "../src/intake";
import {
  createLiveWorkWriter,
  createRuntimeMcpHandler,
  fakeRuntimeReader,
  repositoryOf,
  RUNTIME_READ_SCOPE,
  runtimeAuthInfo,
  WORK_WRITE_SCOPE,
  type RuntimeReadScope,
} from "../src/mcp";
import { saveWork, startWork, type StartActor } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const W = "workspace";
const ADA: StartActor = { workspaceId: W, userId: "ada" };
const BO: StartActor = { workspaceId: W, userId: "bo" };
const WRITE = [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const user = (id: string) => ({ id, linearUserId: `l-${id}`, name: id, email: `${id}@x.test` });
  const member = (userId: string) => ({
    workspaceId: W,
    userId,
    role: "member",
    source: "linear",
    active: 1,
    checkedAt: 1,
  });
  const catalog = (repo: string) => ({
    repository: `acme/${repo}`,
    owner: "acme",
    repo,
    remoteUrl: `https://github.com/acme/${repo}.git`,
    defaultBranch: "main",
    refreshedAt: 1,
  });
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: W, linearOrganizationId: "o", name: "A", createdAt: 1 }),
    (q) => q.orm.insert(q.t.workspaceUser).values([user("ada"), user("bo")]),
    (q) => q.orm.insert(q.t.workspaceMember).values([member("ada"), member("bo")]),
    (q) => q.orm.insert(q.t.repositoryCatalog).values([catalog("widgets"), catalog("gadgets")]),
  );
  return db;
}

let counter = 0;
/** A saved item: its key, which the tool takes, and its id, which the store keeps. */
type Added = { id: string; key: string };

async function add(db: Db, actor = ADA, repository = "acme/widgets"): Promise<Added> {
  counter += 1;
  const saved = await saveWork(db, {
    actor,
    title: `Work ${counter}`,
    brief: "Do it.",
    repository,
    mode: "code",
    idempotencyKey: `key-${counter}`,
    now: counter,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  return { id: saved.item.id, key: saved.item.key };
}

async function connect(db: Db, scopes: readonly string[] = WRITE, userId = "ada") {
  const scope: RuntimeReadScope = {
    workspaceId: W,
    userId,
    grantId: `grant-${userId}`,
    clientId: "probe",
    repositories: ["acme/widgets"],
    sessions: null,
    write: scopes.includes(WORK_WRITE_SCOPE),
  };
  const handler = createRuntimeMcpHandler({
    reader: fakeRuntimeReader({ repositoryOf }),
    writer: createLiveWorkWriter({ store: db, origin: () => null }),
  });
  const authInfo = runtimeAuthInfo(scope, new Date(Date.now() + 3_600_000), scopes);
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://paws.test/mcp"), {
      fetch: (input, init) => handler.fetch(new Request(input.toString(), init), { authInfo }),
    }),
  );
  cleanups.push(async () => {
    await client.close();
    await handler.close();
  });
  const call = async (key: string, dependsOn: string[]) => {
    const result = await client.callTool({
      name: "set_dependencies",
      arguments: { key, depends_on: dependsOn },
    });
    const content = result.content as { text: string }[];
    return {
      isError: result.isError === true,
      body: JSON.parse(content[0]!.text) as { code?: string; key?: string; blockers?: unknown[] },
      text: content[0]!.text,
    };
  };
  const tools = async () => (await client.listTools()).tools.map((tool) => tool.name);
  return Object.assign(call, { tools });
}

function blockersOf(db: Db, id: string) {
  return db.run((q) => listItemBlockerNodesSteps(q, { id }));
}

test("A waits for B until B merges, and the tool answers each blocker's key and state", async () => {
  const db = await openStore();
  const a = await add(db);
  const b = await add(db);
  const call = await connect(db);
  const sent = () =>
    db.run(function* (q) {
      const jobs = yield* q.all(q.orm.select().from(q.t.job));
      const outbox = yield* q.all(q.orm.select().from(q.t.outbox));
      return jobs.length + outbox.length;
    });
  const before = await sent();
  const result = await call(a.key, [b.key]);
  expect(await sent()).toBe(before);
  expect(result).toMatchObject({
    isError: false,
    body: { key: a.key, blockers: [{ key: b.key, state: "proposed" }] },
  });
  expect(await blockersOf(db, a.id)).toEqual([{ kind: "item", ref: b.id }]);
  const started = await startWork(db, { actor: ADA, itemId: a.id });
  expect(started.ok).toBe(true);
  expect(await itemReadiness(db, a.id, "start")).toBe("blocked");
  await db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, b.id))),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.remoteMergeFact).values({
      itemId: b.id,
      repositoryOwner: "acme",
      repositoryName: "widgets",
      pullNumber: 1,
      mergeSha: "abc",
      confirmedAt: 2,
    }),
  );
  expect(await itemReadiness(db, a.id, "start")).toBeNull();
});

test("two-item, three-item and self cycles are refused and write nothing", async () => {
  const db = await openStore();
  const [a, b, c] = [await add(db), await add(db), await add(db)];
  const call = await connect(db);
  expect((await call(a.key, [b.key])).isError).toBe(false);
  expect((await call(b.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, b.id)).toEqual([]);
  expect((await call(b.key, [c.key])).isError).toBe(false);
  expect((await call(c.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, c.id)).toEqual([]);
  expect((await call(a.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, a.id)).toEqual([{ kind: "item", ref: b.id }]);
});

test("a cycle through finished work is refused, not an error", async () => {
  const db = await openStore();
  const [a, b] = [await add(db), await add(db)];
  const call = await connect(db);
  expect((await call(a.key, [b.key])).isError).toBe(false);
  await db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, a.id))),
  );
  expect((await call(b.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, b.id)).toEqual([]);
});

test("an unknown key, work out of reach and another member's work get one not_found body", async () => {
  const db = await openStore();
  const mine = (await add(db)).key;
  const gadgets = (await add(db, ADA, "acme/gadgets")).key;
  const bos = (await add(db, BO)).key;
  const call = await connect(db);
  const answers = [
    await call("NOPE-1", []),
    await call(gadgets, []),
    await call(bos, []),
    await call(mine, ["NOPE-1"]),
    await call(mine, [gadgets]),
  ];
  for (const answer of answers) {
    expect(answer.isError).toBe(true);
    expect(answer.text).toBe(answers[0]!.text);
  }
  expect(answers[0]!.body.code).toBe("not_found");
  for (const key of [gadgets, bos, mine]) expect(answers[0]!.text).not.toContain(key);
});

test("work another member added is a blocker; started work belongs to its starter", async () => {
  const db = await openStore();
  const mine = await add(db);
  const bos = await add(db, BO);
  expect((await (await connect(db))(mine.key, [bos.key])).isError).toBe(false);
  await startWork(db, { actor: BO, itemId: mine.id });
  expect((await (await connect(db))(mine.key, [])).body.code).toBe("not_found");
  const asBo = await connect(db, WRITE, "bo");
  expect((await asBo(mine.key, [])).body).toEqual({ key: mine.key, blockers: [] });
  expect(await blockersOf(db, mine.id)).toEqual([]);
});

test("more than 20 blockers, finished work and a read-only connection are refused", async () => {
  const db = await openStore();
  const target = await add(db);
  const many: string[] = [];
  for (let index = 0; index < 21; index += 1) many.push((await add(db)).key);
  const call = await connect(db);
  expect((await call(target.key, many)).body.code).toBe("too_many_dependencies");
  expect((await call(target.key, many.slice(0, 20))).isError).toBe(false);
  await db.transaction((q) =>
    q.exec(
      q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, target.id)),
    ),
  );
  expect((await call(target.key, [])).body.code).toBe("work_finished");
  const readOnly = await connect(db, [RUNTIME_READ_SCOPE]);
  expect(await readOnly.tools()).not.toContain("set_dependencies");
  const audit = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
  expect(audit.map((row) => row.action)).toEqual([
    "mcp.set_dependencies.too_many_dependencies",
    "mcp.set_dependencies.accepted",
    "mcp.set_dependencies.work_finished",
  ]);
});
