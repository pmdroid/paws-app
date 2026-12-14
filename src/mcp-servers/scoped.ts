import Ajv2020 from "ajv/dist/2020";
import {
  approvedOrigin,
  type ConnectionCredential,
  type ConnectionOwner,
  type Connections,
  type ConnectionView,
} from "../connections";
import { connectionMemberSteps, readSetting, updateSetting, type Db } from "../db";
import { journal } from "../journal";
import { BUILT_IN_HOST_TOOL_NAMES, HostToolNameSchema } from "../runner-protocol";
import type { ToolContext } from "../tool-grants";
import type { RegistryTool, ToolSource } from "../tool-registry";
import {
  McpServerError,
  readMcpServers,
  toolReadOnly,
  type McpServer,
  type McpTool,
} from "./settings";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  McpMachineError,
  checkMachineClient,
  machineTokens,
  type McpMachineClient,
  type McpMachineTokens,
} from "./machine";
import {
  MCP_BUDGET,
  bytes,
  fetchMcpCatalog,
  mcpFailure,
  withClient,
  type McpConnection,
} from "./tools";

export type ScopedMcpCatalog = {
  tools: McpTool[];
  fetchedAt: number;
  origin: string;
  connectionRevision: number;
  identity?: string | null;
};

export type ScopedMcpReadTest = {
  at: number;
  tool: string;
  ok: boolean;
  detail: string;
  revision: number;
  connectionRevision: number;
};

export type ScopedMcpServer = {
  serverId: string;
  url: string;
  headerName: string;
  scheme: "bearer" | "plain" | "client_credentials";
  machine?: McpMachineClient | null;
  connectionId: string;
  resourceArgument: string;
  tools: string[];
  revision: number;
  confirmedBy: string | null;
  confirmedAt: number;
  catalog: ScopedMcpCatalog | null;
  catalogError: string | null;
  readTest: ScopedMcpReadTest | null;
};

export type McpServerReference = { eligible: boolean; reason: string | null };

type Entry = { server: McpServer; scoped: ScopedMcpServer; provider: string };
type Planned = {
  entry: Entry;
  tool: McpTool;
  operation: string;
  name: string;
  definitionBytes: number;
};
type Skipped = { server: string; tool: string; reason: string };
export type ScopedMcpPlan = { tools: Planned[]; skipped: Skipped[] };

const settingKey = (workspaceId: string) => `mcp.scoped:${workspaceId}`;
const ARGUMENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PROVIDER = /^[a-z]{2,20}$/;
const READ_VERB = /^(get|list|search|read)(_[a-z]+){0,4}$/;
const DENIED_ARGUMENTS = new Set(
  "url uri href endpoint host hostname address command cmd script shell exec".split(" "),
);
const FIELDS = ["content", "type", "text", "isError"] as const;

function parseList(text: string | null): ScopedMcpServer[] {
  try {
    const parsed: unknown = text === null ? [] : JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as ScopedMcpServer[]) : [];
  } catch {
    return [];
  }
}

export async function readScopedMcpServers(
  store: Db,
  workspaceId: string,
): Promise<ScopedMcpServer[]> {
  return parseList(await readSetting(store, settingKey(workspaceId)));
}

export async function writeScopedMcpServers(
  store: Db,
  workspaceId: string,
  change: (all: ScopedMcpServer[]) => ScopedMcpServer[],
): Promise<void> {
  await updateSetting(store, settingKey(workspaceId), (stored) =>
    JSON.stringify(change(parseList(stored))),
  );
}

export function mcpServerReference(server: McpServer, machine = false): McpServerReference {
  const no = (reason: string) => ({ eligible: false, reason });
  if (!server.enabled) return no("The server is turned off.");
  if (!machine && server.headerNames.length !== 1)
    return no(
      "Scoped connections send one credential header. This server uses several static headers, so it stays on the existing path.",
    );
  if (server.allowedTools.length === 0) return no("Allow at least one read-only tool first.");
  if (server.catalog === null) return no("Refresh the server's tool list first.");
  return { eligible: true, reason: null };
}

