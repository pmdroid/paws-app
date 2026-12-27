import { afterAll, expect, test } from "bun:test";
import { listRepositoryCatalogSteps, replaceRepositoryCatalogSteps, type Db } from "../src/db";
import { useLinearEngine } from "../src/linear";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { githubSignIn } from "./github-sign-in";
import { migratedHome, withHomeStore } from "./helpers";
import { linearFromSource } from "./linear-engine";
import { openInstallation, ORIGIN } from "./linear-installation";
import { installPackagedPlugin, storePlugin } from "./packaged-plugin";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

afterAll(() => useLinearEngine(linearFromSource));

const PLUGIN = "@pmdroid/paws-plugin-github";
const PACKAGES = "/api/settings/plugin-packages";
const env = { PAWS_SIGN_IN: "github", LINEAR_CLIENT_ID: "", LINEAR_CLIENT_SECRET: "" };
type Opened = Awaited<ReturnType<typeof openInstallation>>;

async function installation() {
  const home = await migratedHome();
  const cookies = await withHomeStore(home, async (db) => {
    const { principal, member } = await githubSignIn(db, home);
    const session = async ({ workspaceId, userId }: typeof principal) => {
      const { token } = await issueWorkspaceSession(db, { workspaceId, userId, now: Date.now() });
      return `${WORKSPACE_COOKIE}=${token}`;
    };
    const { workspaceId } = principal;
    return { workspaceId, admin: await session(principal), member: await session(member) };
  });
  return { home, cookies };
}

const connect = (db: Db, workspaceId: string) =>
  seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId, repository: "demo/web", teamId: workspaceId }),
    (q) =>
      q.orm.insert(q.t.workspaceGithubConnection).values({
        ...{ workspaceId, installationId: "55", secretId: "fake" },
        repositories: '["demo/web"]',
      }),
  );

const read = async (paws: Opened, cookie: string) =>
  (await (await paws.get(PACKAGES, cookie)).json()) as Record<
    "available" | "moved" | "plugins",
    { id: string }[]
  >;

async function remove(paws: Opened, cookie: string) {
  const { csrfToken } = (await paws.session(cookie)) as { csrfToken: string };
  const headers = { cookie, origin: ORIGIN, "x-paws-csrf": csrfToken };
  const response = await paws.server.fetch(
    new Request(ORIGIN + PACKAGES, {
      method: "DELETE",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ package: PLUGIN }),
    }),
  );
  return { status: response.status, body: JSON.stringify(await response.json()) };
}

test("a new Paws lets its admin in to install GitHub, and members wait for repositories", async () => {
  const { home, cookies } = await installation();
  const paws = await openInstallation(home, env);
  const empty = { repositories: 0, complete: false };
  expect(await paws.session(cookies.admin)).toMatchObject({
    codeHostMissing: true,
    setup: { ...empty, complete: true },
  });
  expect(await paws.session(cookies.member)).toMatchObject({ codeHostMissing: true, setup: empty });
  expect((await paws.get("/api/setup", cookies.admin)).status).toBe(200);
  expect(await (await paws.get("/api/setup", cookies.admin)).json()).toMatchObject({
    plugins: { codeHost: "missing" },
  });
  expect((await read(paws, cookies.admin)).available.map(({ id }) => id)).toContain("github");
  await installPackagedPlugin(paws.store, "github");
  expect(await (await paws.get("/api/setup", cookies.admin)).json()).toMatchObject({
    plugins: { codeHost: "restart" },
  });
  await paws.stop();

  const again = await openInstallation(home, env);
  const session = await again.session(cookies.admin);
  expect(session).toMatchObject({ setup: empty });
  expect(session).not.toHaveProperty("codeHostMissing");
});

test("connected repositories stay while GitHub is missing, and after it is removed", async () => {
  const { home, cookies } = await installation();
  await withHomeStore(home, (db) => connect(db, cookies.workspaceId));
  const paws = await openInstallation(home, env);
  for (const cookie of [cookies.admin, cookies.member])
    expect(await paws.session(cookie)).toMatchObject({
      setup: { repositories: 1, complete: true },
    });
  expect((await read(paws, cookies.admin)).moved).toMatchObject([
    { id: "github", package: PLUGIN },
  ]);
  await installPackagedPlugin(paws.store, "github");
  await paws.stop();

  const again = await openInstallation(home, env);
  expect(await again.session(cookies.admin)).toMatchObject({ setup: { repositories: 1 } });
  expect((await read(again, cookies.admin)).plugins).toMatchObject([
    { package: PLUGIN, state: "running" },
  ]);
  // Why: Removing the plugin keeps the connection, so the work can go on once it is back.
  expect((await remove(again, cookies.admin)).status).toBe(200);
  expect((await read(again, cookies.admin)).moved).toMatchObject([{ id: "github" }]);
});

test("the saved repositories stay while no code host runs", async () => {
  const { home, cookies } = await installation();
  const entry = { owner: "demo", repo: "web", remoteUrl: "https://github.com/demo/web.git" };
  await withHomeStore(home, async (db) => {
    await connect(db, cookies.workspaceId);
    await db.transaction((q) =>
      replaceRepositoryCatalogSteps(q, [{ ...entry, defaultBranch: "main" }], 1),
    );
  });
  const paws = await openInstallation(home, env, { refreshRepositories: true });
  const refreshed = async () =>
    (await paws.store.run((q) => q.all(q.orm.select().from(q.t.job)))).some(
      ({ queue, fireCount }) => queue === "repository.catalog.refresh" && fireCount > 0,
    );
  await waitFor(refreshed);
  expect(await paws.store.run(listRepositoryCatalogSteps)).toMatchObject([entry]);
});

test("a GitHub package made for another Paws doesn't run, and says so", async () => {
  const { home, cookies } = await installation();
  await withHomeStore(home, async (db) => {
    const code = new TextEncoder().encode(
      `export default () => ({ definition: { kind: "code-host", name: "github", apiVersion: 1,
        implementationVersion: "9.0.0", needs: [] },
        label: "GitHub", connect() {}, disconnect() {}, host() {} });`,
    );
    const sha256 = new Bun.CryptoHasher("sha256").update(code).digest("hex");
    const described = { id: "github", kind: "code-host", label: "GitHub", apiVersion: 1 };
    const manifest = {
      format: 1,
      package: PLUGIN,
      version: "9.0.0",
      needs: [],
      entry: "plugin.js",
    };
    await storePlugin(db, { ...manifest, ...described, sha256 }, code);
  });
  const paws = await openInstallation(home, env);
  expect(await paws.session(cookies.admin)).toMatchObject({ codeHostMissing: true });
  const [plugin] = (await read(paws, cookies.admin)).plugins;
  expect(plugin).toMatchObject({ state: "failed" });
  expect(JSON.stringify(plugin)).toContain("can't use this version of GitHub");
});
