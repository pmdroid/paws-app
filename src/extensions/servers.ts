import { createHash } from "node:crypto";
import type { HostTools } from "../acp";
import { readSetting, updateSetting, type Db } from "../db";
import { journal } from "../journal";
import type { InstalledExtension } from "../plugin-packages";
import { pluginIdOf } from "../plugin-settings";
import {
  PluginProcessEnded,
  settingEntries,
  type AgentToolCaller,
  type AgentToolDefinition,
  type JsonValue,
  type ToolServer,
} from "../plugins";
import { HostToolDefinitionsSchema } from "../runner-protocol";
import type { EntryTools, PluginCheckRun } from "../settings";
import { bounded } from "./bounded";
import type { OwnExtensions } from "./own";
import { toolAnswer, toolDescription } from "./own-tools";

/* Why: An agent works on one item in one repository. */
export type AgentScope = Readonly<{
  repository: string;
  itemId: string;
  runId: string;
  role: "implementer" | "reviewer";
  signal?: AbortSignal;
}>;
/* Why: A helper model has no work item and no repository, only the run it reads for. */
export type HelperScope = Readonly<{
  role: "helper";
  runId: string;
  plugin: string;
  signal: AbortSignal;
}>;
export type EnabledServer = Readonly<{ installed: InstalledExtension; server: ToolServer }>;
export type Served = { definition: HostTools["definitions"][number]; call: HostTools["call"] };
export type Used = { definitions: Served["definition"][]; count: number; bytes: number };
type Catalog = { digest: string; tools: AgentToolDefinition[] | null };

/* Invariant: What one run gets of the servers at most. */
const SERVER_TOOLS = 6;
const SERVER_BYTES = 12_288;
const HELPER_ANSWER_BYTES = 8_192;
const CALL_MS = 20_000;
export const failure = { text: "That tool is not available.", isError: true };
const isReference = (key: string) => /^[a-z][a-z0-9+.-]*:\/\//.test(key);
const digest = (server: ToolServer) =>
  createHash("sha256").update(JSON.stringify(server)).digest("hex");