export type ScopedMcpConfirmation = Pick<
  ScopedMcpServer,
  "scheme" | "resourceArgument" | "tools" | "url" | "headerName" | "machine"
>;

export function parseScopedMcpConfirmation(
  server: McpServer,
  body: Record<string, unknown>,
): ScopedMcpConfirmation {
  const fail = (message: string): never => {
    throw new McpServerError(message);
  };
  const scheme = body.scheme ?? "bearer";
  if (scheme !== "bearer" && scheme !== "plain" && scheme !== "client_credentials")
    fail("scheme must be bearer, plain or client_credentials.");
  const machine = scheme === "client_credentials";
  const reference = mcpServerReference(server, machine);
  if (!reference.eligible) fail(reference.reason ?? "This server can't be confirmed.");
  if (body.confirmOwnership !== true)
    fail("Confirm that the workspace owns the credential for this server.");
  if (body.confirmResourcePolicy !== true)
    fail("Confirm that grants name one exact resource in the resource argument.");
  const resourceArgument = typeof body.resourceArgument === "string" ? body.resourceArgument : "";
  if (!ARGUMENT.test(resourceArgument))
    fail("resourceArgument must name the argument that carries the resource.");
  let client: McpMachineClient | null = null;
  if (machine)
    try {
      client = checkMachineClient(body);
    } catch (error) {
      fail(error instanceof Error ? error.message : "The OAuth client is not valid.");
    }
  const tools = body.tools ?? server.allowedTools;
  if (
    !Array.isArray(tools) ||
    tools.length === 0 ||
    tools.some((tool) => typeof tool !== "string" || !server.allowedTools.includes(tool))
  )
    fail("tools must name tools already allowed on this server.");
  return {
    url: server.url,
    headerName: machine ? "Authorization" : server.headerNames[0]!,
    scheme: scheme as ScopedMcpServer["scheme"],
    machine: client,
    resourceArgument,
    tools: [...new Set(tools as string[])],
  };
}

export function scopedConnectionProblem(server: McpServer, view: ConnectionView): string | null {
  if (view.owner !== "workspace" || view.identityKind !== "provider_key")
    return "Use a workspace connection that Paws holds a key for.";
  if (approvedOrigin(view.endpoint) !== new URL(server.url).origin)
    return "The connection is for another origin.";
  if (!PROVIDER.test(view.provider))
    return "The connection's provider must be 2 to 20 lowercase letters to name tools.";
  return null;
}

function staleReason(
  server: McpServer | undefined,
  scoped: ScopedMcpServer,
  view: ConnectionView | null,
  requireReadTest: boolean,
): string | null {
  if (server === undefined) return "The MCP server was removed.";
  if (server.url !== scoped.url) return "The server's URL changed. Confirm it again.";
  const machine = scoped.scheme === "client_credentials";
  if (
    !mcpServerReference(server, machine).eligible ||
    (machine ? !scoped.machine : server.headerNames[0] !== scoped.headerName)
  )
    return "The server's settings changed. Confirm it again.";
  if (view === null || view.state !== "active") return "The connection is not active.";
  const problem = scopedConnectionProblem(server, view);
  if (problem !== null) return problem;
  const origin = new URL(server.url).origin;
  const { catalog, readTest } = scoped;
  if (catalog === null)
    return scoped.catalogError ?? "Paws has no tool list for this connection yet.";
  if (catalog.origin !== origin || catalog.connectionRevision !== view.revision)
    return "The credential changed since the tool list was read. Refresh it.";
  if (machine && !machineBound(scoped, catalog.identity))
    return "The OAuth client changed since the tool list was read. Refresh it.";
  if (!requireReadTest) return null;
  if (readTest === null) return "Run a read test before agents can use this server.";
  if (readTest.revision !== scoped.revision || readTest.connectionRevision !== view.revision)
    return "The settings or credential changed since the last read test. Run it again.";
  return readTest.ok ? null : "The last read test failed. Run it again.";
}

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z]+/g, "_")
    .replace(/^_+|_+$/g, "");

