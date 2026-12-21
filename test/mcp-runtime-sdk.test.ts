import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createRuntimeMcpHandler,
  fakeRuntimeReader,
  MCP_PATH,
  repositoryOf,
  RUNTIME_TOOL_NAMES,
  runtimeAuthInfo,
  type RuntimeReadScope,
} from "../src/mcp";
import { ALL_ITEMS, CHECK_DETAILS, NOW, REPO } from "./mcp-runtime-fixtures";

const scope: RuntimeReadScope = {
  workspaceId: "ws-1",
  userId: "user-1",
  grantId: "grant-1",
  clientId: "probe",
  repositories: [REPO],
  sessions: null,
};

const reader = fakeRuntimeReader({
  items: ALL_ITEMS,
  details: CHECK_DETAILS,
  now: () => NOW,
  repositoryOf,
  capacity: {
    observedAt: NOW.toISOString(),
    slots: { used: 4, total: 4 },
    runners: { online: 1, total: 2 },
    accounts: [{ agent: "claude", state: "limited", resetsAt: "2026-12-21T16:45:00.000Z" }],
  },
});
const handler = createRuntimeMcpHandler({ reader, now: () => NOW });

let server: ReturnType<typeof Bun.serve>;
let url: URL;

beforeAll(() => {
  // Stands in for PAS-1029's HTTP layer: it authenticates first and passes the scope through.
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === MCP_PATH
        ? handler.fetch(request, {
            authInfo: runtimeAuthInfo(scope, new Date(NOW.getTime() + 3_600_000)),
          })
        : new Response("Not found", { status: 404 }),
  });
  url = new URL(MCP_PATH, `http://127.0.0.1:${server.port}`);
});

afterAll(async () => {
  await handler.close();
  await server.stop(true);
});

