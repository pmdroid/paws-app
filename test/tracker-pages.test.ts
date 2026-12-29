import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createLinearSource } from "../packages/plugin-linear/src/linear";
import type { Db } from "../src/db";
import type { IssueIntake } from "../src/issue-intake";
import { handleIssueSourceRequest } from "../src/issue-sources";
import type { IssueSource } from "../src/plugins";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { createJiraIssueSource } from "./plugin-sources";
import { callPluginPage, trackerAdministration, trackerPage } from "./trackers";
import { wireSourceHost } from "./wire-sources";

const ORIGIN = "https://paws.example.test";
const SECRETS = ["fixture-api-token", "fixture-client-secret", "fixture-webhook-secret"];

/* Why: Linear and Jira as far as a connection needs them. Each refuses another secret than the saved one. */
async function outside(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
  if (url.pathname === "/oauth/token") {
    const body = String(init?.body);
    const form = body.startsWith("{")
      ? JSON.parse(body)
      : Object.fromEntries(new URLSearchParams(body));
    if (form.client_secret !== "fixture-client-secret") return new Response("{}", { status: 401 });
    return Response.json({
      access_token: form.code,
      refresh_token: "fixture-refresh",
      expires_in: 3600,
      scope: "read write app:assignable app:mentionable",
    });
  }
  if (url.pathname === "/oauth/revoke") return new Response(null);
  if (url.href === "https://api.linear.app/graphql") {
    const { query } = JSON.parse(String(init?.body));
    // Why: A code names the organization that approved Paws, so each workspace connects its own.
    const viewer = { id: `app-${token}`, app: true, organization: { id: token, name: token } };
    const person = { id: "linear-ada", active: true, app: false, organization: { id: "acme" } };
    return Response.json({
      data: { viewer: query.includes("PawsIdentifyMember") ? person : viewer },
    });
  }
  if (url.href === "https://api.atlassian.com/me")
    return Response.json({ account_type: "atlassian", account_id: "jira-ada" });
  if (!atob(token.replace("Basic ", "")).endsWith(":fixture-api-token"))
    return new Response("", { status: 401 });
  if (url.pathname.endsWith("/serverInfo"))
    return Response.json({
      baseUrl: url.origin,
      serverTitle: url.hostname.split(".")[0],
      deploymentType: "Cloud",
    });
  if (url.pathname.endsWith("/myself"))
    return Response.json({ accountId: "bot", accountType: "atlassian", active: true });
  if (url.pathname.endsWith("/user"))
    return Response.json({ accountId: "jira-ada", accountType: "atlassian", active: true });
  if (url.pathname === "/rest/webhooks/1.0/webhook") {
    if (init?.method !== "POST") return Response.json([]);
    const { secret: _secret, ...hook } = JSON.parse(String(init.body));
    return Response.json({ ...hook, self: `${url.href}/7`, enabled: true, isSigned: true });
  }
  return url.pathname === "/rest/webhooks/1.0/webhook/7"
    ? new Response(null, { status: 204 })
    : new Response("", { status: 404 });
}

const TRACKERS = {
  linear: {
    label: "Linear",
    create: () => createLinearSource({ fetch: outside as typeof fetch, wait: async () => {} }),
    values: () => ({ clientId: "fixture-client" }),
    secrets: { clientSecret: "fixture-client-secret", webhookSecret: "fixture-webhook-secret" },
    problem: "Linear could not connect: ",
    wrong: { clientSecret: "fixture-wrong" },
  },
  jira: {
    label: "Jira",
    create: () => createJiraIssueSource({ fetch: outside }),
    values: (site: string) => ({
      site,
      email: "paws@example.test",
      startLabel: "paws",
      signInClientId: "fixture-client",
    }),
    secrets: { apiToken: "fixture-api-token", signInClientSecret: "fixture-client-secret" },
    problem: "Jira could not connect: ",
    wrong: { apiToken: "fixture-wrong" },
  },
} satisfies Record<string, { create(): IssueSource } & Record<string, unknown>>;

let store: { db: Db; close(): Promise<void> };
let intakes: IssueIntake[];

beforeEach(async () => {
  store = await tempStore();
  intakes = [];
  for (const id of ["acme", "globex"]) {
    await seed(store.db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id, linearOrganizationId: null, name: id, createdAt: 1 }),
    );
    for (const role of ["admin", "member"]) {
      const userId = `${id}-${role}`;
      await seed(store.db, (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: userId,
          linearUserId: `seed-${userId}`,
          name: userId,
          email: `${userId}@example.test`,
        }),
      );
      await seed(store.db, (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: id,
          userId,
          role,
          source: "manual",
          active: 1,
          checkedAt: 1,
          revokedAt: null,
        }),
      );
    }
  }
});

afterEach(async () => {
  for (const intake of intakes) await intake.stop();
  await store.close();
});

