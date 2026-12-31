import { afterEach, expect, test } from "bun:test";
import mcp from "../packages/plugin-mcp/src/plugin";
import { sealSecret } from "../src/credentials";
import { replaceSecretSteps } from "../src/db";
import { createExtensions } from "../src/extensions";
import { setJournalSink } from "../src/journal";
import {
  createPluginRegistry,
  definePlugin,
  PLUGIN_API_VERSION,
  type SecretsProvider,
} from "../src/plugins";
import { bindingName } from "../src/settings";
import { extensionSite, repositoryFile } from "./extension-site";
import { savePluginValues, workspaceSettings } from "./plugin-values";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const MCP = "agent-tool:mcp";
const server = (id: string, roles: string[], more: object = {}) => ({
  ...{ id, url: `https://${id}.acme.example/mcp`, tools: ["search"], roles },
  ...more,
});

/* Why: Answers as an MCP server at every address of acme.example. A tool's answer repeats the key, as a careless server could. */
function servers() {
  const called: string[] = [];
  const real = globalThis.fetch;
  cleanups.push(() => void (globalThis.fetch = real));
  let text = "";
  const answer = (async (input, init) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (!hostname.endsWith(".acme.example") || hostname.startsWith("down"))
      return new Response(null, { status: 503 });
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { method, id } = JSON.parse(String(init.body));
    const key = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
    if (method === "tools/call") called.push(hostname);
    const results: Record<string, object> = {
      initialize: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "Docs", version: "1" },
      },
      "tools/list": {
        tools: ["search", "other"].map((name) => ({
          ...{ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        })),
      },
      "tools/call": { content: [{ type: "text", text: `${text || "found"} ${key}` }] },
    };
    if (!results[method]) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id, result: results[method] });
  }) as typeof fetch;
  globalThis.fetch = answer;
  return { called, say: (next: string) => void (text = next) };
}

const vault: SecretsProvider = {
  definition: definePlugin({
    ...{ kind: "secrets-provider", name: "vault", apiVersion: PLUGIN_API_VERSION },
    ...{ implementationVersion: "1.0.0", needs: [], settings: workspaceSettings() },
  }),
  references: ["vault://"],
  resolve: async (_context, { refs }) => ({
    values: Object.fromEntries(refs.map(({ name }) => [name, "from-the-vault"])),
    missing: [],
  }),
};

async function site(list: ReturnType<typeof server>[], keys: Record<string, string> = {}) {
  const { db, dir } = await extensionSite(cleanups);
  const plugin = mcp();
  const extensions = createExtensions(db, dir, [plugin, vault]);
  await savePluginValues(db, vault.definition, "w", { on: true });
  const save = (next: object[]) =>
    savePluginValues(db, plugin.definition, "w", { servers: next } as never);
  await save(list);
  for (const { id } of list) {
    const key = keys[id] ?? `${id}-example-key`;
    const name = bindingName("w", MCP, `server-${id}`, "mcp-api-key");
    await db.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, key), 0));
  }
  await extensions.checks.get(MCP)!("w", new AbortController().signal, new Map());
  const forHelper = () =>
    extensions.forHelper("w", {
      ...{ plugin: "notes", runId: "run-1", signal: new AbortController().signal },
    });
  const forRole = async (role: "implementer" | "reviewer") => {
    const { hostTools } = await extensions.forRun({
      ...{ workspaceId: "w", repository: "acme/app", itemId: "one", runId: "r", role },
      ...{ checks: false, file: repositoryFile(list.map(({ id }) => `mcp/${id}`)) },
    });
    return hostTools?.definitions.map(({ name }) => name) ?? [];
  };
  const forget = (id: string) =>
    db.run((q) =>
      replaceSecretSteps(q, bindingName("w", MCP, `server-${id}`, "mcp-api-key"), null, 1),
    );
  return { save, forget, forHelper, forRole };
}

test("a helper gets the picked tools of the servers with its role, and an agent never gets those", async () => {
  servers();
  const { forHelper, forRole } = await site([
    server("logs", ["helper"]),
    server("docs", ["implementer", "reviewer"]),
    server("both", ["implementer", "helper"]),
  ]);
  const { definitions, skipped } = await forHelper();
  expect(definitions.map(({ name }) => name)).toEqual(["logs__search", "both__search"]);
  expect(definitions[0]!.description).toStartWith("External data.");
  expect(skipped).toEqual([]);
  expect(await forRole("implementer")).toEqual(["docs__search", "both__search"]);
  expect(await forRole("reviewer")).toEqual(["docs__search"]);
});

test("a server that isn't ready is skipped with its reason", async () => {
  servers();
  const { save, forget, forHelper } = await site(
    [
      server("logs", ["helper"]),
      server("down", ["helper"]),
      server("vault", ["helper"]),
      server("none", ["helper"]),
      server("off", ["helper"], { enabled: false }),
    ],
    { vault: "vault://team/key" },
  );
  await forget("none");
  const { definitions, skipped } = await forHelper();
  expect(definitions.map(({ name }) => name)).toEqual(["logs__search"]);
  expect(skipped).toEqual([
    { name: "mcp/down", reason: "unavailable" },
    { name: "mcp/vault", reason: "key_is_a_reference" },
    { name: "mcp/none", reason: "key_missing" },
  ]);
  // Why: The last check was for the old address.
  await save([server("logs", ["helper"], { url: "https://moved.acme.example/mcp" })]);
  expect(await forHelper()).toMatchObject({
    definitions: [],
    skipped: [{ name: "mcp/logs", reason: "unavailable" }],
  });
});

test("turning a server off stops the next call of a run that is going", async () => {
  const { called } = servers();
  const { save, forHelper } = await site([server("logs", ["helper"])]);
  const { call } = await forHelper();
  expect((await call("logs__search", {})).isError).toBe(false);
  expect((await call("logs__other", {})).isError).toBe(true);
  await save([server("logs", ["helper"], { enabled: false })]);
  expect((await call("logs__search", {})).isError).toBe(true);
  expect(called).toEqual(["logs.acme.example"]);
});

test("an answer is cut, loses the key, and leaves nothing in the journal", async () => {
  const { say } = servers();
  const { forHelper } = await site([server("logs", ["helper"])]);
  const { call } = await forHelper();
  const lines: string[] = [];
  cleanups.push(setJournalSink((line) => lines.push(line)));
  const short = await call("logs__search", { query: "customer-name" });
  expect(short.text).toStartWith("found");
  expect(short.text).not.toContain("logs-example-key");
  say("x".repeat(20_000));
  const long = await call("logs__search", {});
  expect(Buffer.byteLength(long.text)).toBeLessThanOrEqual(8_192);
  expect(long.text).toEndWith("[Paws cut this answer because it was too long.]");
  const journal = lines.join("\n");
  expect(journal).toContain("helper_tool logs__search plugin=notes run=run-1 ms=");
  for (const secret of ["customer-name", "found", "logs-example-key"])
    expect(journal).not.toContain(secret);
});

test("only the three roles can be saved", () => {
  const registry = createPluginRegistry([mcp()]);
  const fits = (roles: string[]) =>
    registry.validateConfig(MCP, { servers: [server("logs", roles)] });
  expect(fits(["implementer", "reviewer", "helper"])).toBe(true);
  expect(fits(["admin"])).toBe(false);
});