/* Why: The servers that an admin adds to a plugin's list setting, such as MCP servers. Each one brings its own tools. */
export function createServers(
  store: Db,
  own: OwnExtensions,
  /* Security: Reads a saved key that is an address in a vault. Only for a run in a repository. */
  openReference: (workspaceId: string, value: string, scope: AgentScope) => Promise<string>,
) {
  const catalogKey = (workspaceId: string, { extension }: InstalledExtension, server: ToolServer) =>
    `agent-tool-state.v1:${workspaceId}:${pluginIdOf(extension.definition)}:${server.id}`;
  const saveCatalog = (
    key: string,
    server: ToolServer,
    tools: readonly AgentToolDefinition[] | null,
  ) =>
    updateSetting(store, key, () =>
      JSON.stringify({ digest: digest(server), tools, at: Date.now() }),
    );
  const readCatalog = async (key: string) =>
    JSON.parse((await readSetting(store, key)) ?? "null") as Catalog | null;

  async function serversOf(workspaceId: string, installed: InstalledExtension) {
    const { definition, agent } = installed.extension;
    const ready = agent?.servers ? await own.ready(workspaceId, installed) : null;
    if (!ready || typeof ready === "string") return null;
    return (settingEntries(definition.settings, ready.values) ?? []) as readonly ToolServer[];
  }

  function pawsOf(
    workspaceId: string,
    { installed, server }: EnabledServer,
    scope: AgentScope | HelperScope,
    secrets: string[],
  ) {
    const signal = AbortSignal.any([
      AbortSignal.timeout(CALL_MS),
      ...(scope.signal ? [scope.signal] : []),
    ]);
    const place =
      scope.role === "helper"
        ? { repository: null }
        : { repository: scope.repository || null, itemId: scope.itemId };
    return own.pawsOf(
      installed,
      {
        ...{ workspaceId, place, values: server, server, signal, readOnly: true },
        async open(value) {
          if (scope.role !== "helper") return openReference(workspaceId, value, scope);
          // Security: Only a run in a repository may read a vault, so a helper never does.
          if (isReference(value)) throw new Error("The key is a reference");
          return value;
        },
      },
      secrets,
    );
  }

  /* Why: Check on the plugin's page asks each server for its tools. Runs use what it answered. */
  const check =
    (installed: InstalledExtension): PluginCheckRun =>
    async (workspaceId, signal) => {
      const facts = [];
      for (const server of (await serversOf(workspaceId, installed)) ?? []) {
        if (server.enabled === false) continue;
        const key = catalogKey(workspaceId, installed, server);
        const scope: AgentScope = {
          ...{ itemId: "test", runId: "test", role: "implementer", signal },
          repository: typeof server.test_repository === "string" ? server.test_repository : "",
        };
        const secrets: string[] = [];
        const paws = pawsOf(workspaceId, { installed, server }, scope, secrets);
        try {
          const tools = await bounded(paws.signal, () =>
            installed.extension.agent!.servers!.catalog(paws, server),
          );
          if (secrets.some((value) => JSON.stringify(tools).includes(value)))
            throw new Error("Unsafe definitions");
          await saveCatalog(key, server, tools);
          facts.push({ name: server.id, text: "Ready", level: "ok" as const });
        } catch {
          // Security: The server's own words can hold the key, so the page says only that it failed.
          await saveCatalog(key, server, null);
          facts.push({ name: server.id, text: "Unavailable", level: "error" as const });
        }
      }
      return { state: facts.every(({ level }) => level === "ok") ? "working" : "limited", facts };
    };

  /* Invariant: What the last "Test and refresh tools" found for this entry as it is saved now. */
  async function entryTools(workspaceId: string, id: string, entry: string): Promise<EntryTools> {
    const installed = own.list().find(({ extension }) => pluginIdOf(extension.definition) === id);
    const servers = installed && (await serversOf(workspaceId, installed));
    const server = servers?.find((one) => one.id === entry);
    if (!installed || !server) return "untested";
    const saved = await readCatalog(catalogKey(workspaceId, installed, server));
    if (saved?.digest !== digest(server)) return "untested";
    if (saved.tools === null) return "unavailable";
    return saved.tools.length ? "ready" : "none";
  }

  async function enabled(workspaceId: string) {
    const found = new Map<string, EnabledServer>();
    for (const installed of own.list())
      for (const server of (await serversOf(workspaceId, installed)) ?? [])
        if (server.enabled !== false)
          found.set(`${installed.extension.definition.name}/${server.id}`, { installed, server });
    return found;
  }

  /* Security: The one way to the tools of a server, for agents and for helper models. */
  async function serve(
    workspaceId: string,
    { installed, server }: EnabledServer,
    scope: AgentScope | HelperScope,
    used: Used,
    skip: (reason: string) => void,
  ): Promise<Served[]> {
    const { definition: plugin } = installed.extension;
    const roles = Array.isArray(server.roles) ? server.roles : ["implementer"];
    if (!roles.includes(scope.role)) {
      skip("wrong_role");
      return [];
    }
    const key = catalogKey(workspaceId, installed, server);
    const saved = await readCatalog(key);
    if (!saved?.tools || saved.digest !== digest(server)) {
      skip("unavailable");
      return [];
    }
    const secrets: string[] = [];
    if (scope.role === "helper") {
      const paws = pawsOf(workspaceId, { installed, server }, scope, secrets);
      for (const { id } of plugin.settings?.secrets ?? []) {
        const value = await paws.secret(id).catch(() => "reference");
        if (value && secrets.includes(value)) continue;
        skip(value ? "key_is_a_reference" : "key_missing");
        return [];
      }
    }
    if (!saved.tools.length) skip("no_available_tools");
    const caller: AgentToolCaller =
      scope.role === "helper"
        ? { role: "helper", runId: scope.runId, plugin: scope.plugin }
        : { role: scope.role, itemId: scope.itemId, repository: scope.repository };
    const served: Served[] = [];
    for (const tool of saved.tools) {
      if (tool.access !== "read") {
        skip("write");
        continue;
      }
      const name = `${server.id}__${tool.name}`;
      const definition = {
        name,
        inputSchema: tool.inputSchema,
        description: toolDescription(
          tool.description,
          server.data_may_leave_item === true,
          secrets,
        ),
      };
      const json = JSON.stringify(definition);
      const size = Buffer.byteLength(json);
      if (
        secrets.some((value) => json.includes(value)) ||
        !HostToolDefinitionsSchema.safeParse([...used.definitions, definition]).success ||
        used.count >= SERVER_TOOLS ||
        used.bytes + size > SERVER_BYTES
      ) {
        skip("over_budget_or_collision");
        continue;
      }
      used.count++;
      used.bytes += size;
      used.definitions.push(definition);
      const call: HostTools["call"] = async (_, args) => {
        const started = Date.now();
        const read: string[] = [];
        let answer = failure;
        try {
          // Security: An admin can change or withdraw a server while the agent works.
          const now = await serversOf(workspaceId, installed);
          const same = now?.find(({ id }) => id === server.id);
          if (!same || same.enabled === false || digest(same) !== digest(server))
            throw new Error("The server changed");
          const paws = pawsOf(workspaceId, { installed, server }, scope, read);
          const result = await bounded(paws.signal, () =>
            installed.extension.agent!.servers!.call(paws, server, {
              ...caller,
              ...{ tool: tool.name, args: args as Record<string, JsonValue> },
            }),
          );
          const most = scope.role === "helper" ? HELPER_ANSWER_BYTES : undefined;
          answer = toolAnswer(result, read, most);
        } catch (error) {
          // Why: The plugin's process ends for all of its servers, and most of them did nothing wrong.
          const ended = error instanceof PluginProcessEnded;
          if (!ended && !scope.signal?.aborted) await saveCatalog(key, server, null);
        }
        const by =
          scope.role === "helper"
            ? `helper_tool ${name} plugin=${scope.plugin} run=${scope.runId}`
            : `agent_tool ${name} item=${scope.itemId}`;
        journal(
          `${by} ms=${Date.now() - started} bytes=${Buffer.byteLength(answer.text)} ${answer.isError ? "error" : "ok"}`,
        );
        return answer;
      };
      served.push({ definition, call });
    }
    return served;
  }
  return { check, entryTools, enabled, serve };
}
