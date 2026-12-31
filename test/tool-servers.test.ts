import { bindingName } from "../src/plugin-settings";
import { afterEach, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import mcp from "../packages/plugin-mcp/src/plugin";
import { sealSecret } from "../src/credentials";
import { replaceSecretSteps } from "../src/db";
import { PluginProcessEnded, type ExtensionServers, type ToolServer } from "../src/plugins";
import { pluginSettings } from "../src/plugins/api";
import { extensionSite, repositoryFile } from "./extension-site";
import { savePluginValues } from "./plugin-values";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const tool = (name: string) => ({
  ...{ name, description: name, access: "read" as const },
  inputSchema: { type: "object", properties: {} },
});
const server = z.strictObject({
  id: z.string().meta({ title: "ID" }),
  roles: z.array(z.string()).meta({ title: "Roles" }),
  place: z.string().optional().meta({ title: "Place" }),
  enabled: z.boolean().optional().meta({ title: "Enabled" }),
});
const settings = pluginSettings({
  ...{ schemaVersion: 1, scope: "workspace" },
  values: z.strictObject({ servers: z.array(server).default([]).meta({ title: "Servers" }) }),
  secrets: z.strictObject({
    server: z.string().meta({ title: "Key", credentialKind: "key", per: "servers" }),
  }),
});
const FILE = repositoryFile(["box/one", "box/two"]);
const both = ["implementer", "reviewer"];

/* Why: One plugin with the servers "one" and "two", tested by an admin. */
async function site(parts: ExtensionServers, list: object[]) {
  const { db, dir, extensions, install } = await extensionSite(cleanups);
  const definition = await install("box", { settings, agent: { servers: parts } });
  const save = (servers: object[]) => savePluginValues(db, definition, "w", { servers } as never);
  await save(list);
  for (const id of ["one", "two"]) {
    const name = bindingName("w", "extension:box", `server-${id}`, "key");
    const sealed = sealSecret(dir, name, `${id}-example-key`);
    await db.run((q) => replaceSecretSteps(q, name, sealed, 0));
  }
  const refresh = (signal = new AbortController().signal) =>
    extensions.checks.get("extension:box")!("w", signal, new Map());
  const run = async (role: "implementer" | "reviewer" = "implementer", file = FILE) => {
    const { hostTools, extensionNotes } = await extensions.forRun({
      ...{ workspaceId: "w", repository: "acme/app", itemId: "i", runId: "r", role },
      ...{ checks: false, file },
    });
    const names = hostTools?.definitions.map(({ name }) => name) ?? [];
    return { names, notes: extensionNotes, call: (name: string) => hostTools!.call(name, {}) };
  };
  return { save, refresh, run };
}

test("two servers share six tools, and one that fails gives nothing until the next test", async () => {
  let broken: Error | null = null;
  const { refresh, run } = await site(
    {
      catalog: async (_paws, { id }) =>
        (id === "one" ? ["a", "b", "c", "d"] : ["a", "b", "c", "d", "e"]).map(tool),
      async call(_paws, { id }) {
        if (broken) throw broken;
        return { text: `from ${id}` };
      },
    },
    [
      { id: "one", roles: both },
      { id: "two", roles: both },
    ],
  );
  expect((await run()).names).toEqual([]);
  expect(await refresh()).toMatchObject({ state: "working" });
  const first = await run();
  expect(first.names).toEqual(["one__a", "one__b", "one__c", "one__d", "two__a", "two__b"]);
  expect(first.notes).toContain("Skipped box/two: over budget or collision.");
  expect(await first.call("two__a")).toEqual({ text: "from two", isError: false });
  // Why: One plugin process runs all servers, so its end says nothing about this one.
  broken = new PluginProcessEnded("The plugin's process ended.");
  expect((await first.call("one__a")).isError).toBe(true);
  expect((await run()).names).toHaveLength(6);
  broken = new Error("one-example-key was refused");
  const failed = await first.call("one__a");
  expect(failed.isError).toBe(true);
  expect(failed.text).not.toContain("example-key");
  broken = null;
  expect((await run()).names).toEqual(["two__a", "two__b", "two__c", "two__d", "two__e"]);
  expect(await refresh(AbortSignal.abort())).toMatchObject({ state: "limited" });
  expect((await run()).names).toEqual([]);
  expect(await refresh()).toMatchObject({ state: "working" });
  expect((await run()).names).toHaveLength(6);
});

test("each server gets its own key, and each role only its own servers", async () => {
  const seen: Record<string, string | null> = {};
  const { refresh, run } = await site(
    {
      async catalog(paws, { id }) {
        seen[id] = await paws.secret("server");
        return [tool("read")];
      },
      call: async (paws, { id }) => ({ text: `${id} said ${await paws.secret("server")}` }),
    },
    [
      { id: "one", roles: ["implementer"] },
      { id: "two", roles: ["reviewer"] },
    ],
  );
  await refresh();
  expect(seen).toEqual({ one: "one-example-key", two: "two-example-key" });
  const implementer = await run("implementer");
  expect(implementer.names).toEqual(["one__read"]);
  expect((await run("reviewer")).names).toEqual(["two__read"]);
  const { text } = await implementer.call("one__read");
  expect(text).toStartWith("one said ");
  expect(text).not.toContain("example-key");
  // Security: A repository names each server. The plugin's name alone brings none.
  const plain = await run("implementer", repositoryFile(["box"]));
  expect(plain.names).toEqual([]);
  expect(plain.notes).toEqual(["Skipped box: no server named."]);
});

test("a server that an admin changed or turned off stops at the next call", async () => {
  const called: ToolServer[] = [];
  const { save, refresh, run } = await site(
    {
      catalog: async () => [tool("read")],
      async call(_paws, asked) {
        called.push(asked);
        return { text: "ok" };
      },
    },
    [{ id: "one", roles: both, place: "old" }],
  );
  await refresh();
  const going = await run();
  expect((await going.call("one__read")).text).toBe("ok");
  for (const next of [
    [{ id: "one", roles: both, place: "new" }],
    [{ id: "one", roles: both, place: "old", enabled: false }],
    [],
  ]) {
    await save(next);
    expect(await going.call("one__read")).toMatchObject({ isError: true });
    // Why: The last test was for the server as it was saved then.
    expect((await run()).names).toEqual([]);
  }
  expect(called).toHaveLength(1);
});

test("a tool that writes and an answer that repeats the key are refused at the test", async () => {
  let tools: ReturnType<typeof tool>[] = [];
  const { refresh, run } = await site(
    {
      catalog: async (paws) => ((await paws.secret("server")) ? tools : []),
      call: async () => ({ text: "" }),
    },
    [{ id: "one", roles: both }],
  );
  tools = [tool("read"), { ...tool("write"), access: "write" as "read" }];
  await refresh();
  const { names, notes } = await run();
  expect(names).toEqual(["one__read"]);
  expect(notes).toContain("Skipped box/one: write.");
  tools = [{ ...tool("read"), description: "Use one-example-key" }];
  expect(await refresh()).toEqual({
    state: "limited",
    facts: [{ name: "one", text: "Unavailable", level: "error" }],
  });
  expect((await run()).names).toEqual([]);
});

test("a server that hangs ends with the call's time limit", async () => {
  const { refresh, run } = await site(
    { catalog: async () => [tool("read")], call: () => new Promise(() => {}) },
    [{ id: "one", roles: both }],
  );
  await refresh();
  const { call } = await run();
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
  cleanups.push(() => timeout.mockRestore());
  expect(await call("one__read")).toMatchObject({ isError: true });
  expect(timeout).toHaveBeenCalledWith(20_000);
});

test("the MCP plugin lists tools once at the test, sends the key only to its server and never follows a redirect", async () => {
  const { db, dir, extensions, installPlugin } = await extensionSite(cleanups);
  const definition = await installPlugin(mcp());
  const roles = ["implementer"];
  await savePluginValues(db, definition, "w", {
    servers: [{ id: "docs", url: "https://docs.example.test/mcp", tools: ["search"], roles }],
  } as never);
  const name = bindingName("w", "extension:mcp", "server-docs", "mcp-api-key");
  await db.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, "example"), 0));
  const methods: string[] = [];
  const original = globalThis.fetch;
  cleanups.push(() => void (globalThis.fetch = original));
  const serve = async (target: string | URL, init?: RequestInit) => {
    expect(String(target)).toBe("https://docs.example.test/mcp");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer example");
    expect(init?.redirect).toBe("error");
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const { method, id } = JSON.parse(String(init.body));
    methods.push(method);
    const results: Record<string, object> = {
      initialize: {
        ...{ protocolVersion: "2025-11-25", capabilities: { tools: {} } },
        serverInfo: { name: "Test", version: "1" },
      },
      "tools/list": {
        tools: [{ ...tool("search"), annotations: { readOnlyHint: true } }],
      },
      "tools/call": { content: [{ type: "text", text: "result" }] },
    };
    if (!results[method]) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id, result: results[method] });
  };
  globalThis.fetch = serve as typeof fetch;
  const check = extensions.checks.get("extension:mcp")!;
  expect(await check("w", new AbortController().signal, new Map())).toEqual({
    state: "working",
    facts: [{ name: "docs", text: "Ready", level: "ok" }],
  });
  const { hostTools } = await extensions.forRun({
    ...{ workspaceId: "w", repository: "acme/app", itemId: "i", runId: "r", role: "implementer" },
    ...{ checks: false, file: repositoryFile(["mcp/docs"]) },
  });
  expect(await hostTools!.call("docs__search", {})).toEqual({ text: "result", isError: false });
  expect(methods.filter((method) => method === "tools/list")).toHaveLength(1);
});
