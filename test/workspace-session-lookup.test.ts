import { openStoreWithAgents } from "./agent-facts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  changeWorkspaceRevocation,
  changeWorkspaceRole,
  deleteWorkspaceSession,
  type Db,
} from "../src/db";
import { startServer } from "../src/server";
import {
  createWorkspaceAccess,
  holdWorkspaceSessionSteps,
  issueWorkspaceSession,
  requestWorkspaceSession,
  requestWorkspaceSessionSteps,
  WORKSPACE_COOKIE,
} from "../src/workspace";
import { pgliteServer, sqlRows } from "./pglite";
import { seed } from "./pglite-fixtures";
import { queriesDuring } from "./query-log";
import { waitFor } from "./wait-for";

const HOUR = 60 * 60_000;

async function twoWebs() {
  const database = await pgliteServer();
  const other = await openStoreWithAgents({ url: database.url, pgliteDir: "" });
  const db = database.store;
  const start = Date.now();
  let now = start;
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: "workspace",
      linearOrganizationId: null,
      name: "Workspace",
      createdAt: 0,
    }),
  );
  const sessions: Record<string, Awaited<ReturnType<typeof issueWorkspaceSession>>> = {};
  for (const [id, role] of [
    ["admin", "admin"],
    ["owner", "admin"],
    ["member", "member"],
  ] as const) {
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id,
          githubId: Object.keys(sessions).length + 1,
          name: id,
          email: id + "@x.test",
        }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "workspace",
          userId: id,
          role,
          source: "invite",
          active: 1,
          checkedAt: now,
        }),
      (q) =>
        q.orm
          .insert(q.t.workspaceUserTeam)
          .values({ workspaceId: "workspace", userId: id, teamId: "workspace" }),
    );
    sessions[id] = await issueWorkspaceSession(db, { workspaceId: "workspace", userId: id, now });
  }
  const web = (store: Db) => {
    const ready = Promise.withResolvers<ReturnType<typeof createWorkspaceAccess>>();
    const server = startServer({
      hostname: "127.0.0.1",
      port: 0,
      db: store,
      statusEnv: {},
      workspaceAccess: ready.promise,
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const access = createWorkspaceAccess({
      store,
      publicUrl: origin,
      clientId: "client",
      now: () => now,
    });
    ready.resolve(access);
    const call = async (user: string, path: string, method = "GET") => {
      const { token, session } = sessions[user]!;
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          cookie: `${WORKSPACE_COOKIE}=${token}`,
          origin,
          "x-paws-csrf": session.csrfToken,
        },
      });
      await response.arrayBuffer();
      return response.status;
    };
    return {
      call,
      async stop() {
        await server.stop(true);
        await access.stop();
      },
    };
  };
  const first = web(db);
  const second = web(other.store);
  return {
    db,
    other: other.store,
    sessions,
    first: first.call,
    second: second.call,
    now: () => now,
    advance: (ms: number) => void (now += ms),
    request: (user: string) =>
      new Request("https://paws.example", {
        headers: { cookie: `${WORKSPACE_COOKIE}=${sessions[user]!.token}` },
      }),
    async close() {
      await first.stop();
      await second.stop();
      await other.close();
      await database.close();
    },
  };
}

let f: Awaited<ReturnType<typeof twoWebs>>;
beforeEach(async () => {
  f = await twoWebs();
});
afterEach(() => f.close());

async function sessionStatements(call: () => Promise<number>): Promise<string[]> {
  const seen = await queriesDuring(f.db, async () => expect(await call()).toBe(200));
  return seen
    .filter((query) => query.includes('"workspace_session"'))
    .map((query) => query.slice(0, query.indexOf(" ")));
}

test("one dashboard call looks the session up once and records it at most once a minute", async () => {
  const overview = () => f.first("member", "/api/overview");
  expect(await sessionStatements(overview)).toEqual(["select"]);
  f.advance(59_999);
  expect(await sessionStatements(overview)).toEqual(["select"]);
  f.advance(1);
  expect(await sessionStatements(overview)).toEqual(["select", "update"]);
  expect(await sessionStatements(overview)).toEqual(["select"]);
});

test("signing in costs one dashboard call four statements", async () => {
  const seen = await queriesDuring(f.db, () => f.first("member", "/api/overview"));
  const signIn = seen.slice(
    0,
    seen.findIndex((query) => query.includes('"linear_session"')),
  );
  expect(signIn.map((query) => /from "(\w+)"/.exec(query)?.[1])).toEqual([
    "workspace_session",
    "workspace_member",
    "workspace_user_team",
    "workspace",
  ]);
});

