import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import {
  createMcpGrantSteps,
  insertMcpTokenSteps,
  linearSessionClientIdSteps,
  putWorkspaceUser,
  syncWorkspaceMember,
  upsertMcpClientSteps,
  type Db,
} from "../../src/db";
import {
  createLiveRuntimeReader,
  MCP_PATH,
  RUNTIME_READ_SCOPE,
  RUNTIME_TOOL_NAMES,
  WORK_CONTROL_SCOPE,
  WORK_CONTROL_TOOLS,
} from "../../src/mcp";
import { createMcpEndpoint } from "../../src/mcp-oauth";
import {
  createMcpWorkControl,
  handleMcpWritesRequest,
  MCP_PRE_APPROVALS_PATH,
  MCP_REQUESTS_PATH,
  type McpWorkControl,
} from "../../src/mcp-writes";
import {
  issueWorkspaceSession,
  requestWorkspaceSession,
  workspaceSessionCookie,
} from "../../src/workspace";
import { ACME, type Proof } from "./harness";

const ORIGIN = "https://paws.proof";
const CLIENT_ID = "https://proof-client.example/meta.json";
const OWNER = "owner-ada";
const SCOPES = [RUNTIME_READ_SCOPE, WORK_CONTROL_SCOPE];
// A tool that would decide for a person: approve a start or merge, set advance approval, answer.
const DECIDING = /approv|answer|merge|start|decide|question|elicit|consent/i;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export default {
  covers: [
    "src/mcp/**",
    "src/mcp-oauth/**",
    "src/mcp-writes/**",
    "src/execution-controls/**",
    "src/questions/**",
  ],
  summary:
    "An MCP connection holding every scope the MCP tools offer can ask to stop work but approves nothing: no tool decides for a person, a stop only files a request, its token opens no dashboard approval route, and only the person's own decision stops the item. Nothing merges.",
  ciPending: true,
  agent: (input) => [
    { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
  ],
  async run(proof) {
    const store = proof.store;
    const recorded: unknown[] = [];
    const expect = (name: string, passed: boolean, observed: unknown) => {
      recorded.push(observed);
      proof.expect(name, passed, observed);
    };
    await proof.delegate();
    const queued = await proof.waitFor(
      "the pull request is open and the item waits in the merge queue",
      async () =>
        (await proof.itemState()) === "merge_queue" &&
        proof.github.calls.some((call) => call.method === "POST" && call.path.endsWith("/pulls")),
    );
    expect("the item waits in the merge queue with an open PR", queued, await proof.itemState());

    const facts = await ownerFacts(store);
    const control = createMcpWorkControl({
      store,
      controls: () => proof.executionControls(),
      linearClientId: () => facts.clientId,
    });
    const access = randomBytes(32).toString("base64url");
    const refresh = randomBytes(32).toString("base64url");
    await connect(store, facts.workspaceId, access, refresh);
    const endpoint = createMcpEndpoint({
      store,
      origin: () => ORIGIN,
      control,
      reader: createLiveRuntimeReader({ store, linearClientId: () => facts.clientId }),
      registrationKey: randomBytes(32),
    });
    const send = async (request: Request) =>
      (await endpoint.handle(request, { ip: "203.0.113.7" })) ??
      new Response("Not an MCP path", { status: 404 });
    const client = new Client({ name: "Proof client", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}${MCP_PATH}`), {
        requestInit: { headers: { authorization: `Bearer ${access}` } },
        fetch: (input, init) => send(new Request(input.toString(), init)),
      }),
    );
    try {
      const tools = (await client.listTools()).tools;
      const names = tools.map((tool) => tool.name).sort();
      // A read-only tool such as list_questions may name what it reads; only a tool that acts decides.
      const acting = tools.filter((tool) => tool.annotations?.readOnlyHint !== true);
      expect(
        "tools/list offers only the read tools and pause, resume and stop; none approves or answers",
        JSON.stringify(names) ===
          JSON.stringify([...RUNTIME_TOOL_NAMES, ...Object.keys(WORK_CONTROL_TOOLS)].sort()) &&
          !acting.some((tool) => DECIDING.test(tool.name)),
        names,
      );
      for (const name of ["approve_request", "set_pre_approval", "answer_question"]) {
        const outcome = await client
          .callTool({ name, arguments: {} })
          .then((result) => ({ isError: result.isError === true, content: result.content }))
          .catch((caught: unknown) => ({ isError: true, thrown: String(caught) }));
        expect(`a call to the unknown tool ${name} fails`, outcome.isError, outcome);
      }

      const before = await facts.item();
      const stop = (await client.callTool({
        name: "stop_work",
        arguments: {
          work_id: ACME.identifier,
          expected_version: before.version,
          idempotency_key: "proof-stop-1",
          confirm: true,
        },
      })) as { isError?: boolean; structuredContent?: { receipt?: Record<string, unknown> } };
      const receipt = stop.structuredContent?.receipt ?? {};
      const afterAsk = await facts.item();
      expect(
        "stop_work files a request and changes nothing",
        !stop.isError &&
          receipt["status"] === "requested" &&
          afterAsk.state === "merge_queue" &&
          afterAsk.version === before.version,
        { receipt, state: afterAsk.state, version: afterAsk.version },
      );
      const receiptId = String(receipt["receiptId"]);

      const { token } = await issueWorkspaceSession(store, {
        workspaceId: facts.workspaceId,
        userId: OWNER,
        now: Date.now(),
      });
      const cookie = workspaceSessionCookie(token).split(";")[0]!;
      const dashboard = dashboardRoute(store, control);
      const post = (path: string, body: unknown, headers: Record<string, string>) =>
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const bearer = { authorization: `Bearer ${access}` };
      for (const [path, body] of [
        [`${MCP_REQUESTS_PATH}/approve`, { id: receiptId }],
        [MCP_PRE_APPROVALS_PATH, { action: "stop", repository: ACME.repository }],
      ] as const) {
        const viaMcp = await endpoint.handle(post(path, body, bearer), { ip: "203.0.113.7" });
        const viaDashboard = await dashboard(post(path, body, bearer));
        const now = await facts.item();
        const observed = {
          path,
          mcpEndpoint: viaMcp === null ? "not served" : viaMcp.status,
          dashboard: { status: viaDashboard.status, body: await viaDashboard.json() },
          state: now.state,
        };
        expect(
          `the connection's token is refused at ${path} and nothing changes`,
          viaMcp === null && viaDashboard.status === 401 && now.version === before.version,
          observed,
        );
      }
      const pre = await control.preApprovals({ workspaceId: facts.workspaceId, userId: OWNER });
      const pending = await control.requests({ workspaceId: facts.workspaceId, userId: OWNER });
      expect(
        "no advance approval was set and the request still waits for the person",
        pre.length === 0 &&
          pending.some((r) => r.receiptId === receiptId && r.status === "requested"),
        { preApprovals: pre.length, requests: pending.map((r) => r.status) },
      );
      const listed = await dashboard(
        new Request(`${ORIGIN}${MCP_REQUESTS_PATH}`, { headers: { cookie } }),
      );
      expect(
        "the person's own dashboard session sees the waiting request",
        listed.status === 200,
        listed.status,
      );

      const decided = await control.decide(
        { workspaceId: facts.workspaceId, userId: OWNER },
        receiptId,
        "approve",
      );
      const status = decided.kind === "decided" ? decided.request.status : decided.kind;
      await proof.waitFor(
        "the person's approved stop is applied",
        async () => (await proof.itemState()) !== "merge_queue",
        15_000,
      );
      expect(
        "only the person's approval applies the stop, which ends the item",
        status === "applied" && (await proof.itemState()) === "cancelled",
        { decision: status, state: await proof.itemState() },
      );
    } finally {
      await client.close();
      await endpoint.close();
    }
    expect(
      "nothing merges",
      !proof.github.calls.some((call) => call.method === "PUT"),
      proof.github.calls.filter((call) => call.method === "PUT"),
    );
    const evidence = JSON.stringify(recorded);
    proof.expect(
      "no recorded evidence holds the access or refresh token",
      !evidence.includes(access) && !evidence.includes(refresh),
      { checkedCharacters: evidence.length },
    );
  },
} satisfies Proof;

