import "./quiet-journal";
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  copyLinearStateToPluginSteps,
  restoreIssueSourceInstallSteps,
  revokeIssueSourceInstallSteps,
  type Db,
} from "../src/db";
import { startPaws, type PawsProcess } from "../src/index";
import {
  linearSignInInstallSteps,
  linearSignInSecrets,
  saveLinearSignInSteps,
} from "../src/linear";
import { createAdminLink, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { migratedHome, withHomeStore } from "./helpers";

const ORIGIN = "https://paws.example";
const cleanups: (() => Promise<unknown> | void)[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOKEN = {
  accessToken: "fake-access",
  refreshToken: "fake-refresh",
  scope: "read,write",
  actor: "app",
} as const;
const PEOPLE = [
  ["ada", "admin"],
  ["cy", "member"],
] as const;

async function installation(
  options: { change?: (db: Db) => Promise<unknown>; expiresAtMs?: number } = {},
) {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const now = Date.now();
  const cookies = await withHomeStore(home, async (db) => {
    await db.transaction(function* (q) {
      const { workspace, workspaceUser, workspaceMember } = q.t;
      yield* q.exec(
        q.orm
          .insert(workspace)
          .values({ id: "ws", linearOrganizationId: "org", name: "Org", createdAt: 1 }),
      );
      for (const [id, role] of PEOPLE) {
        const email = `${id}@example.com`;
        yield* q.exec(
          q.orm.insert(workspaceUser).values({ id, linearUserId: `linear-${id}`, name: id, email }),
        );
        const member = { workspaceId: "ws", userId: id, role, source: "manual" as const };
        yield* q.exec(
          q.orm.insert(workspaceMember).values({ ...member, active: 1, checkedAt: now }),
        );
      }
      const installId = yield* copyLinearStateToPluginSteps(q, "ws", 1);
      yield* saveLinearSignInSteps(q, {
        installId: installId!,
        token: { ...TOKEN, expiresAtMs: options.expiresAtMs ?? 0 },
        installation: { organizationId: "org", organizationName: "Org", appUserId: "app" },
        secrets: linearSignInSecrets(join(home, "secrets")),
        now: 1,
      });
    });
    await options.change?.(db);
    const session = async (userId: string) => {
      const { token } = await issueWorkspaceSession(db, { workspaceId: "ws", userId, now });
      return `${WORKSPACE_COOKIE}=${token}`;
    };
    return { ada: await session("ada"), cy: await session("cy") };
  });
  return { home, cookies };
}

function linearAnswers(status: number, body: unknown = {}) {
  globalThis.fetch = Object.assign(async () => Response.json(body, { status }), {
    preconnect: () => undefined,
  });
}

async function open(home: string) {
  const paws: PawsProcess = await startPaws(
    {
      PAWS_HOME: home,
      PAWS_HOST: "127.0.0.1",
      PAWS_PORT: "0",
      PAWS_PUBLIC_DASHBOARD: "1",
      PAWS_PUBLIC_TLS: "proxy",
      PAWS_PUBLIC_URL: ORIGIN,
      LINEAR_CLIENT_ID: "client",
      LINEAR_CLIENT_SECRET: "fake-secret",
    },
    { linearPlugin: true },
  );
  cleanups.push(() => paws.stop());
  await paws.ready;
  const get = (path: string, cookie = "") =>
    paws.server.fetch(new Request(new URL(path, ORIGIN).href, { headers: { cookie } }));
  const session = async (cookie = "") => {
    const response = await get("/api/auth/session", cookie);
    return (await response.json()) as Record<string, unknown>;
  };
  const alerts = async (cookie: string) =>
    ((await (await get("/api/alerts", cookie)).json()) as { id: string; detail: string }[]).filter(
      ({ id }) => id.startsWith("linear_outage:"),
    );
  const adminLink = async () => {
    const made = await createAdminLink(paws.store, {
      publicUrl: ORIGIN,
      person: null,
      now: Date.now(),
    });
    if ("error" in made) throw new Error(made.error);
    const response = await get(made.link);
    const cookie = response.headers.getSetCookie().find((c) => c.startsWith(WORKSPACE_COOKIE));
    return session(cookie?.split(";")[0]);
  };
  return { server: paws.server, store: paws.store, get, session, alerts, adminLink };
}

test("Paws opens its stored workspace while Linear is down, for people signed in and for an admin link", async () => {
  const { home, cookies } = await installation({ expiresAtMs: Date.now() + 3_600_000 });
  linearAnswers(503);
  const paws = await open(home);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada", role: "admin" });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  expect((await paws.get("/api/overview")).status).toBe(401);
});

test("when Linear refuses the saved sign-in, people signed in stay in and everyone else gets the reconnect page", async () => {
  const { home, cookies } = await installation();
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await open(home);
  expect(await paws.session()).toMatchObject({ onboarding: true, reconnect: true });
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  const [alert] = await paws.alerts(cookies.ada);
  expect(alert).toMatchObject({ id: "linear_outage:reconnect" });
  expect(alert?.detail).toContain(`${ORIGIN}/auth/linear`);
  const reconnecting = await paws.get("/auth/linear", cookies.ada);
  expect(reconnecting.status).toBe(303);
  expect(reconnecting.headers.get("location")).toContain("https://linear.app/oauth/authorize");
});

const removeApp = (db: Db) =>
  db.run(function* (q) {
    const install = yield* linearSignInInstallSteps(q);
    const now = Date.now();
    yield* revokeIssueSourceInstallSteps(q, install!.id, { revokedAt: now, now });
  });

test("after Linear removes the app, Paws still starts, only admins stay in, and they can reconnect", async () => {
  const { home, cookies } = await installation({ change: removeApp });
  linearAnswers(401);
  const paws = await open(home);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ onboarding: true, reconnect: true });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  expect(await paws.alerts(cookies.ada)).toMatchObject([{ id: "linear_outage:reconnect" }]);
  const reconnecting = await paws.get("/auth/linear", cookies.ada);
  expect(reconnecting.headers.get("location")).toContain("https://linear.app/oauth/authorize");
});

