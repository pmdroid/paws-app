import "./quiet-journal";
import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  copyLinearStateToPluginSteps,
  recordLinearInstallation,
  revokeLinearInstallation,
  type Db,
} from "../src/db";
import { startPaws, type PawsProcess } from "../src/index";
import { linearSignInSecrets, saveLinearSignInSteps } from "../src/linear";
import { createAdminLink, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { migratedHome, withHomeStore } from "./helpers";

const ORIGIN = "https://paws.example";
const cleanups: (() => Promise<unknown> | void)[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PEOPLE = [
  ["ada", "admin"],
  ["cy", "member"],
] as const;

/* A Paws that signs in with Linear: a workspace, an admin, a member and the saved app sign-in. */
async function installation(
  options: { change?: (db: Db) => Promise<unknown>; lostKey?: boolean; expiresAtMs?: number } = {},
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
        token: {
          accessToken: "fake-access",
          refreshToken: "fake-refresh",
          expiresAtMs: options.expiresAtMs ?? 0,
          scope: "read,write",
          actor: "app",
        },
        installation: { organizationId: "org", organizationName: "Org", appUserId: "app" },
        secrets: linearSignInSecrets(join(home, options.lostKey ? "lost-secrets" : "secrets")),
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

/* Linear answers every request with this status. */
function linearAnswers(status: number, body: unknown = {}) {
  globalThis.fetch = Object.assign(async () => Response.json(body, { status }), {
    preconnect: () => undefined,
  });
}

async function open(home: string) {
  const paws: PawsProcess = await startPaws({
    PAWS_HOME: home,
    PAWS_HOST: "127.0.0.1",
    PAWS_PORT: "0",
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_TLS: "proxy",
    PAWS_PUBLIC_URL: ORIGIN,
    LINEAR_CLIENT_ID: "client",
    LINEAR_CLIENT_SECRET: "fake-secret",
  });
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
  /* The link that `paws admin-link` prints, opened in a browser without a session. */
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
  return { get, session, alerts, adminLink };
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

test("after Linear removes the app, Paws still starts, and only admins stay in", async () => {
  const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
  const { home, cookies } = await installation({
    change: async (db) => {
      const seen = { sessionId: "session", teamId: "team", observedAtMs: 1 };
      await recordLinearInstallation(db, { ...scope, ...seen });
      await revokeLinearInstallation(db, { ...scope, eventKey: "revoked", createdAtMs: 2 });
    },
  });
  linearAnswers(401);
  const paws = await open(home);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ onboarding: true, reconnect: true });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
});

test("a saved Linear sign-in that can't be decrypted turns Linear off and keeps the workspace open", async () => {
  const { home, cookies } = await installation({ lostKey: true });
  linearAnswers(503);
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  cleanups.push(() => errors.mockRestore());
  const paws = await open(home);
  expect(errors.mock.calls.flat().join("\n")).toContain("can't read its saved Linear sign-in");
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  expect(await paws.alerts(cookies.ada)).toMatchObject([{ id: "linear_outage:unreadable" }]);
});
