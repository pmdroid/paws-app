import { test, expect } from "bun:test";
import { createFakeGitReader } from "../src/closeout-spec";
import {
  parseRepositoryConfig,
  readMirrorRepositoryConfig,
  livePreviewFor,
  secretsForRun,
} from "../src/repository-config";
import { createPluginRegistry, type JsonValue, type ExtensionContext } from "../src/plugins";
import { createProvider } from "../packages/plugin-1password/src/plugin";
import mcp, { allowed } from "../packages/plugin-mcp/src/plugin";

function context(settings: JsonValue, key = "example"): ExtensionContext {
  return {
    settings: async () => settings,
    secret: async () => key,
    signal: AbortSignal.timeout(2000),
    now: () => 1000,
  };
}
const yaml = `version: 1
preview:
  command: bun run dev
  port: 3000
  time_limit_minutes: 10
  secrets: [TEST_DB]
  fixtures: { NODE_ENV: development }
secrets:
  provider: secrets-provider:1password
  values:
    TEST_DB: {ref: op://ci/db/url, for: [checks, preview]}
    OTHER: op://ci/db/key
    AGENT_EXAMPLE: {ref: op://ci/db/example, for: [agent]}
tools: [agent-tool:mcp/sentry, agent-tool:unknown]
`;
test("trusted main supplies previews, browser checks and per-target names", async () => {
  const reader = createFakeGitReader({ ".agents/paws.yaml": yaml });
  const config = await readMirrorRepositoryConfig("mirror", reader);
  expect(config.error).toBeUndefined();
  expect(config.mainCommit).toBe(reader.commit);
  expect(config.browser_check).toEqual({ command: "bun run dev", port: 3000 });
  expect(livePreviewFor(config)).toMatchObject({ expose: "node_port", timeLimitMinutes: 10 });
  expect(secretsForRun(config, "implementer")).toEqual([
    { name: "TEST_DB", ref: "op://ci/db/url", targets: ["preview"] },
    { name: "AGENT_EXAMPLE", ref: "op://ci/db/example", targets: ["agent"] },
  ]);
  expect(secretsForRun(config, "checks").map((r) => r.name)).toEqual(["TEST_DB", "OTHER"]);
  expect(config.tools).toHaveLength(2);
  const candidate = parseRepositoryConfig(yaml, "probes");
  expect(candidate.tools).toBeUndefined();
  expect(candidate.secrets).toBeUndefined();
  expect(livePreviewFor(candidate)).toBeUndefined();
  expect(parseRepositoryConfig(yaml.replace("NODE_ENV", "APP_TOKEN")).error).toBeDefined();
  expect(parseRepositoryConfig(yaml.replace("TEST_DB:", "test:")).error).toBeDefined();
  const legacy = parseRepositoryConfig("version: 1\nbrowser_check: { command: dev, port: 4321 }");
  expect(legacy.browser_check?.port).toBe(4321);
  expect(livePreviewFor(legacy)).toBeUndefined();
});
test("1Password reads only authorized vaults and distinguishes missing and unavailable", async () => {
  const calls: string[] = [];
  const provider = createProvider(async (token, args) => {
    calls.push(args.at(-1)!);
    if (token === "expired") throw new Error("expired");
    return args.at(-1) === "op://ci/db/key" ? null : "fixture";
  });
  const config = { vaults: [{ name: "ci", repositories: ["acme/web"] }] };
  const request = {
    repository: "acme/web",
    itemId: "item",
    runId: "run",
    refs: [
      { name: "URL", ref: "op://ci/db/url" },
      { name: "KEY", ref: "op://ci/db/key" },
      { name: "DENIED", ref: "op://team/db/key" },
    ],
  };
  expect(await provider.resolve(context(config), request)).toEqual({
    values: { URL: "fixture" },
    missing: [
      { name: "KEY", reason: "not_found" },
      { name: "DENIED", reason: "not_allowed" },
    ],
  });
  expect(calls).toEqual(["op://ci/db/url", "op://ci/db/key"]);
  expect((await provider.resolve(context(config, "expired"), request)).missing[0]?.reason).toBe(
    "unavailable",
  );
  const registry = createPluginRegistry([provider, mcp()]);
  expect(registry.list()).toHaveLength(2);
});
test("the MCP catalog refuses write and destructive annotations even when confirmed", () => {
  expect(allowed({ readOnlyHint: false }, true)).toBe(false);
  expect(allowed({ readOnlyHint: true, destructiveHint: true }, true)).toBe(false);
  expect(allowed({}, true)).toBe(false);
  expect(allowed(undefined, true)).toBe(true);
  expect(allowed(undefined, false)).toBe(false);
});
test("Streamable HTTP initializes and refreshes once, then calls without listing again", async () => {
  const plugin = mcp();
  const ctx = context({ id: "docs", url: "https://docs.example.test/mcp", tools: ["search"] });
  const methods: string[] = [];
  const original = globalThis.fetch;
  const serve = async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer example");
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { method, id } = JSON.parse(String(init.body));
    methods.push(method);
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const result =
      method === "initialize"
        ? {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "Test", version: "1" },
          }
        : method === "tools/list"
          ? {
              tools: [
                {
                  name: "search",
                  inputSchema: { type: "object" },
                  annotations: { readOnlyHint: true },
                },
              ],
            }
          : { content: [{ type: "text", text: "result" }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  globalThis.fetch = Object.assign(serve, { preconnect: original.preconnect }) as typeof fetch;
  try {
    expect(await plugin.catalog!(ctx)).toMatchObject([{ name: "search", access: "read" }]);
    expect(
      await plugin.call(ctx, {
        itemId: "item",
        repository: "acme/web",
        role: "implementer",
        tool: "search",
        args: {},
      }),
    ).toMatchObject({ text: "result" });
    expect(methods.filter((m) => m === "tools/list")).toHaveLength(1);
  } finally {
    globalThis.fetch = original;
  }
});
