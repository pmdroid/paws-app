import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createRuntimeMcpHandler,
  fakeRuntimeReader,
  fakeWorkWriter,
  MCP_PATH,
  repositoryOf,
  RUNTIME_TOOL_NAMES,
  runtimeAuthInfo,
  WORK_WRITE_TOOL_NAMES,
  type RuntimeReadScope,
} from "../src/mcp";
import { ALL_ITEMS, NOW, REPO } from "./mcp-runtime-fixtures";

const base: RuntimeReadScope = {
  workspaceId: "ws-1",
  userId: "user-1",
  grantId: "grant-1",
  clientId: "probe",
  repositories: [REPO],
  sessions: null,
};

const writer = fakeWorkWriter({
  addWork: (_scope, input) =>
    input.title === "refuse me"
      ? { refused: true, message: "Only admins and members can add or start work." }
      : {
          id: "PAWS-7",
          url: "https://paws.example.test/dashboard/issues/PAWS-7",
          state: "proposed",
          created: true,
          replayed: false,
          repository: input.repository ?? null,
          notStored: input.labels === undefined ? [] : ["labels"],
        },
  startWork: (_scope, input) => ({
    id: input.id,
    status: "requested",
    message: "The start waits for a person's approval in Paws.",
    approvalUrl: "https://paws.example.test/dashboard/issues/PAWS-7",
    state: "proposed",
  }),
});
const reader = fakeRuntimeReader({ items: ALL_ITEMS, now: () => NOW, repositoryOf });
const handler = createRuntimeMcpHandler({ reader, writer, now: () => NOW });

let server: ReturnType<typeof Bun.serve>;
let url: URL;
let scope: RuntimeReadScope = base;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      handler.fetch(request, {
        authInfo: runtimeAuthInfo(scope, new Date(NOW.getTime() + 3_600_000)),
      }),
  });
  url = new URL(MCP_PATH, `http://127.0.0.1:${server.port}`);
});

afterAll(async () => {
  await handler.close();
  await server.stop(true);
});

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(url));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

const added = {
  title: "Fix the widget count",
  brief: "The count is off by one.",
  repository: REPO,
  idempotencyKey: "key-1",
};

test("a read-only connection gets no write tools", async () => {
  scope = base;
  const names = await withClient(async (client) =>
    (await client.listTools()).tools.map((t) => t.name),
  );
  expect(names.sort()).toEqual([...RUNTIME_TOOL_NAMES].sort());
  await expect(
    withClient((client) => client.callTool({ name: "add_work", arguments: added })),
  ).rejects.toThrow("Tool add_work not found");
  expect(writer.calls).toEqual([]);
});

test("a write connection adds work and asks to start it", async () => {
  scope = { ...base, write: true, startRepositories: [] };
  await withClient(async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of WORK_WRITE_TOOL_NAMES) expect(names).toContain(name);
    const add = await client.callTool({
      name: "add_work",
      arguments: { ...added, labels: ["bug"] },
    });
    expect(add.structuredContent).toMatchObject({
      id: "PAWS-7",
      state: "proposed",
      notStored: ["labels"],
    });
    const start = await client.callTool({
      name: "start_work",
      arguments: { id: "PAWS-7", idempotencyKey: "start-1" },
    });
    expect(start.structuredContent).toMatchObject({ status: "requested", state: "proposed" });
    const refused = await client.callTool({
      name: "add_work",
      arguments: { ...added, title: "refuse me" },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("Only admins and members");
  });
  expect(writer.calls.map((call) => call.tool)).toEqual(["add_work", "start_work", "add_work"]);
  expect(writer.calls[0]!.input).toMatchObject({ mode: "code", idempotencyKey: "key-1" });
});