function schemaProblem(
  schema: unknown,
  argument: string,
  ajv: InstanceType<typeof Ajv2020>,
): string | null {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema))
    return "its input schema is malformed";
  if (bytes(schema) > MCP_BUDGET.schemaBytes) return "its input schema is over 4 KiB";
  const { type, properties, required } = schema as Record<string, unknown>;
  if (type !== "object" || typeof properties !== "object" || properties === null)
    return "its input schema is not an object with properties";
  const property = (properties as Record<string, unknown>)[argument] as
    | Record<string, unknown>
    | undefined;
  if (property?.type !== "string" || !Array.isArray(required) || !required.includes(argument))
    return `its input schema doesn't require the ${argument} string`;
  if (Object.keys(properties).some((key) => DENIED_ARGUMENTS.has(key.toLowerCase())))
    return "it takes a URL, host or command argument";
  try {
    ajv.compile(schema);
  } catch {
    return "its input schema is malformed";
  }
  return null;
}

export function planScopedMcpTools(entries: readonly Entry[]): ScopedMcpPlan {
  const plan: ScopedMcpPlan = { tools: [], skipped: [] };
  const ajv = new Ajv2020({ strict: false, allErrors: false, validateSchema: false });
  const candidates: Planned[] = [];
  for (const entry of entries) {
    const { server, scoped, provider } = entry;
    for (const name of scoped.tools) {
      const skip = (reason: string) => plan.skipped.push({ server: server.id, tool: name, reason });
      if (!server.allowedTools.includes(name)) {
        skip("it is no longer allowed on the server");
        continue;
      }
      const tool = scoped.catalog?.tools.find((listed) => listed.name === name);
      if (tool === undefined) {
        skip("it is not in the connection's tool list");
        continue;
      }
      if (!toolReadOnly(tool, server.readOnlyTools.includes(name))) {
        skip("the server doesn't mark it read-only, or marks it destructive");
        continue;
      }
      const verb = slug(name);
      if (!READ_VERB.test(verb)) {
        skip("its name doesn't start with get, list, search or read");
        continue;
      }
      const operation = `${provider}.${verb}`;
      const hostName = `${provider}_${verb}`;
      if (!HostToolNameSchema.safeParse(hostName).success) {
        skip(`its name ${hostName} can't be offered as a tool`);
        continue;
      }
      const problem = schemaProblem(tool.inputSchema, scoped.resourceArgument, ajv);
      if (problem !== null) {
        skip(problem);
        continue;
      }
      const definitionBytes = bytes({
        name: hostName,
        description: tool.description.slice(0, 1024),
        inputSchema: tool.inputSchema,
      });
      candidates.push({ entry, tool, operation, name: hostName, definitionBytes });
    }
  }
  const names = new Map<string, number>();
  for (const candidate of candidates)
    names.set(candidate.name, (names.get(candidate.name) ?? 0) + 1);
  let total = 0;
  for (const candidate of candidates) {
    const skip = (reason: string) =>
      plan.skipped.push({
        server: candidate.entry.server.id,
        tool: candidate.tool.name,
        reason,
      });
    if (
      (names.get(candidate.name) ?? 0) > 1 ||
      (BUILT_IN_HOST_TOOL_NAMES as readonly string[]).includes(candidate.name)
    )
      skip(`another tool would share the name ${candidate.name}`);
    else if (plan.tools.length >= MCP_BUDGET.tools)
      skip(`over the ${MCP_BUDGET.tools}-tool budget`);
    else if (total + candidate.definitionBytes > MCP_BUDGET.definitionBytes)
      skip("over the 12 KiB definition budget");
    else {
      total += candidate.definitionBytes;
      plan.tools.push(candidate);
    }
  }
  return plan;
}

export type ScopedMcpOptions = {
  store: Db;
  connections: Connections;
  enabled: () => Promise<boolean>;
  connection?: McpConnection;
  machineTokens?: McpMachineTokens;
  now?: () => number;
};

const shared = (workspaceId: string): ConnectionOwner => ({ workspaceId, memberId: null });