test("a sign-out in one web process is refused by the other on the very next request", async () => {
  expect(await f.first("member", "/api/overview")).toBe(200);
  expect(await f.second("member", "/api/overview")).toBe(200);
  expect(await f.first("member", "/api/auth/logout", "POST")).toBe(200);
  expect(await f.second("member", "/api/overview")).toBe(401);
  expect(await f.first("member", "/api/overview")).toBe(401);
  expect(await f.second("admin", "/api/overview")).toBe(200);
});

test("a removed member is refused on the very next request", async () => {
  expect(await f.second("member", "/api/overview")).toBe(200);
  await changeWorkspaceRevocation(f.db, {
    workspaceId: "workspace",
    actorId: "admin",
    userId: "member",
    revoked: true,
    now: f.now(),
  });
  expect(await f.second("member", "/api/overview")).toBe(401);
});

test("a role change applies to the very next request", async () => {
  const settings = (user: string) => f.second(user, "/api/settings/alerts");
  const change = (userId: string, role: "admin" | "member") =>
    changeWorkspaceRole(f.db, {
      workspaceId: "workspace",
      actorId: "owner",
      userId,
      role,
      now: f.now(),
    });
  expect(await settings("admin")).not.toBe(403);
  expect(await settings("member")).toBe(403);
  await change("admin", "member");
  await change("member", "admin");
  expect(await settings("admin")).toBe(403);
  expect(await settings("member")).not.toBe(403);
});

test("a GitHub member stays signed in after six hours without consulting a tracker", async () => {
  f.advance(6 * HOUR);
  expect(await f.second("member", "/api/overview")).toBe(200);
});

test("a sign-out waits for a write that was checked against the session", async () => {
  const checked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let signedOut = false;
  const queries = await queriesDuring(f.db, async () => {
    const write = f.db.transaction(function* (q) {
      const access = yield* holdWorkspaceSessionSteps(q, f.request("member"), f.now());
      checked.resolve();
      yield* q.exec(release.promise);
      const beforeCommit = yield* requestWorkspaceSessionSteps(q, f.request("member"), f.now());
      return [access?.principal.userId, beforeCommit?.principal.userId];
    });
    await checked.promise;
    const signOut = deleteWorkspaceSession(f.other, f.sessions["member"]!.session.tokenHash).then(
      () => {
        signedOut = true;
      },
    );
    if (process.env["PAWS_TEST_DATABASE_URL"])
      await waitFor(
        async () =>
          signedOut ||
          (
            await sqlRows(
              f.other,
              "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
            )
          ).length > 0,
      );
    release.resolve();
    expect(await write).toEqual(["member", "member"]);
    await signOut;
  });
  expect(queries[0]).toEndWith("for no key update");
  expect(await requestWorkspaceSession(f.db, f.request("member"), f.now())).toBeNull();
});

test("a session from an old organization never enters a GitHub workspace", async () => {
  await seed(
    f.db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "old", linearOrganizationId: "org", name: "Old", createdAt: 0 }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "old",
        userId: "member",
        role: "admin",
        active: 1,
        source: "manual",
        checkedAt: f.now(),
      }),
  );
  f.sessions["old"] = await issueWorkspaceSession(f.db, {
    workspaceId: "old",
    userId: "member",
    now: f.now(),
  });
  expect(await f.first("old", "/api/auth/session")).toBe(401);
  expect(await requestWorkspaceSession(f.other, f.request("old"), f.now())).toBeNull();
  expect(await f.second("member", "/api/auth/session")).toBe(200);
});

test("two administrators cannot simultaneously remove each other's access", async () => {
  const change = { workspaceId: "workspace", now: f.now() };
  const results = await Promise.allSettled([
    changeWorkspaceRole(f.db, { ...change, actorId: "admin", userId: "owner", role: "member" }),
    changeWorkspaceRevocation(f.other, {
      ...change,
      actorId: "owner",
      userId: "admin",
      revoked: true,
    }),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  const roles = await Promise.all(
    ["admin", "owner"].map(
      async (id) => (await requestWorkspaceSession(f.db, f.request(id), f.now()))?.principal.role,
    ),
  );
  expect(roles.filter((role) => role === "admin")).toHaveLength(1);
});
