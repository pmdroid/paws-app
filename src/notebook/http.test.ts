import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { putWorkspaceUserSteps, syncWorkspaceMemberSteps, type Db } from "../db";
import { insertWorkItemSteps, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { createNotebookHttp, editNotebook, notebookChanges } from "./index";

let db: Db;
let close: () => Promise<void>;
let clock = 1_000;

beforeEach(async () => {
  ({ db, close } = await tempStore());
  await withoutForeignKeys(db);
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "ws", createdAt: 0 }),
    );
    for (const [id, role, team] of [
      ["ann", "member", "eng"],
      ["bob", "member", "ops"],
      ["root", "admin", "ops"],
      ["cid", "member", "eng"],
    ] as const) {
      yield* putWorkspaceUserSteps(q, { id, linearUserId: id, name: id.toUpperCase(), email: "" });
      yield* syncWorkspaceMemberSteps(q, {
        ...{ workspaceId: "ws", userId: id, role, active: true },
        ...{ teamIds: [team], now: 1 },
      });
    }
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "ws", repository: "acme/app", teamId: "eng" }),
    );
    yield* insertWorkItemSteps(q, "PAS-1");
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ ownerUserId: "ann", projectId: "p1", projectName: "Launch" })
        .where(eq(q.t.workItem.id, "PAS-1")),
    );
  });
});

afterEach(() => close());

type Reply = {
  entries: { body: string }[];
  changes: { id: string }[];
  notebooks: ({ name: string } & Record<string, unknown>)[];
};

