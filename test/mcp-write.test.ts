import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createMcpGrantSteps,
  insertMcpTokenSteps,
  mcpWorkOriginSteps,
  putWorkspaceUser,
  revokeMcpGrantSteps,
  syncWorkspaceMember,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import {
  addMcpWork,
  addWorkRequestDigest,
  fakeRuntimeReader,
  MCP_PATH,
  repositoryOf,
  RUNTIME_READ_SCOPE as READ,
  WORK_WRITE_SCOPE as WRITE,
  WRITE_ERRORS,
} from "../src/mcp";
import { createMcpEndpoint, type McpEndpoint } from "../src/mcp-oauth";
import { issueWorkspaceSession, workspaceSessionCookie } from "../src/workspace";
import { ALL_ITEMS, NOW, OTHER_REPO, REPO } from "./mcp-runtime-fixtures";
import { tempStore } from "./pglite";

const ORIGIN = "https://paws.example";
const CLIENT_ID = "https://client.example/meta.json";
const REDIRECT = "http://localhost:50295/callback";
const START = NOW.getTime();
const WS = "ws";
const BOTH = [READ, WRITE];
const ADD = {
  title: "Fix the flaky login test",
  brief: "It fails one run in ten.",
  idempotencyKey: "k1",
};
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "probe", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

let db: Db;
let endpoint: McpEndpoint;
let closeStore: () => Promise<void>;
const send = async (request: Request) =>
  (await endpoint.handle(request, { ip: "203.0.113.1" })) ?? new Response(null, { status: 404 });

/** Ada (member) and Bo (admin) are in team-a, which maps REPO; only Cy's team-b maps OTHER_REPO. */
beforeEach(async () => {
  ({ db, close: closeStore } = await tempStore());
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: WS, linearOrganizationId: "o", name: "A", createdAt: 0 }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values([
        { workspaceId: WS, repository: REPO, teamId: "team-a" },
        { workspaceId: WS, repository: OTHER_REPO, teamId: "team-b" },
      ]),
    );
    yield* upsertMcpClientSteps(q, {
      workspaceId: WS,
      clientId: CLIENT_ID,
      kind: "cimd",
      name: "Claude Code",
      redirectUris: [REDIRECT],
      createdAt: START,
      metadataFetchedAt: START,
    });
  });
  for (const [id, role, team] of [
    ["ada", "member", "team-a"],
    ["bo", "admin", "team-a"],
    ["cy", "member", "team-b"],
  ] as const) {
    await putWorkspaceUser(db, { id, linearUserId: `l-${id}`, name: id, email: `${id}@x.test` });
    await syncWorkspaceMember(db, {
      workspaceId: WS,
      userId: id,
      role,
      active: true,
      teamIds: [team],
      now: START,
    });
  }
  endpoint = createMcpEndpoint({
    store: db,
    origin: () => ORIGIN,
    reader: fakeRuntimeReader({ items: ALL_ITEMS, now: () => NOW, repositoryOf }),
    registrationKey: randomBytes(32),
    now: () => START,
    fetchClientMetadata: async (url) => ({
      client_id: url.toString(),
      client_name: "Claude Code",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    }),
  });
});
afterEach(async () => {
  await endpoint.close();
  await closeStore();
});

/** A connection stored as consent stores it, with one access token. */
async function connection(user: string, scopes: string[], repositories: string[] | null = null) {
  const grantId = `grant-${user}-${scopes.length}-${repositories?.length ?? "all"}`;
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await db.run(function* (q) {
    yield* createMcpGrantSteps(q, {
      ...{ id: grantId, workspaceId: WS, userId: user, clientId: CLIENT_ID, label: "c" },
      ...{ scopes, repositories, expiresAt: START + 60 * 60_000, now: START },
    });
    yield* insertMcpTokenSteps(q, {
      tokenHash,
      grantId,
      kind: "access",
      expiresAt: START + 60_000,
      now: START,
    });
  });
  const scope = { workspaceId: WS, userId: user, grantId, clientId: CLIENT_ID, sessions: null };
  return { grantId, token, scope };
}

