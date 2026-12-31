import { bindingName } from "../src/plugin-settings";
import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createProvider } from "../packages/plugin-1password/src/plugin";
import { parquetExporter } from "../packages/plugin-cost-export/src/plugin";
import mcp from "../packages/plugin-mcp/src/plugin";
import { pawsPaths } from "../src/config";
import { costExportEnabled } from "../src/cost-export";
import { sealSecret } from "../src/credentials";
import { replaceSecretSteps, type Db } from "../src/db";
import { createExtensions } from "../src/extensions";
import { startPaws } from "../src/index";
import { definePlugin, PLUGIN_API_VERSION, type SecretsProvider } from "../src/plugins";
import { asInstalled } from "./extension-site";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { scratchDirectory } from "./local/scratch";
import { installPackagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { savePluginValues } from "./plugin-values";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const PLUGINS = "/api/settings/plugins";
const MCP = "extension:mcp";
const server = {
  id: "docs",
  url: "https://docs.acme.example/mcp",
  tools: ["search"],
  roles: ["implementer"],
};

/* Why: Answers as an MCP server at every address of acme.example, and keeps the key that each request had. An installed plugin runs in its own process, so `first` sends its requests here. */
function fakeMcpServers() {
  const keys: { host: string; key: string | null }[] = [];
  const real = globalThis.fetch;
  cleanups.push(() => void (globalThis.fetch = real));
  const answers: Record<string, object> = {
    initialize: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "Docs", version: "1" },
    },
    "tools/list": {
      tools: [
        {
          name: "search",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
      ],
    },
  };
  const answer = async (host: string, request: Request) => {
    if (!host.endsWith(".acme.example")) return new Response(null, { status: 503 });
    keys.push({ host, key: request.headers.get("authorization") });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const { method, id } = (await request.json()) as { method: string; id: number };
    if (!answers[method]) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id, result: answers[method] });
  };
  globalThis.fetch = (async (input, init) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (hostname === "127.0.0.1") return real(input, init);
    return answer(hostname, new Request(input as Request, init));
  }) as typeof fetch;
  const listener = Bun.serve({
    ...{ hostname: "127.0.0.1", port: 0 },
    fetch: (request) => answer(request.headers.get("x-asked-host") ?? "", request),
  });
  cleanups.push(() => listener.stop(true));
  const first = `{
    const send = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const { url, method, headers, body, signal } = new Request(input, init);
      headers.set("x-asked-host", new URL(url).hostname);
      const text = body ? await new Response(body).text() : undefined;
      return send("${listener.url.href}", { method, headers, body: text, signal });
    };
  }
`;
  return { keys, first };
}

type Listed = {
  id: string;
  revision: number;
  workspace: Record<string, unknown>;
  bindings: { id: string; label: string; help?: string; version: number }[];
  status?: { facts: { name: string; text: string }[] };
  actions?: { id: string }[];
};

/* Why: A home with these packages. Each `visit` starts Paws, as after a restart. */
async function installed(first: string, ...packages: string[]) {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, async (db) => {
    for (const name of packages)
      await installPackagedPlugin(db, name, 0, name === "mcp" ? first : "");
  });
  async function visit<T>(work: (page: Awaited<ReturnType<typeof pageOf>>) => Promise<T>) {
    const paws = await startPaws(localEnv(home));
    try {
      return await work(await pageOf(paws.server));
    } finally {
      await paws.stop();
    }
  }
  return { home, visit };
}

async function pageOf(paws: { port?: number }) {
  const { request, session } = await openLocalPaws(paws);
  const send = async (method: string, body: object, path = PLUGINS) => {
    const response = await request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: (await response.json()) as { result?: unknown; error?: string },
    };
  };
  const read = async (id: string) => {
    const { entries } = (await (await request(PLUGINS)).json()) as { entries: Listed[] };
    return entries.find((entry) => entry.id === id)!;
  };
  return {
    workspaceId: session.workspaceId,
    request,
    read,
    send,
    save: async (id: string, values: object) =>
      send("PUT", { id, expectedRevision: (await read(id)).revision, values }),
    // Invariant: Without a secret the saved one is removed.
    async bind(id: string, slot: string, secret?: string) {
      const version = (await read(id)).bindings.find((entry) => entry.id === slot)?.version ?? 0;
      return send(secret === undefined ? "DELETE" : "POST", { id, slot, version, secret });
    },
  };
}

