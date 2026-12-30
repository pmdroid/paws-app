import { afterEach, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { itemWorkspaceGitHubMembers, type Db } from "../src/db";
import { migratedHome } from "./helpers";
import { installPackage, PUBLIC, startLocalPaws } from "./local-paws-process";
import { sqlRows } from "./pglite";
import { githubDeliveryRows } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const SECRET = "fake-webhook-secret";
const APP = "/api/workspaces/github-app";
const SETUP = "/api/workspaces/repository-setup";
const PLUGINS = "/api/settings/plugins";
const PRESS = `${PLUGINS}/actions`;
const GITHUB = "code-host:github";
const ISSUES = "issue-provider:github-issues";
const REPOSITORY = "acme/widgets";
const OWNER = { id: 42, login: "ada", type: "User", name: "Ada" };
const STRANGER = { id: 51, login: "bob", type: "User", name: "Bob" };
const realFetch = globalThis.fetch;
const key = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  globalThis.fetch = realFetch;
});

/* Why: GitHub is simulated. This computer's own addresses are real, and any other address answers 503. */
function outside() {
  const root = `/repos/${REPOSITORY}`;
  const all = { contents: "write", pull_requests: "write", checks: "write", issues: "write" };
  const installation = {
    id: 8,
    app_id: 9,
    account: { login: "acme" },
    suspended_at: null,
    permissions: all,
    events: ["issues"],
  };
  const repository = {
    id: 55,
    full_name: REPOSITORY,
    has_issues: true,
    default_branch: "main",
    private: true,
    permissions: { pull: true, push: true },
  };
  const people = [OWNER, STRANGER];
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    if (url.href === "https://github.com/login/oauth/access_token") {
      const form = new URLSearchParams(String(init?.body));
      if (
        form.get("redirect_uri")?.endsWith("/auth/github-attribution/callback") &&
        form.get("client_secret") !== "edited-secret"
      )
        return Response.json({ error: "invalid_client" }, { status: 401 });
      return Response.json({ access_token: "ghu_fixture", scope: "", token_type: "bearer" });
    }
    if (url.origin !== "https://api.github.com") return Response.json({}, { status: 503 });
    const path = url.pathname;
    if (path === "/user") return Response.json(OWNER);
    if (path === "/app") return Response.json({ id: 9, client_id: "client", slug: "paws-ada" });
    if (path === "/user/installations")
      return Response.json({ total_count: 1, installations: [installation] });
    if (path === "/user/installations/8/repositories")
      return Response.json({ total_count: 1, repositories: [repository] });
    if (path === "/app/installations/8/access_tokens")
      return Response.json(
        {
          token: "ghs_fixture",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          repository_selection: "selected",
          repositories: [{ name: "widgets", full_name: REPOSITORY }],
          permissions: { ...JSON.parse(String(init?.body)).permissions, metadata: "read" },
        },
        { status: 201 },
      );
    if (path === `${root}/installation`) return Response.json(installation);
    if (path === root) return Response.json(repository);
    const person = people.find(({ id }) => path === `/user/${id}`);
    if (person) return Response.json(person);
    // Why: Bob may write to the repository on GitHub too, so only the link tells the two apart.
    const writer = people.find(({ login }) => path === `${root}/collaborators/${login}/permission`);
    if (writer) return Response.json({ user: writer, permission: "write" });
    const issue = new RegExp(`^${root}/issues/(\\d+)$`).exec(path);
    if (issue && (init?.method ?? "GET") === "GET")
      return Response.json(issueRow(Number(issue[1])));
    if (/\/(labels|comments)$/.test(path)) return Response.json([]);
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  globalThis.fetch = Object.assign(answer, { preconnect: () => undefined });
}

const issueRow = (number: number) => ({
  id: 900 + number,
  number,
  title: "Count the widgets",
  body: "Write the count to widgets.txt.",
  labels: [{ name: "paws:start" }],
  state: "open",
  updated_at: new Date().toISOString(),
});

function labeled(number: number, sender: typeof OWNER, secret = SECRET): RequestInit {
  const body = JSON.stringify({
    action: "labeled",
    label: { name: "paws:start" },
    installation: { id: 8 },
    repository: { id: 55, full_name: REPOSITORY },
    issue: issueRow(number),
    sender,
  });
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": `delivery-${number}`,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  };
}

