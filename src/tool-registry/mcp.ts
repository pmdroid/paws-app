import {
  callMcpTool,
  toolReadOnly,
  type McpConnection,
  type McpServer,
  type McpToolAnswer,
} from "../mcp-servers";
import type { RegistryTool, ToolSource } from "./registry";

export type McpSourceTool = {
  tool: string;
  operation: string;
  resourceArgument: string;
  fields: readonly string[];
};

export function argumentResource(name: string): RegistryTool["resource"] {
  return (args) => {
    const value = args[name];
    return typeof value === "string" && value.length > 0 ? value : null;
  };
}

function answerValue(answer: McpToolAnswer): unknown {
  if (typeof answer.structuredContent === "object" && answer.structuredContent !== null)
    return answer.structuredContent;
  const parts = answer.content.flatMap((part) => {
    const { type, text } = part as { type?: unknown; text?: unknown };
    if (type !== "text" || typeof text !== "string") return [];
    try {
      return [JSON.parse(text) as unknown];
    } catch {
      return [{ text }];
    }
  });
  return parts.length === 1 ? parts[0] : parts;
}

export function mcpToolSource(input: {
  id: string;
  server: McpServer;
  tools: readonly McpSourceTool[];
  connection?: McpConnection;
}): ToolSource {
  const { server } = input;
  const origin = new URL(server.url).origin;
  return {
    id: input.id,
    kind: "mcp",
    tools: () =>
      input.tools.flatMap((wanted): RegistryTool[] => {
        const tool = server.catalog?.tools.find((entry) => entry.name === wanted.tool);
        if (tool === undefined || !toolReadOnly(tool, server.readOnlyTools.includes(tool.name)))
          return [];
        return [
          {
            operation: wanted.operation,
            description: tool.description,
            inputSchema: tool.inputSchema,
            resource: argumentResource(wanted.resourceArgument),
            origin,
            fields: wanted.fields,
            async invoke({ args, credential, signal }) {
              if (credential.kind !== "secret" || credential.origin !== origin)
                throw new Error("This MCP server needs its own credential.");
              const answer = await callMcpTool(
                server,
                { authorization: `Bearer ${credential.accessToken}` },
                tool.name,
                args,
                { ...input.connection, signal },
              );
              if (answer.isError) throw new Error(`${server.name} returned an error`);
              return answerValue(answer);
            },
          },
        ];
      }),
  };
}
