import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFile } from "../src/credentials";
import { claimStandaloneWorkspace, type Db } from "../src/db";
import { startPaws } from "../src/index";
import {
  decideWorkspaceMode,
  issueWorkspaceSession,
  issueWorkspaceBootstrap,
  workspaceTokenHash,
  LOCAL_WORKSPACE_COOKIE,
  startLocalWorkspaceAccess,
  WORKSPACE_COOKIE,
  type WorkspaceModeAtStart,
} from "../src/workspace";
import { secondConnection } from "./db-faults";
import { githubSignIn } from "./github-sign-in";
import { migratedHome, tempHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws, ownPage } from "./local-paws";
import { serverPostgres, sqlRows, sqlRun, tempStore } from "./pglite";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  return db;
}

const decide = (
  db: Db,
  input: Partial<Parameters<typeof decideWorkspaceMode>[0]> = {},
): Promise<WorkspaceModeAtStart> =>
  decideWorkspaceMode({
    store: db,
    local: true,
    publicDashboard: false,
    credential: async () => null,
    ...input,
  });

const modes = (db: Db) => sqlRows<{ mode: string }>(db, "SELECT mode FROM workspace_mode");
const owners = (db: Db) =>
  sqlRows(
    db,
    "SELECT u.name, u.email, u.local_owner, m.role, m.source FROM workspace_user u JOIN workspace_member m ON m.user_id = u.id",
  );
const OWNER = {
  name: "Owner",
  email: "owner@paws.invalid",
  local_owner: 1,
  role: "admin",
  source: "local",
};
const count = async (db: Db, table: string) =>
  (await sqlRows<{ n: number }>(db, `SELECT count(*)::int AS n FROM ${table}`))[0]!.n;

async function started(env: Record<string, string>) {
  const paws = await startPaws(env);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await paws.stop();
  };
  closers.push(stop);
  return { server: paws.server, store: paws.store, stop };
}

const startError = (env: Record<string, string>) =>
  startPaws(env).then(
    async (paws) => {
      await paws.stop();
      return "started";
    },
    (error: Error) => error.message,
  );

/* Why: The trace alone has to count, also when the workspace it points at was deleted. */
async function withoutForeignKeys(db: Db, statement: string) {
  await sqlRun(db, "SET session_replication_role = replica");
  await sqlRun(db, statement);
  await sqlRun(db, "SET session_replication_role = origin");
}

