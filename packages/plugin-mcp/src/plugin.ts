import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type AgentToolPlugin,
  type AgentToolDefinition,
  type ExtensionContext,
} from "../../../src/plugins/api";

const names = {
  type: "array",
  maxItems: 6,
  uniqueItems: true,
  items: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,38}$" },
} as const;
const definition = definePlugin({
  kind: "agent-tool",
  name: "mcp",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: {
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        servers: {
          type: "array",
          maxItems: 12,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "url", "tools", "roles"],
            properties: {
              id: { type: "string", pattern: "^[a-z]{2,12}$" },
              url: { type: "string", pattern: "^https://[^@?#\\s]+$", maxLength: 1024 },
              header: { enum: ["Authorization", "X-Api-Key"] },
              format: { enum: ["bearer", "plain"] },
              tools: names,
              read_only_confirmed: names,
              roles: {
                type: "array",
                maxItems: 2,
                uniqueItems: true,
                items: { enum: ["implementer", "reviewer"] },
              },
              data_may_leave_item: { type: "boolean" },
              enabled: { type: "boolean" },
              default_for_repositories: { type: "boolean" },
              test_repository: { type: "string", maxLength: 200 },
            },
          },
        },
      },
    },
    defaults: { servers: [] },
    secrets: [{ id: "server-keys", credentialKind: "mcp-api-key", label: "Server API keys" }],
  },
});
type Server = {
  id: string;
  url: string;
  header?: string;
  format?: string;
  tools: string[];
  read_only_confirmed?: string[];
};
async function connected<T>(
  context: ExtensionContext,
  action: (client: Client, server: Server) => Promise<T>,
) {
  const server = (await context.settings()) as Server;
  const key = await context.secret("server-keys");
  if (!key) throw new Error("Missing API key");
  const url = new URL(server.url);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Only HTTPS servers are supported");
  const client = new Client({ name: "paws", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: {
        [server.header ?? "Authorization"]: server.format === "plain" ? key : "Bearer " + key,
      },
      redirect: "error",
    },
    fetch: (target, init) =>
      fetch(target, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([context.signal, ...(init?.signal ? [init.signal] : [])]),
      }),
  });
  try {
    await client.connect(transport, { signal: context.signal });
    return await action(client, server);
  } finally {
    await client.close();
  }
}

export function allowed(
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
  confirmed: boolean,
) {
  return annotations === undefined
    ? confirmed
    : annotations.readOnlyHint === true && annotations.destructiveHint !== true;
}
export default function plugin(): AgentToolPlugin {
  return {
    definition,
    async catalog(context) {
      return connected(context, async (client, server) => {
        const catalog = new Map<string, AgentToolDefinition>();
        let cursor: string | undefined;
        for (let page = 0; page < 10; page++) {
          const response = await client.listTools({ cursor }, { signal: context.signal });
          for (const t of response.tools) {
            if (!server.tools.includes(t.name)) continue;
            if (
              !allowed(t.annotations, server.read_only_confirmed?.includes(t.name) ?? false) ||
              catalog.has(t.name)
            )
              throw new Error("Only read-only tools can be enabled");
            catalog.set(t.name, {
              name: t.name,
              description: t.description ?? t.name,
              inputSchema: t.inputSchema as AgentToolDefinition["inputSchema"],
              access: "read",
            });
          }
          cursor = response.nextCursor;
          if (!cursor) break;
        }
        if (catalog.size !== server.tools.length) throw new Error("Unknown tool");
        return server.tools.map((name) => catalog.get(name)!);
      });
    },
    async tools(context) {
      return ((await context.settings()) as { catalog: AgentToolDefinition[] }).catalog ?? [];
    },
    async call(context, call) {
      return connected(context, async (client, server) => {
        if (!server.tools.includes(call.tool)) throw new Error("Tool is not enabled");
        const result = await client.callTool(
          { name: call.tool, arguments: { ...call.args } },
          { signal: context.signal },
        );
        return {
          text:
            result.content
              .flatMap((entry) => (entry.type === "text" ? [entry.text] : []))
              .join("\n") || JSON.stringify(result.structuredContent ?? {}),
          isError: result.isError === true,
        };
      });
    },
  };
}
