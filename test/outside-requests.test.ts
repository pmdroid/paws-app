import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createMcpGrantSteps,
  insertMcpTokenSteps,
  mcpStartRequestSteps,
  syncWorkspaceMember,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import { createMcpEndpoint, handleMcpConnectionsRequest } from "../src/mcp-oauth";
import { createLiveRuntimeReader, createLiveWorkWriter } from "../src/outside-requests";
import { definePlugin, type Extension } from "../src/plugins";
import type { WorkspacePrincipal } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { signedInPlugins } from "./signed-in-plugins";

const ORIGIN = "https://paws.example";
const REPOSITORY = "acme/widgets";
const stores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of stores.splice(0)) await close();
});

type Answer = NonNullable<Extension["requests"]>;
type Member = Parameters<Answer>[0]["member"];
const plugin = (name: string, requests: Answer): Extension => ({
  definition: definePlugin({
    id: `extension:${name}`,
    kind: "extension",
    name,
    apiVersion: 1,
    implementationVersion: "1.0.0",
    needs: ["requests"],
  }),
  requests,
});

function token(): string {
  const head = `pawsat_${randomBytes(32).toString("base64url")}`;
  const check = createHash("sha256").update(head).digest().subarray(0, 4).toString("base64url");
  return `${head}${check}`;
}
const now = Date.now();

async function connect(db: Db, address: string, scopes = ["paws:runtime:read", "paws:work:write"]) {
  const access = token();
  const id = `grant-${address}`;
  await db.transaction(function* (q) {
    yield* createMcpGrantSteps(q, {
      ...{ id, address, scopes, repositories: null, startRepositories: [] },
      ...{ workspaceId: "workspace", userId: "ada", clientId: "client", label: "Probe" },
      ...{ expiresAt: now + 86_400_000, now },
    });
    yield* insertMcpTokenSteps(q, {
      tokenHash: createHash("sha256").update(access).digest("hex"),
      ...{ grantId: id, kind: "access", expiresAt: now + 600_000, now },
    });
  });
  return access;
}

async function site(plugins: Extension[], extra: Parameters<typeof signedInPlugins>[0] = {}) {
  const { db, close } = await tempStore();
  stores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", githubId: 1, name: "Ada", email: "ada@example.test" }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        ...{ repository: REPOSITORY, owner: "acme", repo: "widgets", defaultBranch: "main" },
        ...{ remoteUrl: "https://github.com/acme/widgets.git", refreshedAt: 1 },
      }),
  );
  await db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "workspace", repository: REPOSITORY, teamId: "team" }),
    ),
  );
  await syncWorkspaceMember(db, {
    ...{ workspaceId: "workspace", userId: "ada", role: "member", active: true },
    ...{ teamIds: ["team"], now: 1 },
  });
  await db.run((q) =>
    upsertMcpClientSteps(q, {
      ...{ workspaceId: "workspace", clientId: "client", kind: "cimd", name: "Probe" },
      ...{ redirectUris: ["https://client.example/cb"], createdAt: 1, metadataFetchedAt: 1 },
    }),
  );
  const outside = signedInPlugins({ plugins, ...extra });
  const endpoint = createMcpEndpoint({
    plugins: outside,
    signInPath: "/auth/github",
    store: db,
    origin: () => ORIGIN,
    reader: createLiveRuntimeReader({ store: db, linearClientId: () => null }),
    writer: createLiveWorkWriter({ store: db, origin: () => ORIGIN }),
    registrationKey: randomBytes(32),
  });
  const ask = async (address: string, access: string | null, init: RequestInit = {}) => {
    const { headers, ...rest } = init;
    const request = new Request(`${ORIGIN}${address}`, {
      method: "POST",
      body: "{}",
      ...rest,
      headers: {
        "content-type": "application/json",
        ...(access === null ? {} : { authorization: `Bearer ${access}` }),
        ...(headers as Record<string, string>),
      },
    });
    return (await endpoint.handle(request, { ip: "203.0.113.9" }))!;
  };
  return { db, ask, outside };
}

const newWork = {
  ...{ title: "Fix the count", brief: "It is off by one.", repository: REPOSITORY },
  idempotencyKey: "k1",
};