describe("the mode at start", () => {
  test("the setting on an empty database stores local and one owner", async () => {
    const db = await store();
    expect(await decide(db)).toEqual({ mode: "local", from: "setting" });
    expect(await modes(db)).toEqual([{ mode: "local" }]);
    expect(await owners(db)).toEqual([OWNER]);
    expect(await decide(db)).toEqual({ mode: "local", from: "stored" });
    expect(await decide(db, { local: false })).toEqual({ mode: "local", from: "stored" });
    expect(await owners(db)).toEqual([OWNER]);
    expect(await count(db, "workspace")).toBe(1);
  });

  test("two starts at once end with one mode and one owner", async () => {
    const db = await store();
    const starts = await Promise.all([decide(db), decide(db), decide(db)]);
    expect(starts.map((start) => "mode" in start && start.mode)).toEqual([
      "local",
      "local",
      "local",
    ]);
    expect(await modes(db)).toEqual([{ mode: "local" }]);
    expect(await owners(db)).toEqual([OWNER]);
    expect(await count(db, "workspace")).toBe(1);
  });

  test("a connected Paws refuses to open as local, also after its workspace is deleted or made again", async () => {
    const db = await store();
    await githubSignIn(db, tempHome());
    expect(await modes(db)).toEqual([{ mode: "connected" }]);
    const refusal = {
      refused: "already_connected",
      message: expect.stringContaining("already connected to Linear or GitHub"),
    };
    expect(await decide(db)).toEqual(refusal as never);
    for (const table of [
      "workspace_session",
      "workspace_access_audit",
      "workspace_invite",
      "workspace_user_team",
      "workspace_member",
      "workspace_user",
      "workspace",
    ])
      await withoutForeignKeys(db, `DELETE FROM ${table}`);
    expect(await count(db, "workspace")).toBe(0);
    expect(await decide(db)).toEqual(refusal as never);
    await githubSignIn(db, tempHome());
    expect(await decide(db)).toEqual(refusal as never);
    expect(await owners(db)).not.toContainEqual(OWNER);
  });

  test.each([
    [
      "an invite",
      "INSERT INTO workspace_invite (id, workspace_id, github_login, role, invited_by, created_at) VALUES ('i', 'gone', 'dev', 'member', 'gone', 1)",
    ],
    [
      "a Linear installation",
      "INSERT INTO linear_installation_permission (organization_id, oauth_client_id, app_user_id, all_public_teams, observed_at) VALUES ('org', 'client', 'app', 1, 1)",
    ],
    [
      "a source installation",
      "INSERT INTO issue_source_install (id, workspace_id, source, instance, state, account_id, created_at, updated_at) VALUES ('s', 'gone', 'linear', 'org', 'connected', 'org', 1, 1)",
    ],
    [
      "a GitHub connection",
      "INSERT INTO workspace_github_connection (workspace_id, installation_id) VALUES ('gone', '7')",
    ],
  ])("a database with only %s refuses to open as local", async (_trace, row) => {
    const db = await store();
    await withoutForeignKeys(db, row);
    expect(await decide(db)).toMatchObject({ refused: "already_connected" });
    expect(await modes(db)).toEqual([{ mode: "connected" }]);
    expect(await count(db, "workspace_user")).toBe(0);
  });

  test("a saved credential refuses local and is named, and nothing is stored", async () => {
    const db = await store();
    expect(await decide(db, { credential: async () => "github-app.json" })).toEqual({
      refused: "already_connected",
      message: expect.stringContaining("github-app.json"),
    } as never);
    expect(await modes(db)).toEqual([]);
    expect(await owners(db)).toEqual([]);
  });

  test("the setting together with a public dashboard is refused", async () => {
    const db = await store();
    expect(await decide(db, { publicDashboard: true })).toMatchObject({
      refused: "public_dashboard",
    });
    expect(await modes(db)).toEqual([]);
    await decide(db);
    expect(await decide(db, { local: false, publicDashboard: true })).toMatchObject({
      refused: "public_dashboard",
    });
  });

  test("a database that can't be read throws and stores no mode", async () => {
    const db = await store();
    await sqlRun(db, "ALTER TABLE linear_installation_permission RENAME TO unreadable");
    try {
      expect(
        await decide(db).then(
          () => "decided",
          () => "threw",
        ),
      ).toBe("threw");
    } finally {
      await sqlRun(db, "ALTER TABLE unreadable RENAME TO linear_installation_permission");
    }
    expect(await modes(db)).toEqual([]);
    expect(await owners(db)).toEqual([]);
  });

  test("the first workspace of a connected Paws stores connected, and a local Paws gets none", async () => {
    const db = await store();
    await decide(db);
    expect(
      await githubSignIn(db, tempHome()).then(
        () => "in",
        () => "refused",
      ),
    ).toBe("refused");
    expect(await modes(db)).toEqual([{ mode: "local" }]);
    expect(await owners(db)).toEqual([OWNER]);
    expect(await count(db, "workspace")).toBe(1);
  });
});

