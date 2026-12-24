import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createRuntimeMcpHandler,
  fakeRuntimeReader,
  fakeWorkControl,
  MCP_PATH,
  repositoryOf,
  RUNTIME_READ_SCOPE,
  RUNTIME_TOOL_NAMES,
  runtimeAuthInfo,
  WORK_CONTROL_SCOPE,
  WORK_CONTROL_TOOLS,
  type RuntimeReadScope,
} from "../src/mcp";
import { ALL_ITEMS, NOW, REPO } from "./mcp-runtime-fixtures";

const control = fakeWorkControl((call) =>
  call.workId === "stale" ? { status: "refused", reason: "version_conflict" } : {},
);
const handler = createRuntimeMcpHandler({
  reader: fakeRuntimeReader({ items: ALL_ITEMS, now: () => NOW, repositoryOf }),
  control,
  now: () => NOW,
});
const scopeOf = (scopes: string[]): RuntimeReadScope => ({
  workspaceId: "ws-1",
  userId: "user-1",
  grantId: scopes.join(","),
  clientId: "probe",
  repositories: [REPO],
  sessions: null,
  scopes,
});

let server: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url);
      const scopes = url.searchParams.get("control")
        ? [RUNTIME_READ_SCOPE, WORK_CONTROL_SCOPE]
        : [RUNTIME_READ_SCOPE];
      return handler.fetch(request, {
        authInfo: runtimeAuthInfo(scopeOf(scopes), new Date(NOW.getTime() + 3_600_000)),
      });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await handler.close();
  await server.stop(true);
});

async function connect(withControl: boolean) {
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  const url = new URL(`${MCP_PATH}${withControl ? "?control=1" : ""}`, origin);
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

type ErrorBody = { code: string; receiptId: string | null };
const errorOf = (result: { content: unknown }) =>
  JSON.parse((result.content as { text: string }[])[0]!.text) as ErrorBody;
const args = (workId: string, key: string, extra: Record<string, unknown> = {}) => ({
  work_id: workId,
  expected_version: 3,
  idempotency_key: key,
  ...extra,
});

test("tools/list names the three control tools and no other write", async () => {
  const client = await connect(true);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual([...RUNTIME_TOOL_NAMES, ...Object.keys(WORK_CONTROL_TOOLS)].sort());
    for (const name of ["resume_now", "clear_stuck_agent", "take_over", "retry"])
      expect(names.some((entry) => entry.includes(name))).toBe(false);
    const stop = tools.find((tool) => tool.name === "stop_work")!;
    expect(stop.description).toContain("ends the work for good and may close its pull request");
    expect(stop.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  } finally {
    await client.close();
  }
});

test("stop_work without confirm true answers confirm_required and asks nothing", async () => {
  const client = await connect(true);
  try {
    for (const confirm of [undefined, false, "true", 1]) {
      const result = await client.callTool({
        name: "stop_work",
        arguments: args("PAS-2", "stop-key-1", confirm === undefined ? {} : { confirm }),
      });
      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe("confirm_required");
    }
    expect(control.calls.filter((entry) => entry.call.action === "stop")).toHaveLength(0);
    const confirmed = await client.callTool({
      name: "stop_work",
      arguments: args("PAS-2", "stop-key-2", { confirm: true }),
    });
    expect(confirmed.isError).toBeFalsy();
    expect(confirmed.structuredContent).toMatchObject({ receipt: { status: "requested" } });
  } finally {
    await client.close();
  }
});

test("a read-only scope gets insufficient_scope from every control tool", async () => {
  const before = control.calls.length;
  const client = await connect(false);
  try {
    for (const name of Object.keys(WORK_CONTROL_TOOLS)) {
      const result = await client.callTool({
        name,
        arguments: args("PAS-2", `read-only-${name}`, { confirm: true }),
      });
      expect(errorOf(result).code).toBe("insufficient_scope");
    }
    expect(control.calls.length).toBe(before);
  } finally {
    await client.close();
  }
});

test("a refused receipt is the tool's error, and the same key returns the same receipt", async () => {
  const client = await connect(true);
  try {
    const stale = await client.callTool({
      name: "pause_work",
      arguments: args("stale", "key-stale"),
    });
    expect(errorOf(stale)).toMatchObject({ code: "version_conflict" });
    const first = await client.callTool({
      name: "pause_work",
      arguments: args("PAS-2", "key-same"),
    });
    const second = await client.callTool({
      name: "pause_work",
      arguments: args("PAS-2", "key-same"),
    });
    expect(second.structuredContent).toEqual(first.structuredContent);
  } finally {
    await client.close();
  }
});
