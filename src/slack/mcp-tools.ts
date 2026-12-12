import type { Db } from "../db";
import { mcpHostTools, type McpConnection } from "../mcp-servers";
import type { SlackToolProvider, SlackTools } from "./tools";

export function slackMcpTools(
  options: { store: Db; home: string } & McpConnection,
): SlackToolProvider {
  return async (run) => {
    const tools = await mcpHostTools({
      ...options,
      workspaceId: run.workspaceId,
      surface: "slack",
      slackDirect: run.direct,
    });
    if (!tools.definitions.length) return null;
    return {
      definitions: tools.definitions as SlackTools["definitions"],
      call: (name, args) => tools.call(name, args),
    };
  };
}