describe.skipIf(!process.env.PAWS_TEST_DATABASE_URL)("on a Postgres server", () => {
  test("two setup callbacks can create only one GitHub workspace and admin", async () => {
    const server = await serverPostgres(process.env.PAWS_TEST_DATABASE_URL!);
    closers.push(server.close);
    const other = secondConnection(server.url);
    closers.push(other.close);
    const now = Date.now();
    const tokens = await Promise.all(
      [1, 2].map(() => issueWorkspaceBootstrap(server.store, null, now)),
    );
    const claims = await Promise.allSettled(
      [server.store, other.db].map((db, index) =>
        claimStandaloneWorkspace(db, {
          tokenHash: workspaceTokenHash(tokens[index]!),
          workspaceId: "workspace-" + index,
          newUserId: "admin-" + index,
          name: "Paws",
          github: {
            id: index + 1,
            login: "user-" + index,
            name: "Admin",
            email: "admin" + index + "@example.invalid",
          },
          now,
        }),
      ),
    );
    expect(claims.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await count(server.store, "workspace")).toBe(1);
    expect(await owners(server.store)).toHaveLength(1);
  });

  test("two processes starting at once end with one mode and one owner", async () => {
    const server = await serverPostgres(process.env.PAWS_TEST_DATABASE_URL!);
    closers.push(server.close);
    const other = secondConnection(server.url);
    closers.push(other.close);
    const starts = await Promise.all(
      [server.store, other.db, server.store, other.db].map((db) => decide(db)),
    );
    expect(starts.every((start) => "mode" in start && start.mode === "local")).toBe(true);
    expect(await modes(server.store)).toEqual([{ mode: "local" }]);
    expect(await owners(server.store)).toEqual([OWNER]);
    expect(await count(server.store, "workspace")).toBe(1);
  });

  test("a sign-in and a local start at once leave one mode, and only its people", async () => {
    const server = await serverPostgres(process.env.PAWS_TEST_DATABASE_URL!);
    closers.push(server.close);
    const other = secondConnection(server.url);
    closers.push(other.close);
    const [start] = await Promise.all([
      decide(server.store),
      githubSignIn(other.db, tempHome()).catch(() => null),
    ]);
    const [stored] = await modes(server.store);
    const local = stored!.mode === "local";
    expect("mode" in start && start.mode === "local").toBe(local);
    expect((await owners(server.store)).filter((row) => row.source === "local")).toHaveLength(
      local ? 1 : 0,
    );
    expect(await count(server.store, "workspace")).toBe(1);
  });
});