test("an MCP key, the 1Password token and the export setting work after a restart", async () => {
  const { keys, first } = fakeMcpServers();
  const { home, visit } = await installed(first, "mcp", "1password", "cost-export");
  const vaults = [{ name: "team", repositories: ["acme/web"] }];
  const saved = await visit(async ({ workspaceId, save, bind }) => {
    const wiki = { ...server, id: "wiki", url: "https://wiki.acme.example/mcp" };
    const answers = [
      await save(MCP, { servers: [server, { ...wiki, test_repository: "acme/web" }] }),
      await bind(MCP, "server-docs", "docs-key"),
      await bind(MCP, "server-wiki", "op://team/wiki/key"),
      await save("secrets-provider:1password", { vaults }),
      await bind("secrets-provider:1password", "service-account-token", "team-token"),
      await save("exporter:parquet", { enabled: true, days: 3 }),
    ];
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200]);
    return workspaceId;
  });

  keys.length = 0;
  await visit(async ({ read, send, request }) => {
    expect((await read(MCP)).bindings).toEqual([
      expect.objectContaining({ id: "server-docs", label: "docs API key", version: 1 }),
      expect.objectContaining({
        id: "server-wiki",
        help: "Paste a key or an op:// reference.",
        version: 1,
      }),
    ]);
    expect((await send("POST", { id: MCP })).body).toMatchObject({
      facts: expect.arrayContaining([{ name: "docs", text: "Ready" }]),
    });
    const parquet = await read("exporter:parquet");
    expect(parquet).toMatchObject({
      workspace: { enabled: true, days: 3 },
      actions: [{ id: "check" }, { id: "run" }],
    });
    expect(parquet.status!.facts).toContainEqual({ name: "Latest runs", text: "No exports yet." });
    const press = { pluginId: "exporter:parquet", action: "check" };
    expect((await send("POST", press, `${PLUGINS}/actions`)).body.result).toMatchObject({
      state: "limited",
      facts: [{ name: "Storage", text: expect.stringContaining("needs S3 storage") }],
    });
    const { checks } = (await (await request("/api/settings/doctor")).json()) as {
      checks: { name: string; ok: boolean; detail: string }[];
    };
    expect(checks).toContainEqual(
      expect.objectContaining({
        name: "parquet-export",
        ok: false,
        detail: "the export is on, but it needs S3 storage",
      }),
    );
  });
  expect(new Set(keys.map(({ key }) => key))).toEqual(new Set(["Bearer docs-key"]));

  // Why: 1Password itself isn't asked in a test. This reads the saved token the way the plugin does.
  const onePassword: SecretsProvider = {
    ...createProvider(),
    async resolve(context, { refs }) {
      const token = await context.secret("service-account-token");
      const values = Object.fromEntries(refs.map(({ name, ref }) => [name, `${token}, ${ref}`]));
      return { values, missing: [] };
    },
  };
  await withHomeStore(home, async (db) => {
    const host = createExtensions(db, pawsPaths(home).secretsDir, [onePassword], () => [
      asInstalled(mcp()),
    ]);
    const check = await host.checks.get(MCP)!(saved, new AbortController().signal, new Map());
    expect(check.state).toBe("working");
    expect(await costExportEnabled(db, parquetExporter)).toBe(true);
  });
  const wiki = "Bearer team-token, op://team/wiki/key";
  expect(new Set(keys.map(({ host, key }) => `${host} ${key}`))).toEqual(
    new Set(["docs.acme.example Bearer docs-key", `wiki.acme.example ${wiki}`]),
  );
}, 60_000);