/** One raw `tools/call` over /mcp, as an HTTP client sends it; `legacy` uses a 2025 revision. */
function callTool(token: string, name: string, args: Record<string, unknown>, legacy = false) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    ...(legacy
      ? { "mcp-protocol-version": "2025-11-25" }
      : { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name }),
  };
  const params = { name, arguments: args, ...(legacy ? {} : { _meta: META }) };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
  return send(new Request(`${ORIGIN}${MCP_PATH}`, { method: "POST", headers, body }));
}

type ToolAnswer = { isError?: boolean; content: { text: string }[] };
async function result(response: Promise<Response>): Promise<ToolAnswer> {
  const res = await response;
  expect(res.status).toBe(200);
  const text = await res.text();
  return JSON.parse(text.startsWith("{") ? text : /^data: (.*)$/m.exec(text)![1]!).result;
}

async function audits() {
  const rows = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
  return rows
    .filter((row) => row.action.startsWith("mcp.write."))
    .map((row) => ({ userId: row.userId, action: row.action, ...JSON.parse(row.subject) }));
}
const items = () =>
  db.run((q) =>
    q.all(q.orm.select({ id: q.t.workItem.id, state: q.t.workItem.state }).from(q.t.workItem)),
  );

describe("MCP write tools", () => {
  test("add_work saves one proposed item with one accepted record; start_work only asks", async () => {
    const { grantId, token } = await connection("ada", BOTH);
    const client = new Client({ name: "paws-test", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}${MCP_PATH}`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: (input, init) => send(new Request(input.toString(), init)),
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("add_work");
    const args = { ...ADD, repository: REPO };
    const added = await client.callTool({ name: "add_work", arguments: args });
    const { key, address } = added.structuredContent as { key: string; address: string };
    expect(added.structuredContent).toMatchObject({ state: "proposed", replayed: false });
    expect(address).toBe(`${ORIGIN}/dashboard/issues/${key}`);
    const again = await client.callTool({ name: "add_work", arguments: args });
    expect(again.structuredContent).toMatchObject({ key, replayed: true });
    const started = await client.callTool({ name: "start_work", arguments: { id: key } });
    expect(started.structuredContent).toMatchObject({ key, start: "requested" });
    await client.close();

    expect(await items()).toEqual([{ id: key, state: "proposed" }]);
    const origin = await db.run((q) => mcpWorkOriginSteps(q, key));
    expect(origin).toMatchObject({ grantId, userId: "ada", startRequest: { at: START, grantId } });
    expect(origin?.requestDigest).toBe(addWorkRequestDigest({ ...args, mode: "code" }));
    const records = await audits();
    expect(records.map((row) => [row.tool, row.error])).toEqual([
      ["add_work", null],
      ["add_work", null],
      ["start_work", null],
    ]);
    expect(records[0]).toEqual({
      ...{ userId: "ada", action: "mcp.write.accepted", connection: grantId },
      ...{ tool: "add_work", item: key, error: null },
    });
    expect(JSON.stringify(records)).not.toContain(ADD.brief);
  });

  test("a connection made before write tools existed gets the scope error and saves nothing", async () => {
    const { grantId, token } = await connection("ada", [READ]);
    const response = await callTool(token, "add_work", ADD);
    expect(response.status).toBe(403);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`scope="${READ} ${WRITE}"`);
    expect(challenge).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect((await callTool(token, "start_work", { id: "x" }, true)).status).toBe(403);
    expect(await items()).toEqual([]);
    expect(await audits()).toEqual(
      ["add_work", "start_work"].map((tool) => ({
        ...{ userId: "ada", action: "mcp.write.refused", connection: grantId },
        ...{ tool, item: null, error: "insufficient_scope" },
      })),
    );
  });

  test("consent grants the write scope only when the client asks for it", async () => {
    const { token: sessionToken, session } = await issueWorkspaceSession(db, {
      ...{ workspaceId: WS, userId: "ada", now: START },
    });
    const cookie = workspaceSessionCookie(sessionToken).split(";")[0]!;
    async function consent(scope: string) {
      const verifier = randomBytes(32).toString("base64url");
      const form = new URLSearchParams({
        ...{ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, scope },
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        ...{ csrf: session.csrfToken, decision: "allow", days: "30", access: "all" },
      });
      const page = await send(
        new Request(`${ORIGIN}/oauth/authorize?${form}`, { headers: { cookie } }),
      );
      expect(await page.text()).toContain(
        scope.includes(WRITE) ? "add work as you" : "can't start",
      );
      const headers = {
        origin: ORIGIN,
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      };
      const allowed = await send(
        new Request(`${ORIGIN}/oauth/authorize`, {
          method: "POST",
          redirect: "manual",
          headers,
          body: `${form}`,
        }),
      );
      const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
      const body = new URLSearchParams({
        ...{ grant_type: "authorization_code", code, code_verifier: verifier },
        ...{ client_id: CLIENT_ID, redirect_uri: REDIRECT },
      });
      const tokens = await send(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `${body}`,
        }),
      );
      return (await tokens.json()) as { access_token: string; scope: string };
    }
    const read = await consent(READ);
    expect(read.scope).toBe(READ);
    expect((await callTool(read.access_token, "add_work", ADD)).status).toBe(403);
    const write = await consent(BOTH.join(" "));
    expect(write.scope).toBe(BOTH.join(" "));
    expect((await result(callTool(write.access_token, "add_work", ADD))).isError).toBeFalsy();
  });

  test("unreachable and unknown work give the same not_found, each audited, for an admin too", async () => {
    const cy = await connection("cy", BOTH);
    const hidden: string[] = [];
    for (const repository of [OTHER_REPO, undefined]) {
      const input = { ...ADD, repository, idempotencyKey: `cy-${repository}` };
      const added = await addMcpWork(db, { ...cy.scope, repositories: [OTHER_REPO] }, input, {
        now: START,
      });
      if (added.ok) hidden.push(added.itemId);
    }
    expect(hidden).toHaveLength(2);
    // Ada can't see OTHER_REPO. Bo is an admin, who sees every repository, but this connection
    // is narrowed to REPO. Work with no repository is reachable only by the member who added it.
    const ada = await connection("ada", BOTH);
    const bo = await connection("bo", BOTH, [REPO]);
    const calls = [
      ...[ada, bo].flatMap(({ token }) => [
        ...hidden.map((id) => [token, "start_work", { id }] as const),
        [token, "start_work", { id: "01JUNKNOWNITEM00000000000" }] as const,
      ]),
      [bo.token, "add_work", { ...ADD, repository: OTHER_REPO }] as const,
    ];
    const answers = new Set<string>();
    for (const [token, tool, args] of calls) {
      const answer = await result(callTool(token, tool, args));
      expect(answer.isError).toBe(true);
      answers.add(answer.content[0]!.text);
    }
    expect([...answers]).toEqual([
      JSON.stringify({ code: "not_found", message: WRITE_ERRORS.not_found }),
    ]);
    const refused = (await audits()).filter((row) => row.connection !== cy.grantId);
    expect(refused).toHaveLength(calls.length);
    expect(refused.every((row) => row.error === "not_found" && row.item === null)).toBe(true);
    expect(
      refused.filter((row) => row.connection === bo.grantId).every((row) => row.userId === "bo"),
    ).toBe(true);
    expect(await items()).toHaveLength(2);
    for (const id of hidden)
      expect((await db.run((q) => mcpWorkOriginSteps(q, id)))?.startRequest).toBeNull();
  });

  test("a revoked connection is refused and writes nothing", async () => {
    const { grantId, token } = await connection("ada", BOTH);
    await db.run((q) =>
      revokeMcpGrantSteps(q, { workspaceId: WS, userId: "ada", grantId, now: START, reason: "t" }),
    );
    expect((await callTool(token, "add_work", ADD)).status).toBe(401);
    expect(await items()).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  test("the connection's request limit refuses add_work before the tool runs", async () => {
    const { token } = await connection("ada", BOTH);
    let status = 200;
    for (let call = 0; call < 200 && status !== 429; call += 1)
      status = (await callTool(token, "get_capacity", {})).status;
    expect(status).toBe(429);
    expect((await callTool(token, "add_work", ADD)).status).toBe(429);
    expect(await items()).toEqual([]);
    expect(await audits()).toEqual([]);
  });
});