describe("a local Paws", () => {
  test("opens without sign-in for one owner, also when two first visits come at once", async () => {
    const paws = await started(localEnv(await migratedHome()));
    const visits = await Promise.all([openLocalPaws(paws.server), openLocalPaws(paws.server)]);
    for (const { session, request } of visits) {
      expect(session).toMatchObject({
        mode: "local",
        signIn: null,
        role: "admin",
        user: { name: "Owner", email: "owner@paws.invalid" },
        setup: { repositories: 0, complete: true },
      });
      expect((await request("/api/issues")).status).toBe(200);
      expect((await request("/api/settings/doctor")).status).toBe(200);
    }
    expect(visits[0]!.session.userId).toBe(visits[1]!.session.userId);
    expect(await owners(paws.store)).toEqual([OWNER]);
  }, 60_000);

  test("answers nothing without the owner's session or from another address", async () => {
    const paws = await started(localEnv(await migratedHome()));
    const { origin, request, session } = await openLocalPaws(paws.server);
    for (const path of ["/api/issues", "/api/settings/doctor", "/api/settings/issue-sources"])
      expect((await fetch(origin + path, { headers: ownPage(origin) })).status).toBe(401);
    const elsewhere = { headers: { host: "paws.example" } };
    expect((await fetch(`${origin}/api/auth/session`, elsewhere)).status).toBe(403);
    expect((await request("/api/issues", elsewhere)).status).toBe(403);
    const token = (await issueWorkspaceSession(paws.store, { ...session, now: Date.now() })).token;
    const open = (cookie: string) =>
      fetch(`${origin}/api/issues`, { headers: { ...ownPage(origin), cookie } }).then(
        (answer) => answer.status,
      );
    expect(await open(`${LOCAL_WORKSPACE_COOKIE}=${token}`)).toBe(200);
    expect(await open(`${WORKSPACE_COOKIE}=${token}`)).toBe(401);
  }, 60_000);

  test("keeps its owner after a restart, also without the setting", async () => {
    const env = localEnv(await migratedHome());
    const first = await started(env);
    const { session } = await openLocalPaws(first.server);
    await first.stop();
    const { PAWS_SIGN_IN: _setting, ...without } = env;
    for (const restart of [env, without]) {
      const again = await started(restart as Record<string, string>);
      expect((await openLocalPaws(again.server)).session).toMatchObject({
        mode: "local",
        userId: session.userId,
        workspaceId: session.workspaceId,
      });
      expect(await owners(again.store)).toEqual([OWNER]);
      await again.stop();
    }
  }, 90_000);

  test("keeps its owner when the last membership check is long ago", async () => {
    const db = await store();
    await decide(db, { now: 1 });
    const { access } = startLocalWorkspaceAccess({ store: db });
    const answer = await (await access).handle(new Request("http://127.0.0.1/api/auth/session"));
    expect(answer?.status).toBe(200);
    expect(await answer!.json()).toMatchObject({ mode: "local", role: "admin" });
  });

  test("refuses to connect GitHub, in the API too", async () => {
    const paws = await started(localEnv(await migratedHome()));
    const { request } = await openLocalPaws(paws.server);
    const post = (path: string, method = "POST") =>
      request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId: "client", clientSecret: "fixture" }),
      });
    for (const path of [
      "/api/settings/issue-sources/github/connect",
      "/api/settings/issue-sources/github-issues/connect",
      "/api/workspaces/github-app",
      "/api/workspaces/github-app/webhook-secret",
      "/api/workspaces/github-connect",
      "/api/workspaces/github-setup",
      "/api/workspaces/invites",
    ]) {
      const answer = await post(path);
      expect([path, answer.status]).toEqual([path, 409]);
      expect(((await answer.json()) as { error: string }).error).toContain("This Paws is local");
    }
    for (const path of ["/auth/linear", "/auth/github", "/setup?token=x", "/onboard/x"])
      expect((await request(path, { redirect: "manual" })).status).toBe(404);
    expect(await modes(paws.store)).toEqual([{ mode: "local" }]);
    expect(await count(paws.store, "issue_source_install")).toBe(0);
  }, 60_000);
});

describe("a start that is refused", () => {
  test("a connected Paws refuses the local setting and says why", async () => {
    const home = await migratedHome();
    await withHomeStore(home, (db) => githubSignIn(db, home));
    rmSync(join(home, "secrets"), { recursive: true, force: true });
    expect(await startError(localEnv(home))).toContain(
      "already connected to Linear or GitHub, so it can't open as local",
    );
  }, 60_000);

  test("a stored sign-in file refuses the local setting", async () => {
    const home = await migratedHome();
    const secrets = join(home, "secrets");
    mkdirSync(secrets, { recursive: true, mode: 0o700 });
    writeSecretFile(join(secrets, "github-app.json"), "{}");
    expect(await startError(localEnv(home))).toContain("github-app.json is set or saved");
    await withHomeStore(home, async (db) => expect(await modes(db)).toEqual([]));
  }, 60_000);

  test("a set credential refuses the local setting, also after Paws opened as local", async () => {
    const env = localEnv(await migratedHome());
    const credential = { PAWS_GITHUB_CLIENT_ID: "client" };
    expect(await startError({ ...env, ...credential })).toContain(
      "PAWS_GITHUB_CLIENT_ID is set or saved",
    );
    await (await started(env)).stop();
    expect(await startError({ ...env, ...credential })).toContain(
      "PAWS_GITHUB_CLIENT_ID is set or saved",
    );
  }, 60_000);

  test("retired Linear client variables do not prevent local startup", async () => {
    const env = localEnv(await migratedHome());
    const client = { LINEAR_CLIENT_ID: "client", LINEAR_CLIENT_SECRET: "fixture-secret" };
    expect(await startError({ ...env, ...client })).toBe("started");
  }, 60_000);

  test("a webhook port without the local setting is refused", async () => {
    const env = { PAWS_WEBHOOK_PORT: "0", PAWS_WEBHOOK_URL: "https://paws.example" };
    const { PAWS_SIGN_IN: _, ...open } = localEnv(await migratedHome());
    expect(await startError({ ...open, ...env })).toContain(
      "PAWS_WEBHOOK_PORT is only for a local Paws",
    );
  }, 60_000);

  test("the setting with a public dashboard is refused before the database opens", async () => {
    const home = tempHome();
    expect(
      await startError({
        ...localEnv(home),
        PAWS_PUBLIC_DASHBOARD: "1",
        PAWS_PUBLIC_TLS: "proxy",
        PAWS_PUBLIC_URL: "https://paws.example",
      }),
    ).toContain("PAWS_SIGN_IN=local has no sign-in");
    expect(await Bun.file(join(home, "pglite/PG_VERSION")).exists()).toBe(false);
  });

  test("a database that can't be read stops the start", async () => {
    const home = await migratedHome();
    writeFileSync(join(home, "pglite/PG_VERSION"), "not a database");
    expect(await startError(localEnv(home))).not.toBe("started");
  }, 60_000);
});

