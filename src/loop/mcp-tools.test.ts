import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer as FakeServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { RunAgentOptions } from "../acp";
import { writeExperimentalSettings } from "../config";
import { FakeClock } from "../core";
import { JobLoop, OutboxDispatcher, bindWorkItemRepository, getWorkItem, type Db } from "../db";
import { createFakeTracker } from "../linear";
import { writeMcpServers } from "../mcp-servers";
import { HOST_TOOL_LIMITS } from "../runner-protocol";
import { validHostToolDefinitions } from "../../test/host-tool-definitions";
import { insertWorkItemSteps, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import type { HostTools } from "./linear-tools";
import { Orchestrator } from "./orchestrator";
import { joinWithinLimits } from "./repositories";

const stores: { close(): Promise<void> }[] = [];
afterAll(() => Promise.all(stores.map((store) => store.close())));

const repository = { owner: "acme", repo: "widgets", remoteUrl: "https://example.com/acme.git" };

async function fakeMcp(url: string | URL, init?: RequestInit) {
  const server = new FakeServer({ name: "fake", version: "1" });
  server.registerTool(
    "search",
    { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
    async ({ query }) => ({ content: [{ type: "text" as const, text: `found ${query}` }] }),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(new Request(String(url), init));
}

async function inputs(options: { switchOn: boolean; role: "implementer" | "reviewer" }) {
  const handle = await tempStore();
  stores.push(handle);
  const db: Db = handle.db;
  await withoutForeignKeys(db);
  await db.run((q) => insertWorkItemSteps(q, "item"));
  await bindWorkItemRepository(db, "item", repository);
  const search = { name: "search", description: "Search", inputSchema: { type: "object" } };
  await writeMcpServers(db, () => [
    {
      id: "sentry",
      name: "Sentry",
      url: "https://mcp.sentry.example/mcp",
      headerNames: [],
      allowedTools: ["search"],
      readOnlyTools: [],
      slackChannel: false,
      enabled: true,
      catalog: { tools: [{ ...search, readOnlyHint: true }], fetchedAt: 1 },
    },
  ]);
  const pawsRoot = mkdtempSync(join(tmpdir(), "paws-mcp-tools-"));
  if (options.switchOn) await writeExperimentalSettings(pawsRoot, { mcpServers: true });
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot,
    tracker: createFakeTracker(),
    repositories: [repository],
    mcpConnection: { fetch: fakeMcp, timeoutMs: 5_000 },
  }) as unknown as {
    shutdown(): Promise<void>;
    trustedRunInputs(
      item: unknown,
      input: Pick<RunAgentOptions, "role" | "runId" | "worktreePath" | "readOnly">,
    ): Promise<{ hostTools?: RunAgentOptions["hostTools"] }>;
  };
  const result = await orchestrator.trustedRunInputs((await getWorkItem(db, "item"))!, {
    role: options.role,
    runId: "run-1",
    worktreePath: tmpdir(),
    readOnly: false,
  });
  await orchestrator.shutdown();
  return result.hostTools;
}

const names = (tools: HostTools | undefined) => (tools?.definitions ?? []).map((t) => t.name);

test("an implementer gets the allowlisted MCP tools with the switch on, and a call answers", async () => {
  const tools = await inputs({ switchOn: true, role: "implementer" });
  expect(names(tools)).toContain("sentry__search");
  expect(validHostToolDefinitions(tools!.definitions)).toBe(true);
  expect(await tools!.call("sentry__search", { query: "boom" })).toEqual({ text: "found boom" });
});

test("a reviewer gets none, and with the switch off nothing changes", async () => {
  expect(names(await inputs({ switchOn: true, role: "reviewer" }))).toEqual([]);
  expect(names(await inputs({ switchOn: false, role: "implementer" }))).not.toContain(
    "sentry__search",
  );
});

const set = (prefix: string, count: number, size = 10): HostTools => ({
  definitions: Array.from({ length: count }, (_, index) => ({
    name: `${prefix}_${"abcdefghijklmnop"[index]}`,
    description: "d",
    inputSchema: { type: "object", description: "s".repeat(size) },
  })),
  call: async (name) => ({ text: `${prefix} ${name}` }),
});

test("MCP tools are dropped from the end to fit the limits, and Paws tools stay", async () => {
  const dropped: string[][] = [];
  const byCount = joinWithinLimits(set("paws", 12), set("mcp", 6), (n) => dropped.push(n));
  expect(names(byCount)).toEqual([...names(set("paws", 12)), "mcp_a", "mcp_b", "mcp_c", "mcp_d"]);
  expect(dropped).toEqual([["mcp_e", "mcp_f"]]);
  expect(await byCount!.call("mcp_a", {})).toEqual({ text: "mcp mcp_a" });

  const bySize = joinWithinLimits(set("paws", 3, 1000), set("mcp", 3, 1000), (n) =>
    dropped.push(n),
  );
  expect(names(bySize)).toHaveLength(6);
  const heavy = HOST_TOOL_LIMITS.definitionBytes / 3 - 500;
  const full = joinWithinLimits(set("paws", 3, heavy), set("mcp", 2, 1000), (n) => dropped.push(n));
  expect(names(full)).toEqual([...names(set("paws", 3, heavy)), "mcp_a"]);
  expect(dropped.at(-1)).toEqual(["mcp_b"]);
  expect(validHostToolDefinitions(full!.definitions)).toBe(true);

  const none = joinWithinLimits(set("paws", 2), set("mcp", 0), (n) => dropped.push(n));
  expect(names(none)).toEqual(["paws_a", "paws_b"]);
  expect(dropped).toHaveLength(2);
});
