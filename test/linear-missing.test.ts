import { expect, test } from "bun:test";
import { join } from "node:path";
import { githubSignIn } from "./github-sign-in";
import { migratedHome, withHomeStore } from "./helpers";
import { installLinear, linearInstallation, openInstallation, ORIGIN } from "./linear-installation";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";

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
  const { home, cookies } = await linearInstallation(null);
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.admin)).toMatchObject({ role: "admin" });
  expect(await paws.session(cookies.member)).toMatchObject({ role: "member" });
  expect(await paws.adminLink()).toMatchObject({ role: "admin" });
  expect((await paws.get("/health")).status).toBe(200);
  expect(await paws.alerts(cookies.admin)).toEqual([]);
});

test("when the installed Linear can't start, Paws opens without it", async () => {
  const linear = () => 'throw new Error("broken");';
  const { home, cookies } = await linearInstallation(linear);
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.member)).toMatchObject({ role: "member" });
  const { plugins } = await read(paws, "/api/settings/plugin-packages", cookies.admin);
  expect(plugins).toMatchObject([{ package: PLUGIN, state: "failed" }]);
});

test("an invalid webhook handler disables the package and leaves the workspace accessible", async () => {
  const { home, cookies } = await linearInstallation((code) => {
    const broken = code.replace(/async receive\(/, "receive:true,async invalid(");
    expect(broken).not.toBe(code);
    return broken;
  });
  const paws = await openInstallation(home);
  expect(await paws.session(cookies.admin)).toMatchObject({ role: "admin", linearMissing: true });
  const { plugins } = await read(paws, "/api/settings/plugin-packages", cookies.admin);
  expect(plugins).toMatchObject([{ package: PLUGIN, state: "failed" }]);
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
  const paws = await openInstallation(home, env);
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
  const again = await openInstallation(home, env);
  expect(await trackers(again, cookie)).toContain("linear");
});