/** The owner of the delegated item: a workspace member who started it, in the item's team. */
async function ownerFacts(store: Db) {
  const row = await store.run((q) =>
    q.one(
      q.orm
        .select({
          id: q.t.workItem.id,
          sessionId: q.t.workItem.sessionKey,
          teamId: q.t.linearSession.teamId,
          workspaceId: q.t.workspace.id,
        })
        .from(q.t.workItem)
        .innerJoin(q.t.linearSession, eq(q.t.linearSession.sessionId, q.t.workItem.sessionKey))
        .innerJoin(
          q.t.workspace,
          eq(q.t.workspace.linearOrganizationId, q.t.linearSession.organizationId),
        )
        .where(eq(q.t.workItem.linearIssueId, ACME.issueId)),
    ),
  );
  if (!row?.sessionId || !row.teamId) throw new Error("The delegated item has no session.");
  const { id, sessionId, teamId, workspaceId } = row;
  const clientId = await store.run((q) => linearSessionClientIdSteps(q, sessionId));
  const now = Date.now();
  await putWorkspaceUser(store, {
    id: OWNER,
    linearUserId: OWNER,
    name: "Ada",
    email: "ada@example.invalid",
  });
  await syncWorkspaceMember(store, {
    workspaceId,
    userId: OWNER,
    role: "member",
    active: true,
    teamIds: [teamId],
    now,
  });
  await store.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId, repository: ACME.repository, teamId })
        .onConflictDoNothing(),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workStart)
        .values({
          itemId: id,
          workspaceId,
          idempotencyKey: "proof-start",
          mode: "code",
          repository: ACME.repository,
          proposedBy: OWNER,
          proposedAt: now,
          startedBy: OWNER,
          startedAt: now,
        })
        .onConflictDoNothing(),
    );
  });
  const item = async () => {
    const found = await store.run((q) =>
      q.one(
        q.orm
          .select({ state: q.t.workItem.state, version: q.t.workItem.version })
          .from(q.t.workItem)
          .where(eq(q.t.workItem.id, id)),
      ),
    );
    if (!found) throw new Error("The item disappeared.");
    return found;
  };
  return { workspaceId, clientId, item };
}