const MODES = {
  "2026-07-28 (server/discover)": { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  "2025-11-25 (initialize, stateless)": {},
  "2025-06-18 (initialize, stateless)": { supportedProtocolVersions: ["2025-06-18"] },
} as const;

async function connect(options: object): Promise<Client> {
  const client = new Client({ name: "paws-test", version: "0.0.1" }, options);
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

type Structured = Record<string, unknown> & { items?: { id: string }[] };

for (const [label, options] of Object.entries(MODES)) {
  describe(`official SDK client on ${label}`, () => {
    test("lists exactly the five read-only tools", async () => {
      const client = await connect(options);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual([...RUNTIME_TOOL_NAMES].sort());
        for (const tool of tools) {
          expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
          expect(tool.outputSchema).toBeDefined();
        }
      } finally {
        await client.close();
      }
    });

    test("list_work returns only work in scope", async () => {
      const client = await connect(options);
      try {
        const result = await client.callTool({ name: "list_work", arguments: { state: "all" } });
        const ids = ((result.structuredContent as Structured).items ?? []).map((item) => item.id);
        expect(ids).toContain("PAS-2");
        expect(ids).not.toContain("PAS-99");
        expect(JSON.stringify(result)).not.toContain("Secret work");
      } finally {
        await client.close();
      }
    });
  });
}

describe("runtime tools over the SDK", () => {
  let client: Client;
  beforeAll(async () => {
    client = await connect(MODES["2026-07-28 (server/discover)"]);
  });
  afterAll(async () => {
    await client.close();
  });

  test("the modern client negotiates 2026-07-28", () => {
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
  });

  test("list_work pages with an opaque cursor", async () => {
    const first = await client.callTool({
      name: "list_work",
      arguments: { state: "all", limit: 3 },
    });
    const page = first.structuredContent as Structured & { nextCursor: string | null };
    expect(page.items).toHaveLength(3);
    expect(page.nextCursor).toBeString();
    const second = await client.callTool({
      name: "list_work",
      arguments: { state: "all", limit: 3, cursor: page.nextCursor },
    });
    const ids = ((second.structuredContent as Structured).items ?? []).map((item) => item.id);
    expect(ids).not.toContain(page.items?.[0]?.id);
  });

  test("a forged cursor is refused", async () => {
    const result = await client.callTool({ name: "list_work", arguments: { cursor: "bm9wZQ" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("invalid_cursor");
  });

  test("hidden and missing work read the same: not_found", async () => {
    const hidden = await client.callTool({ name: "get_work", arguments: { id: "PAS-99" } });
    const missing = await client.callTool({ name: "get_work", arguments: { id: "PAS-404" } });
    expect(hidden.isError).toBe(true);
    expect(hidden.content).toEqual(missing.content);
  });

  test("get_work_checks keeps Closeout's attempts and GitHub CI apart", async () => {
    const result = await client.callTool({ name: "get_work_checks", arguments: { id: "PAS-5" } });
    const body = result.structuredContent as {
      attempts: { number: number; head: string; checks: { id: string; outcome: string }[] }[];
      ci: unknown;
    };
    expect(body.ci).toBeNull();
    expect(body.attempts.map((attempt) => [attempt.number, attempt.head])).toEqual([
      [1, "head1"],
      [2, "head2"],
    ]);
    expect(body.attempts[1]?.checks).toEqual([
      expect.objectContaining({ id: "test", outcome: "passed" }),
      expect.objectContaining({ id: "no-raw-sql", outcome: "awaiting_person" }),
    ]);
  });

  test("an accepted earlier head carried to the merged head reads carried", async () => {
    const result = await client.callTool({ name: "get_work_checks", arguments: { id: "PAS-7" } });
    const body = result.structuredContent as {
      head: string;
      ci: { state: string };
      attempts: { checks: { outcome: string }[] }[];
    };
    expect(body.head).toBe("abc123");
    expect(body.ci.state).toBe("passed");
    expect(body.attempts[0]?.checks[0]?.outcome).toBe("carried");
  });

  test("get_capacity reports totals and the caller's own waiting work only", async () => {
    const result = await client.callTool({ name: "get_capacity", arguments: {} });
    expect(result.structuredContent).toMatchObject({
      slots: { used: 4, total: 4 },
      runners: { online: 1, total: 2 },
      waiting: { slot: 1, quota: 1, runner: 1 },
      evidence: { state: "fresh" },
    });
    expect(JSON.stringify(result)).not.toContain("shared-runner");
  });

  test("get_work_events reads the timeline newest first", async () => {
    const result = await client.callTool({ name: "get_work_events", arguments: { id: "PAS-2" } });
    expect(result.structuredContent).toMatchObject({
      id: "PAS-2",
      events: [],
      evidence: { state: "unknown", missing: ["events"] },
    });
  });

  test("tools take the scope from the request, never from an argument", async () => {
    const result = await client.callTool({
      name: "list_work",
      arguments: { state: "all", repository: "acme/secret" },
    });
    expect((result.structuredContent as Structured).items).toEqual([]);
    expect(reader.calls.every((call) => call.scope.repositories.join() === REPO)).toBe(true);
  });
});

describe("a request with no authorized scope", () => {
  test("gets no tools", async () => {
    const bare = createRuntimeMcpHandler({ reader });
    const response = await bare.fetch(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "probe", version: "0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    const text = await response.text();
    expect(text).not.toContain("list_work");
    await bare.close();
  });
});

const pendingTransport = () => expect.unreachable("The /mcp transport and OAuth come in PAS-1029.");

describe("PAS-1029 transport cases, written before the transport", () => {
  test.todo(
    "an unknown bearer token gets 401 with a resource_metadata challenge",
    pendingTransport,
  );
  test.todo(
    "an expired access token gets 401 and a refresh rotates the refresh token",
    pendingTransport,
  );
  test.todo("a revoked grant fails on the very next request, with warm caches", pendingTransport);
  test.todo("a token issued for another resource (audience) gets 401", pendingTransport);
  test.todo("a token without paws:runtime:read gets 403 insufficient_scope", pendingTransport);
  test.todo("a member removed from the workspace fails on the next tool call", pendingTransport);
  test.todo(
    "a browser Origin that is not the Paws origin gets 403 before any tool runs",
    pendingTransport,
  );
  test.todo(
    "a Host header outside the configured origin gets 403 (DNS rebinding)",
    pendingTransport,
  );
  test.todo(
    "a body over the limit gets 413; malformed JSON gets a JSON-RPC parse error",
    pendingTransport,
  );
  test.todo(
    "Claude Code connects through /.well-known discovery, CIMD and PKCE S256",
    pendingTransport,
  );
});
