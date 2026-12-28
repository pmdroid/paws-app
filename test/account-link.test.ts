import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubCodeHost } from "../packages/plugin-github/src/host";
import { githubAttribution, type Db } from "../src/db";
import { setJournalSink } from "../src/journal";
import { pluginSettings } from "../src/loop";
import { codeHostAccountLink, opensPullRequestsAsMember, pluginButtonsOf } from "../src/settings";
import { createWorkspaceAccess } from "../src/workspace";
import { startDashboardFixture } from "./dashboard-fixture";

const ID = "code-host:github";
const ORIGIN = "https://paws.example";
const GRANT = { access_token: "ghu_accountLink", scope: "", refresh_token: "ghr_accountLink" };
const TOKENS = /gh[ur]_|link-secret/;

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

type Status = { connected?: boolean; facts: { name: string; text: string }[] };
type Member = {
  revision: number;
  values: object;
  status: Status;
  actions: { id: string; confirm?: string }[];
};

async function fixture() {
  const secrets = mkdtempSync(join(tmpdir(), "paws-account-link-"));
  closers.push(() => rmSync(secrets, { recursive: true, force: true }));
  const lines: string[] = [];
  closers.push(setJournalSink((line) => lines.push(line)));
  const host = createGitHubCodeHost();
  const installations = [{ definition: host.definition }];
  let access!: ReturnType<typeof createWorkspaceAccess>;
  const open = (store: Db) =>
    createWorkspaceAccess({
      store,
      publicUrl: ORIGIN,
      clientId: "",
      secretsDir: secrets,
      githubAttributionClient: { clientId: "link-client", clientSecret: "link-secret" },
      pullRequestsAsMember: (workspace, user) =>
        opensPullRequestsAsMember(store, host, workspace, user),
      fetch: Object.assign(
        async (input: string | URL | Request) =>
          String(input) === "https://github.com/login/oauth/access_token"
            ? Response.json(GRANT)
            : Response.json({ id: 42, login: "ada", type: "User", name: "Ada" }),
        { preconnect: () => undefined },
      ),
    });
  const site = await startDashboardFixture({
    agentSettings: true,
    plugins: (store) => {
      access = open(store);
      return {
        installations,
        forWorkspace: (workspace) =>
          pluginSettings(store, async () => workspace, { installations }),
        actions: pluginButtonsOf([host]),
        accountLinks: (request) =>
          codeHostAccountLink(host, async (workspaceId, userId) =>
            access.githubAccount(request, { workspaceId, userId }),
          ),
      };
    },
  });
  closers.push(site.close);
  const people = {
    admin: { cookie: site.adminCookie, csrf: site.adminCsrfToken },
    member: { cookie: site.cookie, csrf: site.csrfToken },
  };
  const answers: string[] = [];
  async function call(
    who: keyof typeof people,
    method: string,
    path = "",
    body?: object,
    csrf = people[who].csrf,
  ) {
    const response = await fetch(`${site.origin}/api/settings/plugins${path}`, {
      method,
      headers: {
        cookie: people[who].cookie,
        origin: site.origin,
        "x-paws-csrf": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    answers.push(text);
    return {
      status: response.status,
      body: JSON.parse(text),
      cookie: response.headers.getSetCookie()[0]?.split(";")[0],
    };
  }
  return {
    ...site,
    answers,
    lines,
    call,
    token: () => access.githubUserToken("workspace", "member"),
    grants: () => readdirSync(secrets).filter((name) => name.startsWith("github-user-grant-")),
    own: async (who: keyof typeof people = "member"): Promise<Member> =>
      (await call(who, "GET")).body.entries.find(({ id }: { id: string }) => id === ID).member,
    press: (action: string, csrf?: string) =>
      call("member", "POST", "/actions", { pluginId: ID, action }, csrf),
    choose: (expectedRevision: number, pullRequestsAsMember: boolean) =>
      call("member", "PUT", "/values", {
        pluginId: ID,
        expectedRevision,
        values: { pullRequestsAsMember },
      }),
    /* Why: What the browser does at GitHub and on the way back, with the cookie that the press gave it. */
    async comeBack({
      body,
      cookie,
    }: {
      body: { result: { url: string } };
      cookie: string | undefined;
    }) {
      const target = new URL(body.result.url);
      expect(target.origin).toBe("https://github.com");
      const back = new URL(target.searchParams.get("redirect_uri")!);
      back.searchParams.set("state", target.searchParams.get("state")!);
      back.searchParams.set("code", "code");
      const response = await access.handle(
        new Request(back.href, { headers: { cookie: `${people.member.cookie}; ${cookie}` } }),
      );
      return [response?.status, response?.headers.get("location")];
    },
  };
}

test("a member links and unlinks their account without admin rights", async () => {
  const f = await fixture();
  const before = await f.own();
  expect(before.status).toEqual({ connected: false, facts: [] });
  expect(before.actions.map(({ id }) => id)).toEqual(["link"]);
  expect(before.actions[0]!.confirm).toContain("in public");

  expect((await f.press("link", "wrong")).status).toBe(403);
  const pressed = await f.press("link");
  expect(pressed).toMatchObject({ status: 200, body: { result: { kind: "open" } } });
  expect(await f.comeBack(pressed)).toEqual([303, `${ORIGIN}/dashboard/settings/connections`]);

  const linked = await f.own();
  expect(linked.status).toEqual({
    connected: true,
    facts: [
      { name: "Linked account", text: "@ada" },
      { name: "Public name for credit", text: "Ada" },
    ],
  });
  expect(linked.actions.map(({ id }) => id)).toEqual(["relink", "unlink"]);
  expect((await f.own("admin")).status).toEqual({ connected: false, facts: [] });

  expect((await f.press("unlink")).body.result).toEqual({
    kind: "message",
    text: "Your GitHub account is unlinked.",
  });
  expect((await f.own()).status).toEqual({ connected: false, facts: [] });
  expect(await githubAttribution(f.db, "workspace", "member")).toBeNull();
});

test("Paws keeps an authorization only while the member wants pull requests as themselves", async () => {
  const f = await fixture();
  await f.comeBack(await f.press("link"));
  expect(f.grants()).toEqual([]);
  expect(await f.token()).toBeNull();

  expect((await f.choose(0, true)).status).toBe(200);
  const fact = async () =>
    (await f.own()).status.facts.find(({ name }) => name === "Pull requests as you")?.text;
  expect(await fact()).toBe("Not yet. Link again, so that GitHub lets Paws open them.");
  expect(await f.token()).toBeNull();
  await f.comeBack(await f.press("relink"));
  expect(await fact()).toBe("On");
  expect(await f.token()).toBe(GRANT.access_token);

  const { revision, values } = await f.own();
  expect(values).toEqual({ pullRequestsAsMember: true });
  expect((await f.choose(revision, false)).status).toBe(200);
  expect(f.grants()).toEqual([]);
  expect(await f.token()).toBeNull();
  expect((await f.own()).status.connected).toBe(true);

  expect((await f.choose(revision + 1, true)).status).toBe(200);
  await f.comeBack(await f.press("relink"));
  expect(f.grants()).toHaveLength(1);
  await f.press("unlink");
  expect(f.grants()).toEqual([]);

  const saved = await f.db.run((q) => q.all(q.orm.select().from(q.t.pluginScopedValue)));
  expect(saved).toHaveLength(1);
  for (const text of [...f.answers, ...f.lines, JSON.stringify(saved)])
    expect(text).not.toMatch(TOKENS);
});

test("a code host that Paws doesn't run offers no account to link", async () => {
  const none = codeHostAccountLink(null, () => Promise.reject(new Error("unused")));
  expect(none.size).toBe(0);
});
