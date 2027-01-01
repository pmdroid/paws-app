import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  extension,
  PLUGIN_API_VERSION,
  pluginSettings,
  type AgentToolDefinition,
  type Paws,
} from "../../../src/plugins/api";

const names = z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,38}$/)).max(6);
const serverValues = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z]{2,12}$/)
    .meta({ title: "ID" }),
  url: z
    .string()
    .regex(/^https:\/\/[^@?#\s]+$/)
    .max(1024)
    .meta({ title: "URL" }),
  header: z.enum(["Authorization", "X-Api-Key"]).optional().meta({ title: "Header" }),
  format: z.enum(["bearer", "plain"]).optional().meta({ title: "Format" }),
  tools: names.meta({ title: "Tools", uniqueItems: true }),
  read_only_confirmed: names.optional().meta({ title: "Read only confirmed", uniqueItems: true }),
  roles: z
    .array(z.enum(["implementer", "reviewer", "helper"]))
    .max(3)
    .meta({
      title: "Roles",
      description: "Helper means the background helper in the steps of workflows.",
      uniqueItems: true,
    }),
  data_may_leave_item: z.boolean().optional().meta({ title: "Data may leave item" }),
  enabled: z.boolean().optional().meta({ title: "Enabled" }),
  default_for_repositories: z.boolean().optional().meta({ title: "Default for repositories" }),
  test_repository: z.string().max(200).optional().meta({ title: "Test repository" }),
});
const values = z.strictObject({
  servers: z.array(serverValues).max(12).default([]).meta({ title: "Servers" }),
});
const secrets = z.strictObject({
  server: z.string().meta({
    title: "API key",
    description: "Paste a key or an op:// reference.",
    credentialKind: "mcp-api-key",
    per: "servers",
  }),
});
type Server = z.output<typeof serverValues>;
async function connected<T>(
  paws: Paws<[]>,
  server: Server,
  action: (client: Client) => Promise<T>,
) {
  const key = await paws.secret("server");
  if (!key) throw new Error("Missing API key");
  // Security: An address that no secrets plugin read is never sent to the server as if it were the key.
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(key)) throw new Error("The API key is a reference");
  const url = new URL(server.url);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Only HTTPS servers are supported");
  const client = new Client({ name: "paws", version: "0.2.0" });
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
        signal: AbortSignal.any([paws.signal, ...(init?.signal ? [init.signal] : [])]),
      }),
  });
  try {
    await client.connect(transport, { signal: paws.signal });
    return await action(client);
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
export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "mcp",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.2.0",
      needs: [],
      settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values, secrets }),
    },
    agent: {
      servers: {
        async catalog(paws, entry) {
          const server = entry as Server;
          return connected(paws, server, async (client) => {
            const catalog = new Map<string, AgentToolDefinition>();
            let cursor: string | undefined;
            for (let page = 0; page < 10; page++) {
              const response = await client.listTools({ cursor }, { signal: paws.signal });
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
        async call(paws, entry, call) {
          const server = entry as Server;
          return connected(paws, server, async (client) => {
            if (!server.tools.includes(call.tool)) throw new Error("Tool is not enabled");
            const result = await client.callTool(
              { name: call.tool, arguments: { ...call.args } },
              { signal: paws.signal },
            );
            return {
              text:
                result.content
                  .flatMap((part) => (part.type === "text" ? [part.text] : []))
                  .join("\n") || JSON.stringify(result.structuredContent ?? {}),
              isError: result.isError === true,
            };
          });
        },
      },
    },
  });