async function startPaws(name: keyof typeof TRACKERS) {
  const { intake, host } = await wireSourceHost(store.db, {
    issueSources: [TRACKERS[name].create()],
    handlers: { start: async () => ({ kind: "started" }) },
  });
  intakes.push(intake);
  await host.start();
  const plugins = trackerAdministration(store.db, host);
  return (workspaceId: string, role: "admin" | "member" = "admin") => {
    const who = { workspaceId, userId: `${workspaceId}-${role}`, role };
    return {
      ...trackerPage(name, (method, path, body) =>
        callPluginPage(store.db, plugins, who, method, path.replace(/^.*\/plugins/, ""), { body }),
      ),
      /* Why: The browser comes back from the tracker to the address that Paws sent along. */
      async comeBack(url: string, code: string) {
        const sent = new URL(url).searchParams;
        const back = new URL(sent.get("redirect_uri")!);
        back.search = new URLSearchParams({ state: sent.get("state")!, code }).toString();
        return handleIssueSourceRequest(new Request(back.href), {
          ...who,
          sources: host,
          memberOnly: role === "member",
          origin: ORIGIN,
        });
      },
    };
  };
}
type Page = ReturnType<Awaited<ReturnType<typeof startPaws>>>;

async function connect(page: Page, organization: string) {
  const result = await page.result("connect");
  if (result.kind === "open") await page.comeBack(result.url, organization);
  expect((await page.entry()).status).toMatchObject({
    connected: true,
    facts: [{ name: "Account" }],
  });
}

for (const name of ["linear", "jira"] as const)
  describe(`the ${TRACKERS[name].label} page`, () => {
    const { label, values, secrets, wrong, problem } = TRACKERS[name];

    test("connects, still works after a restart, checks and disconnects, and shows no secret", async () => {
      let page = (await startPaws(name))("acme");
      expect((await page.entry()).actions.map(({ id }) => id)).toEqual(["connect"]);
      await page.save(values("acme"), secrets);
      await connect(page, "acme");
      const before = page.answers;

      page = (await startPaws(name))("acme");
      const entry = await page.entry();
      expect(entry.status?.connected).toBe(true);
      expect(entry.actions.map(({ id }) => id)).toEqual(["check", "disconnect"]);
      expect(entry.bindings.map(({ id, version }) => [id, version > 0])).toEqual(
        Object.keys(secrets).map((id) => [id, true]),
      );
      expect(await page.result("check")).toMatchObject({ kind: "status", state: "working" });
      expect(await page.result("disconnect")).toMatchObject({
        kind: "message",
        text: `${label} is disconnected.`,
      });
      const after = await page.entry();
      expect(after.status?.connected).toBe(false);
      // Why: The settings stay, so an admin can connect again without typing them.
      expect(after.workspace).toMatchObject(values("acme"));
      await connect(page, "acme");

      const answers = [...before, ...page.answers].join();
      for (const secret of [...SECRETS, "fixture-refresh"]) expect(answers).not.toContain(secret);
    });

    test("says why it can't connect", async () => {
      const page = (await startPaws(name))("acme");
      await page.save(values("acme"), { ...secrets, ...wrong });
      const result = await page.result("connect");
      if (result.kind === "open") {
        await page.comeBack(result.url, "acme");
        expect((await page.entry()).status?.facts[0]?.text).toStartWith(problem);
      } else expect(result.text).toStartWith(problem);
      expect((await page.entry()).status?.connected).toBe(false);
    });

    test("two workspaces keep their own connection, settings and webhook address", async () => {
      const paws = await startPaws(name);
      const [acme, globex] = [paws("acme"), paws("globex")];
      await acme.save(values("acme"), secrets);
      await connect(acme, "acme");
      expect((await globex.entry()).status?.connected).toBe(false);
      expect((await globex.entry()).workspace).not.toHaveProperty(Object.keys(values("acme"))[0]!);
      await globex.save(values("globex"), secrets);
      await connect(globex, "globex");

      const [first, second] = [
        await acme.address("webhook-url"),
        await globex.address("webhook-url"),
      ];
      expect(first).toBe(`${ORIGIN}/webhooks/issues/${name}`);
      expect(second).toStartWith(`${ORIGIN}/webhooks/issues/${name}-`);
      expect(await acme.address("callback-url")).toBe(
        `${ORIGIN}/api/settings/issue-sources/${name}/callback`,
      );
      await acme.result("disconnect");
      expect((await acme.entry()).status?.connected).toBe(false);
      expect(await globex.result("check")).toMatchObject({ state: "working" });
    });

    test("a member links and unlinks their own account, and nobody can finish it for them", async () => {
      const paws = await startPaws(name);
      const [admin, member] = [paws("acme"), paws("acme", "member")];
      await admin.save(values("acme"), secrets);
      await connect(admin, "acme");
      const own = async () => (await member.entry()).member;
      expect((await member.entry()).actions).toBeUndefined();
      expect((await own()).actions.map(({ id }) => id)).toEqual(["link"]);

      const { url } = await member.result("link");
      await admin.comeBack(url, "acme");
      expect((await own()).status?.connected).toBe(false);
      const back = await member.comeBack(url, "acme");
      expect(back?.headers.get("location")).toBe("/dashboard/settings/connections");
      expect((await own()).status?.connected).toBe(true);
      expect((await own()).actions.map(({ id }) => id)).toEqual(["unlink"]);
      await member.result("unlink");
      expect((await own()).status?.connected).toBe(false);
    });
  });