describe("a connected Paws without its sign-in", () => {
  const everyRequestIsClosed = async (server: Awaited<ReturnType<typeof started>>["server"]) => {
    const origin = `http://127.0.0.1:${server.port}`;
    expect((await fetch(`${origin}/health`)).status).toBe(200);
    for (const path of ["/", "/dashboard", "/api/auth/session", "/api/issues", "/webhooks/github"])
      expect([path, (await fetch(origin + path)).status]).toEqual([path, 503]);
    const write = await fetch(`${origin}/api/settings/agents`, {
      method: "PUT",
      headers: { origin, "content-type": "application/json" },
      body: "{}",
    });
    expect(write.status).toBe(503);
    expect(write.headers.getSetCookie()).toEqual([]);
  };

  test("lost settings give no session and allow no settings write", async () => {
    const home = await migratedHome();
    await withHomeStore(home, (db) => githubSignIn(db, home));
    const { PAWS_SIGN_IN: _setting, ...env } = localEnv(home);
    const paws = await started(env as Record<string, string>);
    await everyRequestIsClosed(paws.server);
    expect(await count(paws.store, "workspace_user")).toBe(2);
  }, 60_000);

  test("an empty Paws without any choice opens nothing either, and stores no mode", async () => {
    const { PAWS_SIGN_IN: _setting, ...env } = localEnv(await migratedHome());
    const paws = await started(env as Record<string, string>);
    await everyRequestIsClosed(paws.server);
    expect(await modes(paws.store)).toEqual([]);
  }, 60_000);

  test("a provider that is down gives no session and allows no settings write", async () => {
    const home = await migratedHome();
    await withHomeStore(home, (db) => githubSignIn(db, home));
    const paws = await started({
      ...localEnv(home),
      PAWS_SIGN_IN: "github",
      PAWS_PUBLIC_DASHBOARD: "1",
      PAWS_PUBLIC_TLS: "proxy",
      PAWS_PUBLIC_URL: "https://paws.example",
    });
    const ask = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${paws.server.port}${path}`, {
        redirect: "manual",
        ...init,
        headers: { host: "paws.example", ...(init.headers as Record<string, string>) },
      });
    const session = await ask("/api/auth/session");
    expect(session.status).toBe(401);
    expect(session.headers.getSetCookie()).toEqual([]);
    expect((await ask("/api/issues")).status).toBe(401);
    const write = await ask("/api/settings/agents", {
      method: "PUT",
      headers: { origin: "https://paws.example", "content-type": "application/json" },
      body: "{}",
    });
    expect([401, 403]).toContain(write.status);
    expect(await modes(paws.store)).toEqual([{ mode: "connected" }]);
  }, 60_000);
});