async function call(userId: string, path: string, body?: unknown) {
  const request = new Request(`http://paws.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    body: body === undefined ? null : JSON.stringify(body),
  });
  const http = createNotebookHttp({ db, now: () => ++clock });
  const response = await http(request, { workspaceId: "ws", userId });
  return { status: response!.status, body: (await response!.json()) as Reply };
}

const REPO = "/api/notebooks/repository/acme%2Fapp";
const PROJECT = "/api/notebooks/project/p1";
const ADD = (content: string) => ({ operations: [{ action: "add", content }] });
const names = async (userId: string) =>
  (await call(userId, "/api/notebooks")).body.notebooks.map((notebook) => notebook.name);
const projectTeams = (teamIds: string[]) =>
  db.run(function* (q) {
    const table = q.t.linearProjectTeam;
    yield* q.exec(q.orm.delete(table));
    for (const teamId of teamIds)
      yield* q.exec(
        q.orm.insert(table).values({ workspaceId: "ws", projectId: "p1", teamId, seenAt: 1 }),
      );
  });

test("a member with the repository sees its notebook and others, admins included, get 404", async () => {
  expect((await call("ann", `${REPO}/edits`, ADD("use bun"))).status).toBe(200);
  const read = await call("ann", REPO);
  expect(read).toMatchObject({ status: 200, body: { size: 7, limit: 48_000 } });
  expect(read.body.entries.map((entry) => entry.body)).toEqual(["use bun"]);
  const listed = await call("ann", "/api/notebooks");
  expect(listed.body.notebooks).toContainEqual({
    kind: "repository",
    id: "acme/app",
    name: "acme/app",
    size: 7,
    limit: 48_000,
  });
  expect((await call("bob", REPO)).status).toBe(404);
  expect((await call("bob", `${REPO}/edits`, { operations: [] })).status).toBe(404);
  expect(await names("bob")).toEqual(["Your notebook"]);
  expect((await call("root", REPO)).status).toBe(404);
  expect((await call("root", `${REPO}/edits`, ADD("x"))).status).toBe(404);
  expect(await names("root")).toEqual(["Your notebook"]);
  expect((await call("nobody", REPO)).status).toBe(404);
  expect((await call("nobody", "/api/notebooks")).body.notebooks).toEqual([]);
});

test("a project notebook belongs to members who share a team with the project", async () => {
  expect((await call("ann", PROJECT)).status).toBe(404);
  expect((await call("ann", `${PROJECT}/edits`, ADD("early"))).status).toBe(404);
  await projectTeams(["eng", "design"]);
  expect((await call("ann", `${PROJECT}/edits`, ADD("ship it"))).status).toBe(200);
  expect((await call("ann", PROJECT)).body).toMatchObject({ size: 7, limit: 12_000 });
  expect((await call("ann", "/api/notebooks")).body.notebooks).toContainEqual({
    kind: "project",
    id: "p1",
    name: "Launch",
    size: 7,
    limit: 12_000,
  });
  expect((await call("cid", PROJECT)).status).toBe(200);
  expect((await call("bob", PROJECT)).status).toBe(404);
  expect((await call("bob", `${PROJECT}/edits`, ADD("x"))).status).toBe(404);
  expect((await call("root", PROJECT)).status).toBe(404);
  expect(await names("root")).toEqual(["Your notebook"]);
  await projectTeams([]);
  expect((await call("ann", PROJECT)).status).toBe(404);
  expect(await names("ann")).toEqual(["Your notebook"]);
});

test("a personal notebook is its owner's alone and always listed first", async () => {
  expect((await call("ann", "/api/notebooks")).body.notebooks).toEqual([
    { kind: "user", id: "ann", name: "Your notebook", size: 0, limit: 4_000 },
  ]);
  expect((await call("ann", "/api/notebooks/user/ann")).body).toMatchObject({
    kind: "user",
    size: 0,
    limit: 4_000,
    entries: [],
  });
  await call("ann", `${REPO}/edits`, ADD("use bun"));
  expect((await call("ann", "/api/notebooks/user/ann/edits", ADD("mine"))).status).toBe(200);
  expect((await call("ann", "/api/notebooks")).body.notebooks).toEqual([
    { kind: "user", id: "ann", name: "Your notebook", size: 4, limit: 4_000 },
    { kind: "repository", id: "acme/app", name: "acme/app", size: 7, limit: 48_000 },
  ]);
  expect((await call("root", "/api/notebooks/user/ann")).status).toBe(404);
  expect((await call("root", "/api/notebooks/user/ann/edits", ADD("x"))).status).toBe(404);
  expect((await call("bob", "/api/notebooks/user/ann")).status).toBe(404);
  expect((await call("root", "/api/notebooks")).body.notebooks).toEqual([
    { kind: "user", id: "root", name: "Your notebook", size: 0, limit: 4_000 },
  ]);
  expect((await call("ann", "/api/notebooks/team/ann")).status).toBe(404);
});

test("a member's edit records them as the actor, and undo restores a patch", async () => {
  await call("ann", `${REPO}/edits`, { operations: [{ action: "add", content: "alpha" }] });
  const patched = await call("ann", `${REPO}/edits`, {
    operations: [{ action: "patch", old_text: "alpha", content: "beta" }],
  });
  expect(patched.status).toBe(200);
  const changes = await notebookChanges(db, {
    workspaceId: "ws",
    kind: "repository",
    id: "acme/app",
  });
  expect(changes.map((change) => [change.action, change.actorId, change.itemId])).toEqual([
    ["patch", "ann", null],
    ["add", "ann", null],
  ]);
  expect(patched.body.changes[0]).toMatchObject({
    action: "patch",
    before: "alpha",
    after: "beta",
    actor: "ANN",
    item: null,
    undoable: true,
  });
  expect(patched.body.changes[1]).toMatchObject({ action: "add", undoable: false });
  const undone = await call("ann", `${REPO}/undo`, { changeId: patched.body.changes[0]!.id });
  expect(undone.status).toBe(200);
  expect(undone.body.entries.map((entry) => entry.body)).toEqual(["alpha"]);
  const refused = await call("ann", `${REPO}/undo`, { changeId: patched.body.changes[0]!.id });
  expect(refused).toMatchObject({
    status: 409,
    body: { error: "the entry has changed since" },
  });
  expect(
    (await call("ann", `${REPO}/edits`, { operations: [{ action: "remove", old_text: "zzz" }] }))
      .status,
  ).toBe(409);
  expect((await call("ann", `${REPO}/undo`, {})).status).toBe(400);
});

test("a member sets which issues a note is for, sees it in the history and undoes it", async () => {
  const added = await call("ann", `${REPO}/edits`, ADD("Squash at the expected head."));
  const { id } = added.body.entries[0] as unknown as { id: string };
  const set = (settings: object) =>
    call("ann", `${REPO}/edits`, { operations: [{ action: "set", id, ...settings }] });
  const changed = await set({ triggers: ["merge queue"], scope_globs: ["src/merge/**"] });
  const meta = { triggers: ["merge queue"], scopeGlobs: ["src/merge/**"] };
  expect(changed).toMatchObject({ status: 200, body: { entries: [{ id, ...meta }] } });
  expect(changed.body.changes[0]).toMatchObject({
    ...{ action: "patch", afterMeta: meta, undoable: true },
    beforeMeta: { triggers: [], scopeGlobs: [] },
  });
  expect(await set(meta)).toMatchObject({ status: 409 });
  expect(await set({ scope_globs: ["../other/**"] })).toMatchObject({
    status: 409,
    body: {
      error: 'operation 1: path "../other/**" must be relative to the repository',
      fault: { code: null, line: 'path "../other/**" must be relative to the repository' },
    },
  });
  expect((await call("bob", `${REPO}/edits`, { operations: [] })).status).toBe(404);
  const undone = await call("ann", `${REPO}/undo`, { changeId: changed.body.changes[0]!.id });
  expect(undone).toMatchObject({
    status: 200,
    body: { entries: [{ id, triggers: [], scopeGlobs: [] }] },
  });
});

test("an expired note leaves the limit but stays visible, and a member can extend it", async () => {
  clock = Date.parse("2027-01-01T00:00:00Z");
  const long = "x".repeat(900);
  for (let at = 0; at < 4; at++)
    await call("ann", "/api/notebooks/user/ann/edits", {
      operations: [{ action: "add", content: `${at} ${long}`, expires_at: "2027-01-31" }],
    });
  const add = ADD(`more ${long}`);
  expect((await call("ann", "/api/notebooks/user/ann/edits", add)).status).toBe(409);
  clock = Date.parse("2027-02-01T00:00:00Z");
  const added = await call("ann", "/api/notebooks/user/ann/edits", add);
  expect(added).toMatchObject({ status: 200, body: { size: 905 } });
  const { entries } = added.body as unknown as { entries: { id: string; expired: boolean }[] };
  expect(entries.map((entry) => entry.expired)).toEqual([true, true, true, true, false]);
  expect((await call("ann", "/api/notebooks")).body.notebooks[0]).toMatchObject({ size: 905 });
  const set = (expires_at: string) =>
    call("ann", "/api/notebooks/user/ann/edits", {
      operations: [{ action: "set", id: entries[0]!.id, expires_at }],
    });
  expect(await set("2027-01-15")).toMatchObject({ status: 409 });
  expect(await set("2027-03-01")).toMatchObject({ status: 200, body: { size: 1_807 } });
});

test("only a member with access previews and forgets, and each part can be undone", async () => {
  const scope = { workspaceId: "ws", kind: "repository", id: "acme/app" } as const;
  const as = (itemId: string | null, actorId: string) => ({ itemId, actorId, now: ++clock });
  const add = (content: string) => [{ action: "add", content }] as const;
  await editNotebook(db, scope, add("Theirs"), as(null, "cid"));
  await editNotebook(db, scope, add("Only the issue's"), as("PAS-1", "ann"));
  await editNotebook(
    db,
    scope,
    [{ action: "patch", old_text: "Theirs", content: "Theirs, changed" }],
    as("PAS-1", "ann"),
  );
  const path = `${REPO}/forget?itemId=PAS-1`;
  expect((await call("bob", path)).status).toBe(404);
  expect((await call("ann", `${REPO}/forget`)).status).toBe(400);
  expect((await call("ann", `${path}&actorId=ann`)).status).toBe(400);
  const preview = (await call("ann", path)).body as unknown as {
    revision: number;
    entries: { id: string; body: string }[];
  };
  expect(preview.entries).toMatchObject([
    {
      ...{ lineage: "mixed", body: "Theirs, changed", earlier: "Theirs" },
      others: [{ item: null, actor: "CID" }],
    },
    { lineage: "single", body: "Only the issue's", earlier: null, others: [] },
  ]);
  const [shared, single] = preview.entries;
  const forget = {
    by: { itemId: "PAS-1" },
    revision: preview.revision,
    entries: [
      { id: shared!.id, action: "revert" },
      { id: single!.id, action: "remove" },
    ],
  };
  expect((await call("bob", `${REPO}/forget`, forget)).status).toBe(404);
  expect((await call("ann", `${REPO}/forget`, { ...forget, entries: [] })).status).toBe(400);
  const done = await call("ann", `${REPO}/forget`, forget);
  expect(done.status).toBe(200);
  expect(done.body.entries.map(({ body }) => body)).toEqual(["Theirs"]);
  expect((await call("ann", `${REPO}/forget`, forget)).body).toMatchObject({
    error: "the notebook changed since this preview; preview it again",
  });
  for (const { id } of done.body.changes.slice(0, 2))
    expect((await call("ann", `${REPO}/undo`, { changeId: id })).status).toBe(200);
  const { entries } = (await call("ann", REPO)).body;
  expect(entries.map(({ body }) => body)).toEqual(["Theirs, changed", "Only the issue's"]);
});
