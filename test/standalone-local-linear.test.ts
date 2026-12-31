import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db";
import { migratedHome } from "./helpers";
import { ownersFolder } from "./local-folder";
import { installPackage, PUBLIC, startLocalPaws } from "./local-paws-process";
import { sqlRows } from "./pglite";
import { trackerPage } from "./trackers";
import { waitFor } from "./wait-for";

const SECRET = "fake-webhook-secret";
const SOURCES = "/api/settings/issue-sources";
const realFetch = globalThis.fetch;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  globalThis.fetch = realFetch;
});

type Source = { source: string; state: string };

/* Why: Linear is simulated. This computer's own addresses are real, and any other address answers 503. */
function outside() {
  const said: string[] = [];
  const person = { id: "linear-ada" };
  const none = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  const organization = { id: "org", name: "Acme" };
  const answers: [string, (variables: Record<string, unknown>) => unknown][] = [
    ["PawsSourceInstallation", () => ({ viewer: { id: "app-user", app: true, organization } })],
    ["PawsSourceViewer", () => ({ viewer: { id: "app-user", app: true } })],
    [
      "PawsIdentifyMember",
      () => ({
        viewer: { id: person.id, active: true, app: false, name: "Ada", organization },
      }),
    ],
    [
      "PawsSourceUser",
      ({ id }) => ({
        user: { id, name: "Ada", email: "ada@example.com", active: true, app: false },
      }),
    ],
    [
      "PawsIssueDelegation",
      () => ({ issue: { delegate: { id: "app-user" }, state: { type: "started" } } }),
    ],
    [
      "query IntakePoll(",
      () => ({
        viewer: { id: "app-user" },
        issues: none,
        comments: none,
        agentSessions: none,
        agentActivities: none,
      }),
    ],
    [
      "issue(id",
      ({ id }) => ({
        issue: {
          id,
          identifier: "ENG-1",
          title: "Count the widgets",
          description: "Write the count to widgets.txt.",
          children: none,
          relations: none,
          inverseRelations: none,
        },
      }),
    ],
    ["AgentActivityByCallerId", () => ({ agentActivities: none })],
    ["query ArtifactAttachment(", () => ({ attachments: none })],
    [
      "mutation ArtifactAttachmentCreate",
      ({ input }) => {
        said.push(JSON.stringify(input));
        const made = input as { id: string; title: string; url: string; issueId: string };
        const attachment = { ...made, issue: { id: made.issueId, identifier: "ENG-1" } };
        return { attachmentCreate: { success: true, attachment } };
      },
    ],
    [
      "mutation Agent",
      ({ input, id }) => {
        said.push(JSON.stringify(input));
        return {
          agentActivityCreate: {
            success: true,
            agentActivity: { id: (input as { id?: string }).id },
          },
          agentSessionUpdate: { success: true, agentSession: { id } },
        };
      },
    ],
  ];
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).hostname === "127.0.0.1") return realFetch(input, init);
    if (url === "https://api.linear.app/oauth/token") {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("client_id") !== "client" || form.get("client_secret") !== "fake-secret")
        return Response.json({ error: "invalid_client" }, { status: 401 });
      return Response.json({
        access_token: "fake-access",
        refresh_token: "fake-refresh",
        expires_in: 3600,
        scope: "read write",
      });
    }
    if (url !== "https://api.linear.app/graphql") return Response.json({}, { status: 503 });
    const { query, variables } = JSON.parse(String(init?.body));
    const data = answers.find(([name]) => query.includes(name))?.[1](variables ?? {});
    return Response.json({ data: data ?? {} });
  };
  globalThis.fetch = Object.assign(answer, { preconnect: () => undefined });
  return { said, person };
}

async function start(home: string, env: Record<string, string> = {}) {
  const paws = await startLocalPaws(home, env);
  cleanup.push(paws.stop);
  return {
    ...paws,
    page: trackerPage("linear", async (method, path, body) => {
      const response = await paws.request(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, text: await response.text() };
    }),
    async linear() {
      const { sources } = (await (await paws.request(SOURCES)).json()) as { sources: Source[] };
      return sources.find(({ source }) => source === "linear")!;
    },
    /* Why: Linear sends the browser back from its own site, so the owner's cookie doesn't come along. */
    async comeBack(redirect: unknown) {
      const { searchParams } = new URL(String(redirect));
      expect(new URL(searchParams.get("redirect_uri")!).pathname).toBe(
        SOURCES + "/linear/callback",
      );
      expect(searchParams.get("client_id")).toBe("client");
      const done = await paws.sentBack(String(redirect));
      return done.headers.get("location");
    },
  };
}
type Paws = Awaited<ReturnType<typeof start>>;

