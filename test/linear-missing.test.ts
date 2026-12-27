import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { revokeIssueSourceInstallSteps, type Db } from "../src/db";
import { linearSignInInstallSteps, useLinearEngine } from "../src/linear";
import { githubSignIn } from "./github-sign-in";
import { migratedHome, withHomeStore } from "./helpers";
import {
  INSTALLED_AUTHORIZE,
  installLinear,
  linearAnswers,
  linearInstallation,
  openInstallation,
  ORIGIN,
} from "./linear-installation";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";

afterAll(() => useLinearEngine(null));

const WITHOUT = { bundledLinear: false } as const;
const PLUGIN = "@pmdroid/paws-plugin-linear";
type Opened = Awaited<ReturnType<typeof openInstallation>>;

const read = async (paws: Opened, path: string, cookie: string) => {
  const response = await paws.get(path, cookie);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};
const trackers = async (paws: Opened, cookie: string) => {
  const { sources } = await read(paws, "/api/settings/issue-sources", cookie);
  return (sources as { source: string }[]).map(({ source }) => source);
};
const linearSettings = async (paws: Opened, cookie: string) => {
  for (const path of ["linear-client", "linear-client/webhook-secret", "linear-session"])
    expect((await paws.get(`/api/settings/${path}`, cookie)).status).toBe(404);
};
const delivery = (paws: Opened, path: string) =>
  paws.server.fetch(new Request(ORIGIN + path, { method: "POST", body: "{}" }));

test("without a Linear plugin, people signed in stay in and an admin link still works", async () => {
  const { home, cookies } = await linearInstallation();
  linearAnswers(503);
  const paws = await openInstallation(home, WITHOUT);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada", role: "admin" });
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  expect(await paws.adminLink()).toMatchObject({ userId: "ada" });
  expect(await paws.session()).toMatchObject({ linearMissing: true });
  expect((await paws.get("/")).status).toBeLessThan(400);
  expect((await paws.get("/api/overview")).status).toBe(503);
  expect((await paws.get("/auth/linear", cookies.ada)).status).toBe(503);
  expect((await paws.get("/health")).status).toBe(200);
  expect((await delivery(paws, "/webhooks/linear")).status).toBe(404);
  const [alert] = await paws.alerts(cookies.ada);
  expect(alert).toMatchObject({ id: "linear_outage:missing" });
  expect(alert?.detail).toContain(PLUGIN);
  expect(await trackers(paws, cookies.ada)).not.toContain("linear");
  await linearSettings(paws, cookies.ada);
  const { moved } = await read(paws, "/api/settings/plugin-packages", cookies.ada);
  expect(moved).toMatchObject([{ id: "linear", package: PLUGIN, bundled: false }]);
});

test("once Linear removed the app, a Paws without the plugin lets only admins in", async () => {
  const change = (db: Db) =>
    db.run(function* (q) {
      const install = yield* linearSignInInstallSteps(q);
      const now = Date.now();
      yield* revokeIssueSourceInstallSteps(q, install!.id, { revokedAt: now, now });
    });
  const { home, cookies } = await linearInstallation({ change });
  const paws = await openInstallation(home, WITHOUT);
  expect(await paws.session(cookies.ada)).toMatchObject({ userId: "ada" });
  expect(await paws.session(cookies.cy)).toMatchObject({ linearMissing: true });
});

test("an installed Linear signs people in without the bundled copy, and can't be removed while it does", async () => {
  const { home, cookies } = await linearInstallation({ change: (db) => installLinear(db) });
  linearAnswers(400, { error: "invalid_grant" });
  const paws = await openInstallation(home, WITHOUT);
  const signIn = await paws.get("/auth/linear", cookies.ada);
  expect(signIn.headers.get("location")).toContain(INSTALLED_AUTHORIZE);
  expect(await trackers(paws, cookies.ada)).toContain("linear");
  const { csrfToken } = (await paws.session(cookies.ada)) as { csrfToken: string };
  const removed = await paws.server.fetch(
    new Request(`${ORIGIN}/api/settings/plugin-packages`, {
      method: "DELETE",
      headers: {
        cookie: cookies.ada,
        origin: ORIGIN,
        "x-paws-csrf": csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ package: PLUGIN }),
    }),
  );
  expect(await removed.json()).toMatchObject({ error: expect.stringContaining("still connected") });
});

test("when the only copy of Linear can't start, Paws opens without it", async () => {
  const change = (db: Db) => installLinear(db, () => 'throw new Error("broken");');
  const { home, cookies } = await linearInstallation({ change });
  const paws = await openInstallation(home, WITHOUT);
  expect(await paws.session(cookies.cy)).toMatchObject({ userId: "cy" });
  const { plugins } = await read(paws, "/api/settings/plugin-packages", cookies.ada);
  expect(plugins).toMatchObject([{ package: PLUGIN, state: "failed" }]);
});

test("Paws says how to get the plugin when Linear sign-in is chosen for a new installation", async () => {
  const home = await migratedHome();
  const start = openInstallation(home, WITHOUT, { PAWS_SIGN_IN: "linear" });
  expect(start).rejects.toThrow("paws plugin install");
  await start.catch(() => null);
});

test("a new installation has no Linear route or setting until the plugin is installed", async () => {
  const home = await migratedHome();
  const cookie = await withHomeStore(home, async (db) => {
    const { principal } = await githubSignIn(db, join(home));
    const { workspaceId, userId } = principal;
    const { token } = await issueWorkspaceSession(db, { workspaceId, userId, now: Date.now() });
    return `${WORKSPACE_COOKIE}=${token}`;
  });
  const env = { PAWS_SIGN_IN: "github", LINEAR_CLIENT_ID: "", LINEAR_CLIENT_SECRET: "" };
  const paws = await openInstallation(home, WITHOUT, env);
  expect(await paws.session(cookie)).toMatchObject({ signIn: "github", linearMissing: true });
  await linearSettings(paws, cookie);
  expect(await trackers(paws, cookie)).not.toContain("linear");
  expect((await paws.get("/auth/linear")).status).toBe(404);
  expect((await delivery(paws, "/webhooks/linear")).status).toBe(404);
  expect(await paws.alerts(cookie)).toEqual([]);
  const { moved, plugins } = await read(paws, "/api/settings/plugin-packages", cookie);
  expect({ moved, plugins }).toEqual({ moved: [], plugins: [] });
  await installLinear(paws.store);
  await paws.stop();
  const again = await openInstallation(home, WITHOUT, env);
  expect(await trackers(again, cookie)).toContain("linear");
});