export async function scopedMcpPlan(
  options: Pick<ScopedMcpOptions, "store" | "connections">,
  workspaceId: string,
  requireReadTest = true,
): Promise<ScopedMcpPlan> {
  const servers = await readMcpServers(options.store);
  const blocked: Skipped[] = [];
  const entries: Entry[] = [];
  for (const scoped of await readScopedMcpServers(options.store, workspaceId)) {
    const server = servers.find((entry) => entry.id === scoped.serverId);
    const view = await options.connections
      .get(shared(workspaceId), scoped.connectionId)
      .catch(() => null);
    const reason = staleReason(server, scoped, view, requireReadTest);
    if (reason !== null || server === undefined || view === null)
      blocked.push({ server: scoped.serverId, tool: "*", reason: reason ?? "unavailable" });
    else entries.push({ server, scoped, provider: view.provider });
  }
  const plan = planScopedMcpTools(entries);
  return { tools: plan.tools, skipped: [...blocked, ...plan.skipped] };
}

function machineBound(scoped: ScopedMcpServer, identity: string | null | undefined): boolean {
  const client = scoped.machine;
  return (
    client !== null &&
    client !== undefined &&
    typeof identity === "string" &&
    identity.startsWith(`client_credentials ${client.issuer} ${client.clientId} `)
  );
}

type Access = { headers: Record<string, string>; identity: string | null };
type AccessInput = Pick<ScopedMcpOptions, "store" | "connections" | "enabled" | "machineTokens"> & {
  workspaceId: string;
  connection: McpConnection;
};

function stillCurrent(input: AccessInput, scoped: ScopedMcpServer, connectionRevision: number) {
  return async () => {
    if (!(await input.enabled().catch(() => false))) return false;
    const server = (await readMcpServers(input.store)).find(
      (entry) => entry.id === scoped.serverId,
    );
    const now = (await readScopedMcpServers(input.store, input.workspaceId)).find(
      (entry) => entry.serverId === scoped.serverId,
    );
    if (
      server?.url !== scoped.url ||
      now?.revision !== scoped.revision ||
      now.connectionId !== scoped.connectionId
    )
      return false;
    const view = await input.connections
      .get(shared(input.workspaceId), scoped.connectionId)
      .catch(() => null);
    return view?.state === "active" && view.revision === connectionRevision;
  };
}

async function access(
  input: AccessInput,
  scoped: ScopedMcpServer,
  credential: ConnectionCredential,
  fresh = false,
): Promise<Access> {
  if (credential.kind !== "secret") throw new Error("The connection holds no key.");
  if (scoped.scheme !== "client_credentials") {
    const value =
      scoped.scheme === "bearer" ? `Bearer ${credential.accessToken}` : credential.accessToken;
    return { headers: { [scoped.headerName]: value }, identity: null };
  }
  if (!scoped.machine) throw new McpMachineError("changed", "The OAuth client is missing.");
  const token = await (input.machineTokens ?? machineTokens).token({
    workspaceId: input.workspaceId,
    serverId: scoped.serverId,
    serverUrl: scoped.url,
    client: scoped.machine,
    connectionId: credential.id,
    connectionRevision: credential.revision,
    scopedRevision: scoped.revision,
    clientSecret: credential.accessToken,
    current: stillCurrent(input, scoped, credential.revision),
    connection: input.connection,
    fresh,
  });
  return { headers: { Authorization: `Bearer ${token.accessToken}` }, identity: token.identity };
}

type Answer = { content: { type: "text"; text: string }[]; isError?: true };