async function connectLinear(paws: Paws) {
  const { page } = paws;
  await page.save({ clientId: "client" }, { clientSecret: "fake-secret", webhookSecret: SECRET });
  expect(await paws.comeBack((await page.result("connect")).url)).toBe(
    "/dashboard/workspace/plugins/issue-provider/linear",
  );
  expect((await page.entry()).status?.connected).toBe(true);
  expect(page.answers.join()).not.toMatch(/fake-secret|fake-webhook-secret/);
}

function delegation(session: string, creatorId: string, secret = SECRET): RequestInit {
  const createdAt = new Date().toISOString();
  const body = JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org",
    createdAt,
    webhookTimestamp: Date.now(),
    agentSession: {
      id: session,
      issue: { id: `issue-${session}`, identifier: "ENG-1" },
      creatorId,
      createdAt,
    },
  });
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-delivery": session,
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
    body,
  };
}

const work = (db: Db) =>
  sqlRows<{ title: string; state: string; owner: string }>(
    db,
    "SELECT title, state, owner_user_id AS owner FROM work_item",
  );
const outcome = async (db: Db, session: string) =>
  (
    await sqlRows<{ outcome: string | null }>(
      db,
      `SELECT outcome FROM issue_provider_event WHERE external_id = 'issue-${session}'`,
    )
  )[0]?.outcome;

test("a local Paws connects Linear, and only its linked owner starts work through the webhook port", async () => {
  const { said, person } = outside();
  const home = await migratedHome();
  let paws = await start(home);
  const plugins = JSON.stringify(
    await (await paws.request("/api/settings/plugin-packages")).json(),
  );
  expect(plugins).toContain("@pmdroid/paws-plugin-linear");
  await paws.stop();

  await installPackage(home, "linear");
  paws = await start(home);
  expect(await paws.linear()).toMatchObject({ state: "disconnected" });
  await connectLinear(paws);
  await paws.stop();

  paws = await start(home, { LINEAR_WEBHOOK_SECRET: "ignored-env-secret" });
  expect(paws.session).toMatchObject({ mode: "local", signIn: null });
  expect(await paws.linear()).toMatchObject({ state: "connected" });
  const webhookPath = "/webhooks/issues/linear";
  expect(await paws.page.address("webhook-url")).toBe(PUBLIC + webhookPath);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paws-local-linear-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { path } = await ownersFolder(join(root, "widgets"));
  expect((await paws.act("/api/local-repositories", { path })).status).toBe(201);
  const deliver = async (session: string, creator: string, secret?: string) =>
    (await fetch(`${paws.webhooks}${webhookPath}`, delegation(session, creator, secret))).status;

  const trackerStatus = async () => {
    const status = (await (await paws.request("/api/settings/network-setup")).json()) as {
      routes: { path: string; verifiedAt: number | null }[];
    };
    return status.routes.find((row) => row.path === webhookPath)?.verifiedAt;
  };
  expect(await trackerStatus()).toBeNull();
  expect(
    (await fetch(paws.webhooks + webhookPath + "-other", delegation("other", person.id))).status,
  ).toBe(404);
  expect(await deliver("forged", person.id, "ignored-env-secret")).toBe(401);
  expect(await trackerStatus()).toBeNull();
  expect(await outcome(paws.store, "forged")).toBeUndefined();

  expect(await deliver("unlinked", person.id)).toBe(200);
  expect(typeof (await trackerStatus())).toBe("number");
  await waitFor(async () => (await outcome(paws.store, "unlinked")) === "refused");
  await waitFor(async () =>
    said.some((text) => text.includes(`${paws.origin}/dashboard/settings/connections`)),
  );
  expect(await work(paws.store)).toEqual([]);

  expect(await paws.comeBack((await paws.page.result("link")).url)).toBe(
    "/dashboard/settings/connections",
  );
  expect((await paws.page.entry()).member.status?.connected).toBe(true);
  expect(await deliver("stranger", "linear-bob")).toBe(200);
  await waitFor(async () => (await outcome(paws.store, "stranger")) === "refused");
  expect(await work(paws.store)).toEqual([]);

  expect(await deliver("owner", person.id)).toBe(200);
  await waitFor(async () => (await work(paws.store)).length === 1);
  expect(await work(paws.store)).toEqual([
    { title: "Count the widgets", state: "queued", owner: paws.session.userId },
  ]);
}, 120_000);