async function start(home: string, env: Record<string, string> = {}) {
  const paws = await startLocalPaws(home, env);
  cleanup.push(paws.stop);
  const read = async (path: string) => {
    const response = await paws.request(path);
    return { status: response.status, body: await response.json() };
  };
  /* Why: What a browser does with the page that a callback answers: it opens the same address again, now from Paws. */
  async function comeBack(authorizeUrl: unknown, cookie?: string) {
    const bounced = await paws.sentBack(String(authorizeUrl), cookie);
    expect(bounced.status).toBe(200);
    expect(bounced.headers.getSetCookie()).toEqual([]);
    const target = /content="0;url=([^"]+)"/.exec(await bounced.text())![1]!;
    const headers: Record<string, string> = cookie ? { cookie: `${paws.cookie}; ${cookie}` } : {};
    const done = await paws.request(target.replaceAll("&amp;", "&"), {
      redirect: "manual",
      headers,
    });
    return { status: done.status, location: done.headers.get("location") };
  }
  return { ...paws, read, comeBack };
}
type Paws = Awaited<ReturnType<typeof start>>;

async function connectGitHub(paws: Paws) {
  const app = {
    appId: "9",
    clientId: "client",
    clientSecret: "fake-secret",
    privateKeyPem: key,
    webhookSecret: SECRET,
  };
  expect((await paws.act(APP, { ...app, clientId: "other" })).status).toBe(400);
  expect((await paws.read(APP)).body).toMatchObject({ configured: false });
  expect(await paws.act(APP, app)).toMatchObject({ status: 200, body: { configured: true } });
  const edit = { appId: app.appId, clientId: app.clientId };
  expect((await paws.act(APP, { ...edit, webhookSecret: "different" })).status).toBe(409);
  expect((await paws.act(APP, { ...edit, clientId: "other" })).status).toBe(409);
  const saved = await paws.act(APP, { ...edit, clientSecret: "edited-secret" });
  expect(saved.body).toEqual({ configured: true });
  expect(saved.cookies).toEqual([]);
  const status = (await paws.read(APP)).body;
  expect(status).toMatchObject({
    ...edit,
    configured: true,
    needsPrivateKey: false,
    needsWebhookSecret: false,
  });
  expect(JSON.stringify(status)).not.toMatch(
    /fake-secret|edited-secret|fake-webhook-secret|PRIVATE KEY/,
  );
  expect((await paws.request("/auth/github", { redirect: "manual" })).status).toBe(404);
  const { body } = await paws.act(SETUP);
  expect(await paws.comeBack(body.authorizationUrl)).toEqual({
    status: 303,
    location: `${paws.origin}/dashboard/workspace/plugins/code-host/github`,
  });
  const setup = (await paws.read(SETUP)).body as {
    setupId: string;
    installationId: string;
    teams: { id: string }[];
  };
  const mappings = [{ repository: REPOSITORY, teamId: setup.teams[0]!.id }];
  const { setupId, installationId } = setup;
  expect(await paws.act(SETUP, { setupId, installationId, mappings }, "PUT")).toMatchObject({
    status: 200,
  });
}

async function linkOwner(paws: Paws) {
  const { status, body, cookies } = await paws.act(PRESS, { pluginId: GITHUB, action: "link" });
  expect(status).toBe(200);
  const cookie = cookies[0]!.split(";")[0]!;
  expect(cookies[0]).not.toContain("Secure");
  expect(await paws.comeBack((body.result as { url: string }).url, cookie)).toEqual({
    status: 303,
    location: `${paws.origin}/dashboard/settings/connections`,
  });
}

const work = (db: Db) =>
  sqlRows<{ id: string; title: string; state: string; owner: string; repository: string }>(
    db,
    "SELECT i.id, title, state, owner_user_id AS owner, s.repository FROM work_item i JOIN work_start s ON s.item_id = i.id",
  );
const outcome = async (db: Db, number: number) =>
  (
    await sqlRows<{ outcome: string | null }>(
      db,
      `SELECT outcome FROM issue_provider_event WHERE external_id = '${REPOSITORY}#${number}'`,
    )
  )[0]?.outcome;