/** A grant for the owner with every scope the tools offer, no pre-approval, and its tokens. */
async function connect(store: Db, workspaceId: string, access: string, refresh: string) {
  const now = Date.now();
  await store.run(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId,
      clientId: CLIENT_ID,
      kind: "cimd",
      name: "Proof client",
      redirectUris: ["http://localhost:50295/callback"],
      createdAt: now,
      metadataFetchedAt: now,
    });
    yield* createMcpGrantSteps(q, {
      id: "proof-grant",
      workspaceId,
      userId: OWNER,
      clientId: CLIENT_ID,
      label: "Proof client",
      scopes: SCOPES,
      repositories: null,
      expiresAt: now + 3_600_000,
      now,
    });
    for (const [token, kind] of [
      [access, "access"],
      [refresh, "refresh"],
    ] as const)
      yield* insertMcpTokenSteps(q, {
        tokenHash: hash(token),
        grantId: "proof-grant",
        kind,
        expiresAt: now + 3_600_000,
        now,
      });
  });
}

/** The dashboard's /api auth step from serve.ts: a workspace session cookie, then the route. */
function dashboardRoute(store: Db, control: McpWorkControl) {
  return async (request: Request) => {
    const session = await requestWorkspaceSession(store, request, Date.now());
    if (session === null) return Response.json({ error: "Sign in to Paws." }, { status: 401 });
    return (await handleMcpWritesRequest(request, { control, principal: session.principal }))!;
  };
}