test("a server with a saved key keeps its address and its place, and a new ID needs its own key", async () => {
  const { keys, first } = fakeMcpServers();
  const { visit } = await installed(first, "mcp");
  await visit(async ({ read, save, bind }) => {
    const notes = { ...server, id: "notes", url: "https://notes.acme.example/mcp" };
    expect((await save(MCP, { servers: [server, notes] })).status).toBe(200);
    expect((await bind(MCP, "server-docs", "docs-key")).status).toBe(200);
    expect((await bind(MCP, "server-other", "other-key")).status).toBe(400);
    const refused = {
      status: 409,
      body: {
        error: "Remove the saved “docs API key” before you remove docs or change its address.",
      },
    };
    const moved = "https://elsewhere.acme.example/mcp";
    for (const servers of [
      [],
      [notes],
      [{ ...server, url: moved }, notes],
      [{ ...server, id: "files" }, notes],
    ])
      expect(await save(MCP, { servers })).toEqual(refused);
    expect((await save(MCP, { servers: [server, server] })).status).toBe(400);
    expect((await read(MCP)).workspace).toEqual({ servers: [server, notes] });
    expect(keys.some(({ host }) => host.startsWith("elsewhere"))).toBe(false);

    // Why: Anything else about the server can change, and a server without a key can go.
    expect((await save(MCP, { servers: [{ ...server, tools: [] }] })).status).toBe(200);
    expect((await bind(MCP, "server-docs")).status).toBe(200);
    expect((await save(MCP, { servers: [{ ...server, id: "files", url: moved }] })).status).toBe(
      200,
    );
    expect((await read(MCP)).bindings).toEqual([
      expect.objectContaining({ id: "server-files", version: 0 }),
    ]);
  });
}, 60_000);

const vault = (values: Record<string, string>): SecretsProvider => ({
  definition: definePlugin({
    kind: "secrets-provider",
    name: "vault",
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "1.0.0",
    needs: [],
    settings: { schemaVersion: 1, scope: "workspace", schema: { type: "object", properties: {} } },
  }),
  references: ["vault://"],
  resolve: async (_context, { refs }) => ({
    values: Object.fromEntries(
      refs.flatMap(({ name, ref }) => (values[ref] ? [[name, values[ref]]] : [])),
    ),
    missing: [],
  }),
});

async function workspace() {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await seed(db);
  const dir = scratchDirectory("paws-declared-parts-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { db, dir };
}

async function saveKey(db: Db, dir: string, key: string) {
  const plugin = asInstalled(mcp());
  await savePluginValues(db, plugin.extension.definition, "workspace", { servers: [server] });
  const name = bindingName("workspace", MCP, "server-docs", "mcp-api-key");
  await db.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, key), 0));
  return plugin;
}

test("any secrets plugin reads the addresses it declares, and an unread address never leaves Paws", async () => {
  const { keys } = fakeMcpServers();
  const { db, dir } = await workspace();
  const plugin = await saveKey(db, dir, "vault://team/docs");
  const reader = vault({ "vault://team/docs": "docs-key" });
  const check = async (...readers: SecretsProvider[]) =>
    (
      await createExtensions(db, dir, readers, () => [plugin]).checks.get(MCP)!(
        "workspace",
        new AbortController().signal,
        new Map(),
      )
    ).state;
  expect(await check()).toBe("limited");
  // Why: Its settings were never saved, so the workspace doesn't use this plugin yet.
  expect(await check(reader)).toBe("limited");
  await savePluginValues(db, reader.definition, "workspace", { on: true });
  expect(await check(vault({}))).toBe("limited");
  expect(keys).toEqual([]);
  expect(await check(reader)).toBe("working");
  expect(new Set(keys.map(({ key }) => key))).toEqual(new Set(["Bearer docs-key"]));
});

test("core names none of these plugins outside its list of shipped plugins", () => {
  const root = resolve(import.meta.dir, "../src");
  const named = (readdirSync(root, { recursive: true }) as string[]).filter(
    (file) =>
      /\.(ts|tsx|json|css|html)$/.test(file) &&
      !file.startsWith(join("dashboard", "dist")) &&
      !/\.test\.tsx?$/.test(file) &&
      file !== join("plugins", "shipped.ts") &&
      // Why: It names the kinds that these plugins had, to keep what a workspace saved for them.
      file !== join("plugin-packages", "identity-moves.ts") &&
      /(?:agent-tool|extension):mcp|secrets-provider:1password|ci-main/.test(
        readFileSync(join(root, file), "utf8"),
      ),
  );
  expect(named).toEqual([]);
});