test("a plugin lists and adds work as the member, and a repeated key adds nothing twice", async () => {
  const { db, ask } = await site([
    plugin("notes", async ({ member }, request) => {
      const sent = (await request.json()) as { title?: string };
      const added = await member.work.add({ ...newWork, ...sent });
      return Response.json({ added, listed: await member.work.list() });
    }),
  ]);
  const access = await connect(db, "/requests/notes");
  const send = async (body: object) =>
    (await (await ask("/requests/notes", access, { body: JSON.stringify(body) })).json()) as {
      added: Record<string, unknown>;
      listed: { items: { id: string }[] };
    };
  const first = await send({});
  expect(first.added).toMatchObject({ state: "proposed", created: true });
  expect(first.listed.items.map(({ id }) => id)).toEqual([first.added["id"] as string]);
  expect((await send({})).added).toMatchObject({ id: first.added["id"], replayed: true });
  const other = await send({ title: "Something else" });
  expect(other.added).toMatchObject({ refused: "idempotency_conflict" });
  expect(other.listed.items).toHaveLength(1);
});

test("a plugin sees no token, cookie or address of the caller", async () => {
  let seen: Record<string, string> = {};
  let [url, method] = ["", ""];
  const { db, ask } = await site([
    plugin("notes", async (_, request) => {
      seen = Object.fromEntries(request.headers);
      [url, method] = [request.url, request.method];
      return Response.json({});
    }),
  ]);
  const access = await connect(db, "/requests/notes");
  const response = await ask("/requests/notes?secret=1", access, {
    headers: {
      ...{ cookie: "paws_session=x", "x-forwarded-for": "203.0.113.9", "x-real-ip": "203.0.113.9" },
      ...{ "mcp-method": "tools/list", accept: "application/json" },
    },
  });
  expect(response.status).toBe(200);
  expect(seen).toEqual({
    ...{ accept: "application/json", "content-type": "application/json" },
    "mcp-method": "tools/list",
  });
  expect([url, method]).toEqual([`${ORIGIN}/requests/notes`, "POST"]);
});

test("a refused request never reaches the plugin, and a token works at one address only", async () => {
  let calls = 0;
  const answer: Answer = async () => {
    calls += 1;
    return Response.json({});
  };
  const { db, ask } = await site([plugin("notes", answer), plugin("other", answer)]);
  const access = await connect(db, "/requests/notes");
  const statusOf = async (...sent: Parameters<typeof ask>) => (await ask(...sent)).status;
  expect(await statusOf("/requests/notes", null)).toBe(401);
  expect(await statusOf("/requests/notes", token())).toBe(401);
  expect(await statusOf("/requests/other", access)).toBe(401);
  expect(await statusOf("/requests/missing", access)).toBe(404);
  expect(
    await statusOf("/requests/notes", access, { headers: { origin: "https://evil.example" } }),
  ).toBe(403);
  expect(await statusOf("/requests/notes", access, { body: "x".repeat(2_000_000) })).toBe(413);
  expect(calls).toBe(0);
  expect(await statusOf("/requests/notes", access)).toBe(200);
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(eq(q.t.workspaceMember.userId, "ada")),
    ),
  );
  expect(await statusOf("/requests/notes", access)).toBe(401);
  expect(calls).toBe(1);
});

test("a plugin that is turned off or not set up answers nothing from the next request", async () => {
  let state: "off" | "settings_missing" | null = null;
  const { db, ask, outside } = await site([plugin("notes", async () => Response.json({}))], {
    notReady: () => state,
  });
  const access = await connect(db, "/requests/notes");
  expect((await ask("/requests/notes", access)).status).toBe(200);
  for (const next of ["off", "settings_missing"] as const) {
    state = next;
    expect((await ask("/requests/notes", access)).status).toBe(404);
    expect(await outside.states("workspace")).toEqual([{ name: "notes", label: "notes", state }]);
  }
});