async function callScoped(
  input: AccessInput,
  planned: Planned,
  credential: ConnectionCredential,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  fresh = false,
): Promise<Answer> {
  const { server, scoped } = planned.entry;
  const started = Date.now();
  let ok = false;
  try {
    const granted = await access(input, scoped, credential, fresh);
    if (
      scoped.scheme === "client_credentials" &&
      granted.identity !== (scoped.catalog?.identity ?? null)
    )
      throw new McpMachineError("changed", "The OAuth identity differs from the tool list's.");
    const answer = await withClient(server, granted.headers, input.connection, (client) =>
      client.callTool({ name: planned.tool.name, arguments: args }, undefined, {
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    const parts = Array.isArray(answer.content) ? answer.content : [];
    const content = parts
      .filter((part: { type: string }) => part.type === "text")
      .map((part: { text?: unknown }) => ({
        type: "text" as const,
        text: String(part.text ?? ""),
      }));
    ok = answer.isError !== true;
    return { content, ...(ok ? {} : { isError: true as const }) };
  } catch (error) {
    if (
      scoped.scheme === "client_credentials" &&
      error instanceof StreamableHTTPError &&
      (error.code === 401 || error.code === 403)
    )
      (input.machineTokens ?? machineTokens).forget({
        workspaceId: input.workspaceId,
        serverId: scoped.serverId,
      });
    throw error;
  } finally {
    journal(
      `mcp.scoped.call server=${server.id} tool=${planned.tool.name} ms=${Date.now() - started} ${ok ? "ok" : "error"}`,
    );
  }
}

export function mcpToolSource(options: ScopedMcpOptions): ToolSource {
  async function admitted(context: ToolContext): Promise<boolean> {
    if (context.destination.kind === "slack_dm") return false;
    if (!(await options.enabled().catch(() => false))) return false;
    const { actor } = context;
    if (actor.kind !== "member") return true;
    return options.store
      .run((q) => connectionMemberSteps(q, context.workspaceId, actor.memberId))
      .catch(() => false);
  }

  function registryTool(context: ToolContext, planned: Planned): RegistryTool {
    const { server, scoped } = planned.entry;
    const argument = scoped.resourceArgument;
    return {
      operation: planned.operation,
      description: planned.tool.description,
      inputSchema: planned.tool.inputSchema,
      resource: (args) => (typeof args[argument] === "string" ? args[argument] : null),
      origin: new URL(server.url).origin,
      connectionId: scoped.connectionId,
      fields: FIELDS,
      async invoke({ args, credential, signal }) {
        if (!(await admitted(context))) throw new Error("Custom MCP connections are off.");
        const now = await scopedMcpPlan(options, context.workspaceId);
        const still = now.tools.find(
          (entry) =>
            entry.operation === planned.operation &&
            entry.entry.server.id === server.id &&
            entry.entry.scoped.revision === scoped.revision &&
            entry.entry.scoped.connectionId === credential.id &&
            entry.entry.scoped.catalog?.connectionRevision === credential.revision &&
            JSON.stringify(entry.tool.inputSchema) === JSON.stringify(planned.tool.inputSchema),
        );
        if (still === undefined) throw new Error("The MCP tool changed since it was offered.");
        if (
          credential.kind !== "secret" ||
          credential.origin !== new URL(still.entry.server.url).origin
        )
          throw new Error("The credential is bound to another origin.");
        return callScoped(
          { ...options, workspaceId: context.workspaceId, connection: options.connection ?? {} },
          still,
          credential,
          args,
          signal,
        );
      },
    };
  }

  return {
    id: "mcp",
    async tools(context) {
      if (!(await admitted(context))) return [];
      const plan = await scopedMcpPlan(options, context.workspaceId);
      return plan.tools.map((planned) => registryTool(context, planned));
    },
  };
}

type AdminInput = ScopedMcpOptions & { workspaceId: string; serverId: string };

async function current(input: AdminInput) {
  const servers = await readMcpServers(input.store);
  const server = servers.find((entry) => entry.id === input.serverId);
  const scoped = (await readScopedMcpServers(input.store, input.workspaceId)).find(
    (entry) => entry.serverId === input.serverId,
  );
  if (server === undefined || scoped === undefined)
    throw new McpServerError("This server is not confirmed for scoped connections.");
  return { server, scoped };
}

async function writeIfUnchanged(
  input: AdminInput,
  revision: number,
  change: (scoped: ScopedMcpServer) => ScopedMcpServer,
) {
  await writeScopedMcpServers(input.store, input.workspaceId, (all) =>
    all.map((entry) =>
      entry.serverId === input.serverId && entry.revision === revision ? change(entry) : entry,
    ),
  );
}

export async function refreshScopedCatalog(input: AdminInput): Promise<ScopedMcpServer> {
  const { server, scoped } = await current(input);
  const origin = new URL(server.url).origin;
  let catalog: ScopedMcpCatalog | null = null;
  let catalogError: string | null = null;
  try {
    if (server.url !== scoped.url) throw new McpServerError("The server's URL changed.");
    const credential = await input.connections.read(
      shared(input.workspaceId),
      scoped.connectionId,
      origin,
    );
    const granted = await access(
      { ...input, connection: input.connection ?? {} },
      scoped,
      credential,
      true,
    );
    const listed = await fetchMcpCatalog(server, granted.headers, input.connection);
    catalog = {
      ...listed,
      origin,
      connectionRevision: credential.revision,
      identity: granted.identity,
    };
  } catch (error) {
    catalogError =
      error instanceof McpMachineError ||
      (error instanceof Error && error.name.startsWith("Connection"))
        ? error.message
        : error instanceof McpServerError
          ? error.message
          : mcpFailure(server, error, input.connection?.timeoutMs);
  }
  const same = (a: ScopedMcpCatalog | null, b: ScopedMcpCatalog | null) =>
    a !== null &&
    b !== null &&
    a.connectionRevision === b.connectionRevision &&
    a.identity === b.identity &&
    JSON.stringify(a.tools) === JSON.stringify(b.tools);
  const next = {
    ...scoped,
    catalog,
    catalogError,
    readTest: same(scoped.catalog, catalog) ? scoped.readTest : null,
  };
  await writeIfUnchanged(input, scoped.revision, () => next);
  return next;
}

export async function testScopedRead(
  input: AdminInput & { tool: string; args: Record<string, unknown> },
): Promise<ScopedMcpReadTest> {
  const { server, scoped } = await current(input);
  const at = (input.now ?? Date.now)();
  const plan = await scopedMcpPlan(input, input.workspaceId, false);
  const planned = plan.tools.find(
    (entry) => entry.entry.server.id === server.id && entry.tool.name === input.tool,
  );
  const view = await input.connections
    .get(shared(input.workspaceId), scoped.connectionId)
    .catch(() => null);
  const result = (ok: boolean, detail: string): ScopedMcpReadTest => ({
    at,
    tool: input.tool,
    ok,
    detail,
    revision: scoped.revision,
    connectionRevision: view?.revision ?? -1,
  });
  let test: ScopedMcpReadTest;
  if (planned === undefined) {
    const reason = plan.skipped.find(
      (entry) => entry.server === server.id && (entry.tool === input.tool || entry.tool === "*"),
    )?.reason;
    test = result(false, reason ?? "This tool is not confirmed for scoped connections.");
  } else {
    const ajv = new Ajv2020({ strict: false, allErrors: false, validateSchema: false });
    const resource = input.args[scoped.resourceArgument];
    if (!ajv.validate(planned.tool.inputSchema, input.args) || typeof resource !== "string")
      test = result(false, "The arguments don't match the tool's schema.");
    else
      try {
        const credential = await input.connections.read(
          shared(input.workspaceId),
          scoped.connectionId,
          new URL(server.url).origin,
        );
        const answer = await callScoped(
          { ...input, connection: input.connection ?? {} },
          planned,
          credential,
          input.args,
          undefined,
          true,
        );
        test =
          answer.isError === true
            ? result(false, `${server.name} answered the read with an error.`)
            : result(true, `${server.name} answered a real read of ${resource}.`);
        test = { ...test, connectionRevision: credential.revision };
      } catch (error) {
        test = result(
          false,
          error instanceof McpMachineError ||
            (error instanceof Error && error.name.startsWith("Connection"))
            ? error.message
            : mcpFailure(server, error, input.connection?.timeoutMs),
        );
      }
  }
  await writeIfUnchanged(input, scoped.revision, (entry) => ({ ...entry, readTest: test }));
  return test;
}