test("a local Paws connects GitHub without a sign-in, and only its linked owner starts work from an issue", async () => {
  outside();
  const home = await migratedHome();
  await installPackage(home, "github");
  await installPackage(home, "github-issues");
  let paws = await start(home);
  expect((await paws.read(APP)).body).toMatchObject({
    configured: false,
    webhookUrl: `${PUBLIC}/webhooks/github`,
  });
  await connectGitHub(paws);
  await paws.stop();

  paws = await start(home);
  expect(paws.session).toMatchObject({ mode: "local", signIn: null, setup: { repositories: 1 } });
  const on = { takeIssues: true };
  const change = { pluginId: ISSUES, repository: REPOSITORY, expectedRevision: 0, values: on };
  const confirm = async (secret: string) => {
    const body = JSON.stringify({ zen: "Paws", hook_id: 10, installation: { id: 8 } });
    return (
      await fetch(paws.webhooks + "/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "ping",
          "x-github-delivery": "setup-probe",
          "x-hub-signature-256":
            "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
        },
        body,
      })
    ).status;
  };
  expect(await confirm("another-secret")).toBe(401);
  expect((await paws.act(`${PLUGINS}/values`, change, "PUT")).status).toBe(400);
  expect(await confirm(SECRET)).toBe(200);
  expect(await work(paws.store)).toEqual([]);
  expect(await paws.act(`${PLUGINS}/values`, change, "PUT")).toMatchObject({
    status: 200,
    body: { note: "Starts after a restart." },
  });
  await paws.stop();

  paws = await start(home);
  const listed = (await paws.read(PLUGINS)).body as {
    entries: { id: string; repository?: { rows: object[] } }[];
  };
  expect(listed.entries.find(({ id }) => id === ISSUES)?.repository?.rows).toEqual([
    { repository: REPOSITORY, revision: 1, values: on },
  ]);
  const deliver = async (number: number, sender: typeof OWNER, secret?: string) =>
    (await fetch(`${paws.webhooks}/webhooks/github`, labeled(number, sender, secret))).status;

  // Security: Whoever comes in from outside gets the signed webhook and nothing else of GitHub's setup.
  const callback = "/auth/github-app/callback?code=code&state=state";
  for (const path of [APP, SETUP, PRESS, PLUGINS, callback, "/dashboard"]) {
    expect([path, (await fetch(`${paws.webhooks}${path}`)).status]).toEqual([path, 404]);
    const headers = { "tailscale-funnel-request": "?1" };
    expect([path, (await paws.request(path, { headers })).status]).toEqual([path, 403]);
  }

  const before = await githubDeliveryRows(paws.store);
  expect(await deliver(1, OWNER, "another-secret")).toBe(401);
  expect(await githubDeliveryRows(paws.store)).toEqual(before);

  expect(await deliver(2, OWNER)).toBe(200);
  await waitFor(async () => (await outcome(paws.store, 2)) === "refused");
  expect(await work(paws.store)).toEqual([]);

  await linkOwner(paws);
  const { entries } = (await paws.read(PLUGINS)).body as {
    entries: { id: string; member?: { status: unknown } }[];
  };
  expect(entries.find(({ id }) => id === GITHUB)?.member?.status).toEqual({
    connected: true,
    facts: [
      { name: "Linked account", text: "@ada" },
      { name: "Public name for credit", text: "Ada" },
    ],
  });

  expect(await deliver(3, STRANGER)).toBe(200);
  await waitFor(async () => (await outcome(paws.store, 3)) === "refused");
  expect(await work(paws.store)).toEqual([]);

  expect(await deliver(4, OWNER)).toBe(200);
  await waitFor(async () => (await work(paws.store)).length === 1);
  const { userId } = paws.session;
  const [item] = await work(paws.store);
  expect(item).toMatchObject({
    title: "Count the widgets",
    state: "queued",
    owner: userId,
    repository: REPOSITORY,
  });
  // Why: These are the accounts whose pull request comments reach the agent.
  const heard = () => itemWorkspaceGitHubMembers(paws.store, item!.id);
  expect(await heard()).toEqual([{ id: OWNER.id, login: OWNER.login }]);

  expect((await paws.act(PRESS, { pluginId: GITHUB, action: "unlink" })).status).toBe(200);
  expect(await heard()).toEqual([]);
  expect(await deliver(5, OWNER)).toBe(200);
  await waitFor(async () => (await outcome(paws.store, 5)) === "refused");
  expect(await work(paws.store)).toHaveLength(1);
}, 180_000);