test("a repository that the member can't see any more counts at the next call", async () => {
  const { db, ask } = await site([
    plugin("notes", async ({ member }) => {
      const added = await member.work.add(newWork);
      return Response.json("refused" in added ? added : await member.work.start(added.id, "s1"));
    }),
  ]);
  const access = await connect(db, "/requests/notes");
  const start = async () => (await ask("/requests/notes", access)).json();
  expect(await start()).toMatchObject({ status: "requested" });
  await db.run((q) =>
    q.exec(
      q.orm
        .delete(q.t.workspaceRepository)
        .where(eq(q.t.workspaceRepository.repository, REPOSITORY)),
    ),
  );
  expect(await start()).toMatchObject({ status: "refused", state: null });
});

test.each([
  ["a cookie", () => Response.json({ ok: true }, { headers: { "set-cookie": "a=b" } }), 200],
  ["a header of its own", () => Response.json({}, { headers: { "x-own": "1" } }), 200],
  ["a redirect", () => Response.redirect("https://evil.example/", 302), 502],
  ["a web page", () => new Response("<p>", { headers: { "content-type": "text/html" } }), 502],
  [
    "a sign-in question",
    () => Response.json({}, { status: 401, headers: { "www-authenticate": "Basic" } }),
    502,
  ],
  ["a secret it read", () => Response.json({ value: "the-saved-secret" }), 502],
  ["an answer above 2 MB", () => Response.json("x".repeat(2_100_000)), 502],
  [
    "a failure with its own words",
    () => {
      throw new Error("the-request-text");
    },
    502,
  ],
] as const)("%s of a plugin never reaches the client", async (_, answer, status) => {
  const { db, ask } = await site([plugin("notes", async () => answer())], {
    secrets: ["the-saved-secret"],
  });
  const response = await ask("/requests/notes", await connect(db, "/requests/notes"));
  expect(response.status).toBe(status);
  for (const header of ["set-cookie", "location", "www-authenticate", "x-own"])
    expect(response.headers.get(header)).toBeNull();
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  for (const kept of ["evil.example", "the-saved-secret", "the-request-text", "<p>"])
    expect(text).not.toContain(kept);
});

test("nothing that a plugin gets can approve a start, a merge or an answer", async () => {
  let member: Member | undefined;
  const { db, ask } = await site([
    plugin("notes", async (paws) => {
      member = paws.member;
      const added = await paws.member.work.add(newWork);
      if ("refused" in added) return Response.json(added);
      return Response.json(await paws.member.work.start(added.id, "s1"));
    }),
  ]);
  const response = await ask("/requests/notes", await connect(db, "/requests/notes"));
  expect(await response.json()).toMatchObject({ status: "requested" });
  const names = [member!, member!.work, member!.files].flatMap((part) => Object.keys(part));
  expect(names.filter((name) => /approv|answer|merge|decide|refuse/i.test(name))).toEqual([]);
  const [item] = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(item).toMatchObject({ state: "proposed" });
  expect(await db.run((q) => mcpStartRequestSteps(q, item!.id))).toMatchObject({
    resolution: null,
  });
});

test("the connections of a plugin that is gone stay listed and can be revoked", async () => {
  const { db, ask } = await site([]);
  const access = await connect(db, "/requests/notes");
  expect((await ask("/requests/notes", access)).status).toBe(404);
  const member: WorkspacePrincipal = {
    ...{ workspaceId: "workspace", userId: "ada", role: "member" },
    ...{ authenticatedAt: now, teamIds: ["team"] },
  };
  const call = async (path: string, init?: RequestInit) =>
    (await handleMcpConnectionsRequest(
      new Request(`${ORIGIN}/api/mcp-connections${path}`, {
        ...init,
        headers: { origin: ORIGIN, "content-type": "application/json" },
      }),
      { store: db, principal: member, now: () => now, plugins: signedInPlugins({ plugins: [] }) },
    ))!;
  const listed = (await (await call("")).json()) as { connections: { id: string }[] };
  expect(listed).toMatchObject({
    connections: [{ address: "/requests/notes", state: "active" }],
    plugins: [],
  });
  const body = JSON.stringify({ id: listed.connections[0]!.id });
  expect((await call("/revoke", { method: "POST", body })).status).toBe(200);
});
