import "./quiet-journal";
import { afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { copyLinearStateToPluginSteps, type Db } from "../src/db";
import { startPaws, type PawsProcess } from "../src/index";
import { linearSignInSecrets, saveLinearSignInSteps } from "../src/linear";
import { createAdminLink, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { migratedHome, withHomeStore } from "./helpers";

export const ORIGIN = "https://paws.example";
const cleanups: (() => Promise<unknown> | void)[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export const TOKEN = {
  accessToken: "fake-access",
  refreshToken: "fake-refresh",
  scope: "read,write",
  actor: "app",
} as const;
const PEOPLE = [
  ["ada", "admin"],
  ["cy", "member"],
] as const;

/* Why: A Paws that already signs in with Linear: an admin, a member and the session of each. */
export async function linearInstallation(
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

export function linearAnswers(status: number, body: unknown = {}) {
  globalThis.fetch = Object.assign(async () => Response.json(body, { status }), {
    preconnect: () => undefined,
  });
}

export async function openInstallation(home: string) {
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
