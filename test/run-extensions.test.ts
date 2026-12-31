import { test, expect } from "bun:test";
import { createFakeGitReader } from "../src/closeout-spec";
import {
  parseRepositoryConfig,
  readMirrorRepositoryConfig,
  livePreviewFor,
  secretsForRun,
} from "../src/repository-config";
import { createPluginRegistry, type JsonValue, type ExtensionContext } from "../src/plugins";
import type { VaultOverview } from "@1password/sdk";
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
plugins: [mcp/sentry, unknown]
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
  expect(config.plugins).toHaveLength(2);
  const candidate = parseRepositoryConfig(yaml, "probes");
  expect(candidate.plugins).toBeUndefined();
  expect(candidate.secrets).toBeUndefined();
  expect(livePreviewFor(candidate)).toBeUndefined();
  expect(parseRepositoryConfig(yaml.replace("NODE_ENV", "APP_TOKEN")).error).toBeDefined();
  expect(parseRepositoryConfig(yaml.replace("TEST_DB:", "test:")).error).toBeDefined();
  const legacy = parseRepositoryConfig("version: 1\nbrowser_check: { command: dev, port: 4321 }");
  expect(legacy.browser_check?.port).toBe(4321);
  expect(livePreviewFor(legacy)).toBeUndefined();
});
function onePassword({ broken = false } = {}) {
  const connections: string[] = [];
  const calls: string[][] = [];
  const answers = {
    "op://ci/db/url": { content: { secret: "fixture", itemId: "db", vaultId: "ci" } },
    "op://ci/db/key": { error: { type: "fieldNotFound" as const } },
    "op://ci/db/two": { error: { type: "tooManyItems" as const } },
  };
  const provider = createProvider(async (token) => {
    connections.push(token);
    if (token === "expired") throw new Error("expired");
    return {
      secrets: {
        async resolveAll(refs) {
          calls.push(refs);
          if (broken) throw new Error("offline");
          return {
            individualResponses: Object.fromEntries(
              Object.entries(answers).filter(([ref]) => refs.includes(ref)),
            ),
          };
        },
      },
      vaults: {
        list: async () =>
          [
            { id: "1", title: "ci" },
            { id: "2", title: "twice" },
            { id: "3", title: "twice" },
          ] as VaultOverview[],
      },
    };
  });
  return { provider, connections, calls };
}
const vaults = { vaults: [{ name: "ci", repositories: ["acme/web"] }] };
const secretRequest = (refs: Record<string, string>) => ({
  repository: "acme/web",
  itemId: "item",
  runId: "run",
  refs: Object.entries(refs).map(([name, ref]) => ({ name, ref })),
});

test("1Password reads only authorized vaults and distinguishes missing and unavailable", async () => {
  const { provider, connections, calls } = onePassword();
  const request = secretRequest({
    URL: "op://ci/db/url",
    KEY: "op://ci/db/key",
    DENIED: "op://team/db/key",
    TWO: "op://ci/db/two",
    SILENT: "op://ci/db/silent",
    AGAIN: "op://ci/db/url",
  });
  expect(await provider.resolve(context(vaults), request)).toEqual({
    values: { URL: "fixture", AGAIN: "fixture" },
    missing: [
      { name: "KEY", reason: "not_found" },
      { name: "DENIED", reason: "not_allowed" },
      { name: "TWO", reason: "unavailable" },
      { name: "SILENT", reason: "unavailable" },
    ],
  });
  expect(connections).toEqual(["example"]);
  expect(calls).toEqual([
    ["op://ci/db/url", "op://ci/db/key", "op://ci/db/two", "op://ci/db/silent"],
  ]);
  const registry = createPluginRegistry([provider, ci(), sentry(), mcp()]);
  expect(registry.list()).toHaveLength(4);
});

test("1Password isn't contacted for a denied reference, without a token or after a cancel", async () => {
  const { provider, connections } = onePassword();
  const readable = secretRequest({ URL: "op://ci/db/url" });
  const reason = async (ctx: ExtensionContext, request = readable) =>
    (await provider.resolve(ctx, request)).missing.map((entry) => entry.reason);
  expect(await reason(context(vaults), secretRequest({ URL: "op://team/db/url" }))).toEqual([
    "not_allowed",
  ]);
  expect(await reason({ ...context(vaults), secret: async () => null })).toEqual(["unavailable"]);
  expect(await reason({ ...context(vaults), signal: AbortSignal.abort() })).toEqual([
    "unavailable",
  ]);
  expect(connections).toEqual([]);
});

test("a cancelled 1Password read returns at once and sends nothing more", async () => {
  const cancel = new AbortController();
  const connected = Promise.withResolvers<void>();
  const calls: string[][] = [];
  const provider = createProvider(async () => {
    cancel.abort();
    await connected.promise;
    return {
      secrets: { resolveAll: async (refs) => (calls.push(refs), { individualResponses: {} }) },
      vaults: { list: async () => [] },
    };
  });
  const result = await provider.resolve(
    { ...context(vaults), signal: cancel.signal },
    secretRequest({ URL: "op://ci/db/url" }),
  );
  expect(result.missing).toEqual([{ name: "URL", reason: "unavailable" }]);
  connected.resolve();
  await new Promise((done) => setImmediate(done));
  expect(calls).toEqual([]);
});

test("a 1Password failure is unavailable, and the connection test names each vault", async () => {
  const request = secretRequest({ URL: "op://ci/db/url" });
  const unavailable = { values: {}, missing: [{ name: "URL", reason: "unavailable" as const }] };
  const { provider } = onePassword();
  expect(await provider.resolve(context(vaults, "expired"), request)).toEqual(unavailable);
  expect(await onePassword({ broken: true }).provider.resolve(context(vaults), request)).toEqual(
    unavailable,
  );
  const names = ["ci", "twice", "other"].map((name) => ({ name, repositories: [] }));
  expect(await provider.check!(context({ vaults: names }))).toEqual([
    { label: "Service account", ok: true },
    { label: "ci", ok: true },
    { label: "twice", ok: false },
    { label: "other", ok: false },
  ]);
  expect(await provider.check!(context(vaults, "expired"))).toEqual([
    { label: "Service account", ok: false },
    { label: "ci", ok: false },
  ]);
});
test("a paws.yaml lists its plugins by their plain names, and any other form is refused", () => {
  const read = (text: string) => parseRepositoryConfig("version: 1\n" + text);
  expect(read("plugins: [findings, mcp/sentry]")).toMatchObject({
    plugins: ["findings", "mcp/sentry"],
  });
  expect(read("tools: [mcp/sentry]").error).toContain("tools");
  expect(read("plugins:\n  agent-tool:mcp: {}").error).toContain("/plugins must be array");
  expect(read("plugins: [agent-tool:mcp]").error).toBeDefined();
});
test("the MCP catalog refuses write and destructive annotations even when confirmed", () => {
  expect(allowed({ readOnlyHint: false }, true)).toBe(false);
  expect(allowed({ readOnlyHint: true, destructiveHint: true }, true)).toBe(false);
  expect(allowed({}, true)).toBe(false);
  expect(allowed(undefined, true)).toBe(true);
  expect(allowed(undefined, false)).toBe(false);
});
