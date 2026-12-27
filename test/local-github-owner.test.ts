import { expect, test } from "bun:test";
import { githubIssueMemberSteps, openLocalWorkspace, type Db } from "../src/db";
import { gitHubSetupOrigin } from "../src/server/github-setup-origin";
import { LOCAL_WORKSPACE_COOKIE, startLocalWorkspaceAccess } from "../src/workspace";
import { describeSharedPglite, seed } from "./pglite-fixtures";
import { ownPage } from "./local-paws";

const REPOSITORY = "acme/app";
const OWNER = { workspaceId: "home", userId: "owner" };
const GITHUB_ID = 42;
const ORIGIN = "http://127.0.0.1:8787";
const APP_CALLBACK = "/auth/github-app/callback";
const LINK_CALLBACK = "/auth/github-attribution/callback";

type Link = { githubId?: number; consentedAt?: number | null; revokedAt?: number | null };

const link = (db: Db, change: Link = {}, person = OWNER) =>
  seed(db, (q) =>
    q.orm.insert(q.t.verifiedGithubAttribution).values({
      ...person,
      githubId: GITHUB_ID,
      login: "ada",
      name: "Ada",
      consentedAt: 1,
      ...change,
    }),
  );
const repository = (db: Db, workspaceId = OWNER.workspaceId) =>
  seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId, repository: REPOSITORY, teamId: "team" }),
  );
const starter = (db: Db, workspaceId = OWNER.workspaceId, name = REPOSITORY) =>
  db.run((q) => githubIssueMemberSteps(q, workspaceId, name, GITHUB_ID));

async function connectedMember(db: Db, githubId: number) {
  const { workspaceId, userId } = OWNER;
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({ id: workspaceId, name: "Acme", createdAt: 1 }),
  );
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceUser)
      .values({ id: userId, githubId, name: "Ada", email: "ada@example.invalid" }),
  );
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceMember)
      .values({ workspaceId, userId, role: "admin", source: "manual", active: 1, checkedAt: 1 }),
  );
  await repository(db);
}

describeSharedPglite((db) => {
  const openLocal = async () => {
    await openLocalWorkspace(db(), { ...OWNER, now: 1 });
    await repository(db());
  };

  test("the owner's linked account starts work, in a connected repository only", async () => {
    await openLocal();
    expect(await starter(db())).toBeNull();
    await link(db());
    expect(await starter(db())).toEqual(OWNER);
    expect(await starter(db(), OWNER.workspaceId, "Acme/App")).toEqual(OWNER);
    expect(await starter(db(), OWNER.workspaceId, "acme/other")).toBeNull();
  });

  test.each<[string, Link]>([
    ["another account", { githubId: 43 }],
    ["a link without consent", { consentedAt: null }],
    ["a removed link", { revokedAt: 2 }],
  ])("%s starts nothing", async (_what, change) => {
    await openLocal();
    await link(db(), change);
    expect(await starter(db())).toBeNull();
  });

  test("a link counts only in its own workspace", async () => {
    await openLocal();
    await link(db());
    await seed(db(), (q) =>
      q.orm.insert(q.t.workspace).values({ id: "away", name: "Away", createdAt: 1 }),
    );
    await repository(db(), "away");
    expect(await starter(db(), "away")).toBeNull();
  });

  test("an owner without access starts nothing", async () => {
    await openLocal();
    await link(db());
    for (const change of [{ active: 0 }, { active: 1, revokedAt: 2 }]) {
      await seed(db(), (q) => q.orm.update(q.t.workspaceMember).set(change));
      expect(await starter(db())).toBeNull();
    }
  });

  test("with sign-in, the account that signed in starts work and a link alone doesn't", async () => {
    await connectedMember(db(), 7);
    await link(db());
    expect(await starter(db())).toBeNull();
    await seed(db(), (q) => q.orm.update(q.t.workspaceUser).set({ githubId: GITHUB_ID }));
    expect(await starter(db())).toEqual(OWNER);
  });

  const back = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    startLocalWorkspaceAccess({ store: db() }).access.then((access) =>
      access.handle(
        new Request(ORIGIN + path, {
          method,
          headers: { "sec-fetch-site": "cross-site", ...headers },
        }),
      ),
    );

  test.each([APP_CALLBACK, LINK_CALLBACK])(
    "%s opens once more from Paws itself, with the address escaped",
    async (path) => {
      await openLocal();
      const response = (await back(`${path}?code=a&state='><script>"`))!;
      const page = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toBe("default-src 'none'");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(page).toContain(`content="0;url=${path}?code=a&amp;state=`);
      expect(page).not.toContain("<script");
      expect(page).not.toContain("'>");
    },
  );

  test("only GitHub's way back without the owner's cookie is opened again", async () => {
    await openLocal();
    const reopened = async (response: Response | null) =>
      (await response?.text())?.includes('http-equiv="refresh"') ?? false;
    const query = "?code=a&state=b";
    expect(await reopened(await back(LINK_CALLBACK + query))).toBe(true);
    for (const response of [
      await back(LINK_CALLBACK + query, { cookie: `${LOCAL_WORKSPACE_COOKIE}=stale` }),
      await back(LINK_CALLBACK + query, ownPage(ORIGIN)),
      await back(LINK_CALLBACK + query, { origin: ORIGIN }, "POST"),
    ])
      expect(await reopened(response)).toBe(false);
  });

  test.each(["/auth", "/auth/github", "/auth/github/callback", `${LINK_CALLBACK}/x`, "/setup"])(
    "%s isn't there in a local Paws",
    async (path) => {
      await openLocal();
      expect((await back(path))!.status).toBe(404);
    },
  );
});

test.each<[string, "local" | "connected", string | null]>([
  ["https://paws.example/x", "connected", "https://paws.example"],
  ["http://127.0.0.1:8787", "connected", null],
  ["http://127.0.0.1:8787", "local", "http://127.0.0.1:8787"],
  ["http://localhost:8787", "local", "http://localhost:8787"],
  ["http://[::1]:8787", "local", "http://[::1]:8787"],
  ["https://agentbox.example.ts.net:8790", "local", "https://agentbox.example.ts.net:8790"],
  ["http://agentbox.example.ts.net:8790", "local", null],
  ["http://192.168.1.20:8787", "local", null],
  ["http://127.0.0.1.example.com", "local", null],
])("GitHub setup at %s in a %s Paws", (address, mode, origin) => {
  if (origin === null) expect(() => gitHubSetupOrigin(address, mode)).toThrow("requires HTTPS");
  else expect(gitHubSetupOrigin(address, mode)).toBe(origin);
});