test("when Linear removes the app while Paws runs, members are out until it is connected again", async () => {
  const { home, cookies } = await installation({ expiresAtMs: Date.now() + 3_600_000 });
  linearAnswers(503);
  const paws = await open(home);
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  await removeApp(paws.store);
  expect(await paws.session(cookies.cy)).toMatchObject({ onboarding: true, reconnect: true });
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  await paws.store.run(function* (q) {
    const install = yield* linearSignInInstallSteps(q);
    const grantStartedAt = Date.now() + 1;
    yield* restoreIssueSourceInstallSteps(q, install!.id, { grantStartedAt, now: grantStartedAt });
  });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
});

test("Paws takes up a sign-in that another Paws process saved", async () => {
  const { home, cookies } = await installation();
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await open(home);
  expect(await paws.session()).toMatchObject({ onboarding: true, reconnect: true });
  await paws.store.transaction(function* (q) {
    const install = yield* linearSignInInstallSteps(q);
    const secrets = linearSignInSecrets(join(home, "secrets"));
    yield* saveLinearSignInSteps(q, {
      ...{ installId: install!.id, installation: null, secrets, now: Date.now() + 1 },
      token: { ...TOKEN, accessToken: "fake-new", expiresAtMs: Date.now() + 3_600_000 },
    });
  });
  expect(await paws.session()).not.toHaveProperty("reconnect");
  expect(await paws.alerts(cookies.ada)).toEqual([]);
});

test("without Linear, health checks still answer, and Integrations refuses to disconnect the sign-in", async () => {
  const { home, cookies } = await installation({ change: removeApp });
  linearAnswers(401);
  const paws = await open(home);
  expect(await (await paws.get("/health")).json()).toHaveProperty("checks");
  const { csrfToken } = (await paws.session(cookies.ada)) as { csrfToken: string };
  const answer = await paws.server.fetch(
    new Request(`${ORIGIN}/api/settings/issue-sources/linear/disconnect`, {
      method: "POST",
      headers: { cookie: cookies.ada, origin: ORIGIN, "x-paws-csrf": csrfToken },
    }),
  );
  expect(answer.status).toBe(409);
  expect(await answer.json()).toMatchObject({ reason: "in_use" });
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
});
