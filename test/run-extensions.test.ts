import { test, expect } from "bun:test";
import { createHmac } from "node:crypto";
import { createFakeGitReader } from "../src/closeout-spec";
import {
  parseRepositoryConfig,
  readMirrorRepositoryConfig,
  livePreviewFor,
  secretsForRun,
} from "../src/repository-config";
import {
  createPluginRegistry,
  type JsonValue,
  type ExtensionContext,
  type HostCheck,
} from "../src/plugins";
import { createProvider } from "../packages/plugin-1password/src/plugin";
import ci from "../packages/plugin-ci-main/src/plugin";
import sentry from "../packages/plugin-sentry/src/plugin";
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
  const registry = createPluginRegistry([provider, ci(), sentry(), mcp()]);
  expect(registry.list()).toHaveLength(4);
});
test("Sentry checks the signature on the original body, severity and count", async () => {
  const plugin = sentry();
  const ctx = context({
    organization: "acme",
    projects: { web: { repository: "acme/web", min_events: 5 } },
  });
  async function send(count: number, level: string, tamper = false) {
    const body = Buffer.from(
      JSON.stringify({
        action: "created",
        data: { issue: { project: { slug: "web" }, id: "42", title: "Error", count, level } },
      }),
    );
    const signature = createHmac("sha256", "example").update(body).digest("hex");
    if (tamper) body[0] = 0;
    const result = await plugin.webhook!(ctx, {
      body,
      headers: { "sentry-hook-signature": signature },
      receivedAtMs: 1000,
    });
    return result.verified ? result.signals : null;
  }
  expect(await send(6, "error")).toMatchObject([
    { fingerprint: "sentry:42", repository: "acme/web" },
  ]);
  expect(await send(6, "fatal", true)).toBeNull();
  expect(await send(4, "fatal")).toEqual([]);
  expect(await send(20, "warning")).toEqual([]);
});
test("Sentry's check names a missing secret, an unmapped project and a refused token", async () => {
  const plugin = sentry();
  const original = globalThis.fetch;
  const asked: string[] = [];
  let status = 200;
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(String(input));
    return new Response("{}", { status });
  }) as typeof fetch;
  try {
    const settings = { organization: "acme", projects: { web: { repository: "acme/web" } } };
    expect(await plugin.check!(context(settings))).toEqual([
      { label: "Webhook", ok: true, detail: "client secret saved; Paws checks each delivery" },
      { label: "Projects", ok: true, detail: "1 project mapped to a repository" },
      { label: "Read token", ok: true, detail: "reads acme" },
    ]);
    expect(asked).toEqual(["https://sentry.io/api/0/organizations/acme/"]);
    status = 401;
    const unset: ExtensionContext = {
      ...context({ organization: "acme", projects: {} }),
      secret: async (slot) => (slot === "token" ? "token" : null),
    };
    expect(
      (await plugin.check!(unset)).map(({ label, ok, warn }) => [label, ok, warn ?? false]),
    ).toEqual([
      ["Webhook", false, false],
      ["Projects", true, true],
      ["Read token", false, false],
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("CI ignores unrelated heads and cancelled checks and groups repeated failures", async () => {
  const plugin = ci(),
    ctx = context({ checks: ["test"] });
  const event = { kind: "checks", repository: "acme/web", commit: "a" } as const;
  const check: HostCheck = {
    name: "test",
    state: "failed",
    url: null,
    app: null,
    thirdParty: false,
    run: null,
    startedAt: null,
    completedAt: null,
  };
  const facts = { defaultBranch: "main", defaultBranchHead: "a", checks: [check] };
  expect(await plugin.codeHostEvent!(ctx, { ...event, commit: "b" }, facts)).toEqual([]);
  expect(
    await plugin.codeHostEvent!(ctx, event, { ...facts, checks: [{ ...check, cancelled: true }] }),
  ).toEqual([]);
  const [first] = await plugin.codeHostEvent!(ctx, event, facts);
  const [second] = await plugin.codeHostEvent!(
    ctx,
    { ...event, commit: "b" },
    { ...facts, defaultBranchHead: "b" },
  );
  expect(first?.fingerprint).toBeDefined();
  expect(second?.fingerprint).toBe(first?.fingerprint);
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
