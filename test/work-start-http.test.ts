import { afterEach, expect, test } from "bun:test";
import type { Db } from "../src/db";
import type { WorkspacePrincipal } from "../src/workspace";
import { handleWorkRequest, WORK_API_PATH } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const principal = (userId: string, role: string): WorkspacePrincipal => ({
  workspaceId: "workspace",
  userId,
  role: role as WorkspacePrincipal["role"],
  authenticatedAt: 1,
  teamIds: [],
});
const ADA = principal("ada", "member");
const OLA = principal("ola", "observer");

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
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" },
        { id: "ola", linearUserId: "linear-ola", name: "Ola", email: "ola@example.test" },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values([
        {
          workspaceId: "workspace",
          userId: "ada",
          role: "member",
          source: "manual",
          active: 1,
          checkedAt: 1,
        },
        {
          workspaceId: "workspace",
          userId: "ola",
          role: "observer",
          source: "manual",
          active: 1,
          checkedAt: 1,
        },
      ]),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "workspace", repository: "Acme/Gadgets", teamId: "team" }),
  );
  return db;
}

const get = () => new Request(`http://paws.test${WORK_API_PATH}`);
const post = (body: unknown) =>
  new Request(`http://paws.test${WORK_API_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const form = {
  clientToken: "token-1",
  title: "Sort widgets by colour",
  brief: "Add a colour sort to the widget list.",
  acceptanceCriteria: "",
  repository: "acme/widgets",
  mode: "code",
};

test("a member sees every connected repository and the modes", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(get(), { store, principal: ADA }))!;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    canStart: true,
    reason: null,
    repositories: ["Acme/Gadgets", "acme/widgets"],
    modes: ["code", "answer", "artifact", "plan"],
  });
});

test("a member starts work from the form and gets the key of its session page", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(post(form), { store, principal: ADA }))!;
  expect(response.status).toBe(201);
  const started = (await response.json()) as { itemId: string; key: string; created: boolean };
  expect(started.created).toBe(true);
  expect(started.key).toMatch(/^PAWS-\d+$/);
  const [item] = await store.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(item).toMatchObject({ id: started.itemId, state: "queued", ownerUserId: "ada" });
  const [start] = await store.run((q) => q.all(q.orm.select().from(q.t.workStart)));
  expect(start).toMatchObject({ repository: "acme/widgets", startedBy: "ada", mode: "code" });
});

test("a double submit with the same client token creates one work item", async () => {
  const store = await openStore();
  const [first, second] = await Promise.all([
    handleWorkRequest(post(form), { store, principal: ADA }),
    handleWorkRequest(post(form), { store, principal: ADA }),
  ]);
  const bodies = (await Promise.all([first!.json(), second!.json()])) as { itemId: string }[];
  expect(bodies[0]!.itemId).toBe(bodies[1]!.itemId);
  expect([first!.status, second!.status].sort()).toEqual([200, 201]);
  const items = await store.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(1);
});

test("an empty repository leaves the choice for later", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(post({ ...form, repository: "" }), {
    store,
    principal: ADA,
  }))!;
  expect(response.status).toBe(201);
  const [start] = await store.run((q) => q.all(q.orm.select().from(q.t.workStart)));
  expect(start?.repository).toBeNull();
});

test("an observer is not offered the form and cannot submit it", async () => {
  const store = await openStore();
  const options = (await handleWorkRequest(get(), { store, principal: OLA }))!;
  expect(await options.json()).toMatchObject({ canStart: false, repositories: [] });
  const response = (await handleWorkRequest(post(form), { store, principal: OLA }))!;
  expect(response.status).toBe(403);
  expect(await store.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toEqual([]);
});

test("a stale observer session is refused once the member row says observer", async () => {
  const store = await openStore();
  const response = (await handleWorkRequest(post(form), {
    store,
    principal: principal("ola", "member"),
  }))!;
  expect(response.status).toBe(403);
});

test("the form is refused without a sign-in, without a token, and for a repository not connected", async () => {
  const store = await openStore();
  expect((await handleWorkRequest(get(), { store, principal: undefined }))!.status).toBe(401);
  const untokened = (await handleWorkRequest(post({ ...form, clientToken: "" }), {
    store,
    principal: ADA,
  }))!;
  expect(untokened.status).toBe(400);
  const elsewhere = (await handleWorkRequest(post({ ...form, repository: "other/repo" }), {
    store,
    principal: ADA,
  }))!;
  expect(elsewhere.status).toBe(400);
  expect(await elsewhere.json()).toEqual({
    error: "other/repo is not a repository this workspace has connected.",
  });
  const other = new Request("http://paws.test/api/workers");
  expect(await handleWorkRequest(other, { store, principal: ADA })).toBeNull();
});