test("the webhook port has the signed webhooks and nothing else, and the dashboard's port refuses a Funnel", async () => {
  outside();
  const paws = await start(await migratedHome());
  const dashboard = new URL(paws.origin).host;
  const signed = delegation("s", "linear-ada");
  const closed: [string, RequestInit?][] = [
    ["/"],
    ["/health"],
    ["/api/auth/session"],
    ["/api/issues"],
    ["/api/runners/register", { method: "POST" }],
    ["/api/local-repositories", { method: "POST", body: "{}" }],
    [`${SOURCES}/linear/callback?state=x&code=y`],
    ["/requests/mcp-access", { method: "POST", body: "{}" }],
    ["/webhooks/issues/linear"],
    ["/webhooks/linear", signed],
    ["/webhooks/github", { method: "POST", headers: { "x-hub-signature-256": "sha256=0" } }],
    ["/webhooks/issues/linear/../../../api/auth/session"],
    ["/webhooks/issues/%2e%2e%2f%2e%2e%2fapi%2fauth%2fsession", { method: "POST" }],
  ];
  for (const [path, init] of closed)
    for (const host of [new URL(paws.webhooks).host, dashboard, "agentbox.example.test"]) {
      const answer = await fetch(paws.webhooks + path, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), cookie: paws.cookie, host },
      });
      expect([path, host, answer.status]).toEqual([path, host, 404]);
      expect(answer.headers.getSetCookie()).toEqual([]);
    }
  // Why: Nothing is connected yet, so not even a signed delivery finds a receiver.
  expect((await fetch(`${paws.webhooks}/webhooks/issues/linear`, signed)).status).toBe(404);
  const report = `${paws.webhooks}/webhooks/events/local/sentry`;
  expect((await fetch(report)).status).toBe(404);
  expect((await fetch(report, { method: "POST", body: "{}" })).status).toBe(401);

  // Why: A second Paws can't take the port, and says so instead of running without webhooks.
  const taken = new URL(paws.webhooks).port;
  await expect(start(await migratedHome(), { PAWS_WEBHOOK_PORT: taken })).rejects.toThrow();
  const throughFunnel: Record<string, string>[] = [
    { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https" },
    { "tailscale-funnel-request": "?1" },
  ];
  for (const headers of throughFunnel)
    for (const [path, init] of [["/api/auth/session"], ["/webhooks/issues/linear", signed]] as [
      string,
      RequestInit?,
    ][]) {
      const answer = await fetch(paws.origin + path, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string>),
          "sec-fetch-site": "none",
          ...headers,
          host: dashboard,
        },
      });
      expect([path, answer.status]).toEqual([path, 403]);
    }
  await paws.stop();
  await expect(fetch(paws.webhooks)).rejects.toThrow();
}, 60_000);

test("a plugin that takes messages shows its address on the webhook port", async () => {
  outside();
  const home = await migratedHome();
  await installPackage(home, "pylon");
  const paws = await start(home);
  const settings = await (await paws.request("/api/settings/plugins")).json();
  const { workspaceId } = paws.session as { workspaceId: string };
  const { entries } = settings as { entries: { id: string; copy: unknown }[] };
  expect(entries.find(({ id }) => id === "extension:pylon")?.copy).toMatchObject([
    { id: "webhook-url", value: `${PUBLIC}/webhooks/events/${workspaceId}/pylon` },
  ]);
}, 60_000);

test("without a webhook address a local Paws has no webhook port and shows no webhook address", async () => {
  outside();
  const home = await migratedHome();
  await installPackage(home, "linear");
  const paws = await start(home, { PAWS_WEBHOOK_PORT: "", PAWS_WEBHOOK_URL: "" });
  expect(paws.webhookServer).toBeNull();
  await connectLinear(paws);
  expect(await paws.page.address("webhook-url")).toBeNull();
}, 90_000);
