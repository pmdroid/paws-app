import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db";
import { issueWorkspaceSession, type WorkspacePrincipal } from "../src/workspace";
import {
  approveWork,
  handleWorkRequest,
  saveAndStartWork,
  saveWork,
  WORK_API_PATH,
  WORK_PROPOSALS_PATH,
} from "../src/work-start";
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
const BEA = principal("bea", "member");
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
        { id: "bea", linearUserId: "linear-bea", name: "Bea", email: "bea@example.test" },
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
          userId: "bea",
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
  const data = new FormData();
  data.set("work", JSON.stringify(form));
  const multipart = new Request(`http://paws.test${WORK_API_PATH}`, { method: "POST", body: data });
  expect((await handleWorkRequest(multipart, { store, principal: ADA }))!.status).toBe(200);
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

const proposals = (body?: unknown, headers: Record<string, string> = {}) =>
  new Request(
    `http://paws.test${WORK_PROPOSALS_PATH}`,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        },
  );
type WorkOptions = Parameters<typeof handleWorkRequest>[1];
const call = async (body: unknown, options: WorkOptions, headers: Record<string, string> = {}) =>
  (await handleWorkRequest(proposals(body, headers), options))!;
const draft = {
  clientToken: "draft-1",
  title: "Sort widgets",
  brief: "Add a colour sort.",
  acceptanceCriteria: "Grey last.",
  repository: "acme/widgets",
  mode: "code",
};

test("proposals refuse outsiders and bad CSRF, and recheck repository and approval", async () => {
  const store = await openStore();
  const mine = { store, principal: ADA };
  expect((await call(draft, { store, principal: OLA })).status).toBe(403);
  expect((await call(undefined, { store, principal: OLA })).status).toBe(403);
  const { session } = await issueWorkspaceSession(store, {
    workspaceId: "workspace",
    userId: "ada",
    now: 1,
  });
  const options = { ...mine, session, origin: "https://paws.test" };
  const headers = { origin: "https://paws.test", "x-paws-csrf": session.csrfToken };
  expect((await call(draft, options, { origin: "https://paws.test" })).status).toBe(403);
  const saved = await call({ ...draft, repository: "Acme/Gadgets" }, options, headers);
  expect(saved.status).toBe(201);
  const { itemId } = (await saved.json()) as { itemId: string };
  await store.run((q) =>
    q.exec(
      q.orm
        .delete(q.t.workspaceRepository)
        .where(eq(q.t.workspaceRepository.workspaceId, "workspace")),
    ),
  );
  expect((await call({ itemId, version: 0, action: "start" }, mine)).status).toBe(400);
  const approval = await saveWork(store, {
    actor: ADA,
    ...form,
    mode: "code",
    idempotencyKey: "mcp-like",
    needsApproval: true,
    now: 2,
  });
  if (!approval.ok) throw new Error(approval.refusal.message);
  const id = approval.item.id;
  expect((await call({ itemId: id, version: 0, action: "start" }, mine)).status).toBe(409);
  await approveWork(store, { actor: ADA, itemId: id, version: 0, now: 3 });
  const revise = { itemId: id, version: 0, action: "revise", fields: { title: "Changed" } };
  expect((await call(revise, mine)).status).toBe(200);
  expect((await call({ itemId: id, version: 1, action: "start" }, mine)).status).toBe(409);
});

test("proposal list hides follow-ups whose origin the member cannot see", async () => {
  const store = await openStore();
  const save = (key: string) =>
    saveWork(store, {
      actor: ADA,
      ...form,
      repository: null,
      mode: "code",
      idempotencyKey: `proposal:${key}`,
    });
  const origin = await save("origin");
  const hidden = await save("hidden");
  if (!origin.ok || !hidden.ok) throw new Error("save failed");
  await seed(store, (q) =>
    q.orm.insert(q.t.itemFiledIssue).values({
      itemId: origin.item.id,
      sourceKind: "item",
      sourceRef: hidden.item.id,
      identifier: hidden.item.key,
      title: "Follow-up",
      started: false,
      filedAt: 1,
    }),
  );
  const options = { store, principal: ADA, sessionIds: [] };
  expect(await (await call(undefined, options)).json()).toEqual({
    proposals: [expect.objectContaining({ itemId: origin.item.id })],
  });
  const start = { itemId: hidden.item.id, version: 0, action: "start" };
  expect((await call(start, options)).status).toBe(404);
  expect((await call({ ...draft, clientToken: "hidden" }, options)).status).toBe(404);
});

test("dismissal needs the proposer or an admin and advances the version", async () => {
  const store = await openStore();
  const saved = await call({ ...draft, clientToken: "dismiss-key" }, { store, principal: ADA });
  expect(saved.status).toBe(201);
  const { itemId, version } = (await saved.json()) as { itemId: string; version: number };
  expect(
    (await call({ itemId, version, action: "dismiss" }, { store, principal: BEA })).status,
  ).toBe(403);
  const dismissed = await call({ itemId, version, action: "dismiss" }, { store, principal: ADA });
  expect(dismissed.status).toBe(200);
  expect((await dismissed.json()) as { version: number }).toMatchObject({ version: version + 1 });
  expect((await call({ itemId, version, action: "start" }, { store, principal: ADA })).status).toBe(
    409,
  );
});

test("saved proposal tokens never collide with immediate keys and legacy starts replay", async () => {
  const store = await openStore();
  const saved = await call(
    { ...draft, clientToken: "form-files:clash" },
    { store, principal: ADA },
  );
  expect(saved.status).toBe(201);
  const proposal = (await saved.json()) as { itemId: string; key: string; version: number };
  const list = (await (await call(undefined, { store, principal: ADA })).json()) as {
    proposals: { itemId: string }[];
  };
  expect(list.proposals.map((entry) => entry.itemId)).toContain(proposal.itemId);
  expect(
    (
      await call(
        { itemId: proposal.itemId, version: 0, action: "revise", fields: { title: "Renamed" } },
        { store, principal: ADA },
      )
    ).status,
  ).toBe(200);

  const legacy = await saveAndStartWork(store, {
    actor: ADA,
    ...form,
    mode: "code",
    idempotencyKey: "legacy-token",
    now: 5,
  });
  if (!legacy.ok) throw new Error(legacy.refusal.message);
  const retried = await handleWorkRequest(
    post({ ...form, clientToken: "legacy-token", title: "Legacy retry" }),
    { store, principal: ADA },
  );
  expect(retried!.status).toBe(200);
  expect(((await retried!.json()) as { itemId: string }).itemId).toBe(legacy.item.id);
  expect(await store.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toHaveLength(2);
});
