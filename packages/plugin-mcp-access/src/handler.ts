import { createMcpHandler } from "@modelcontextprotocol/server";
import type { NeedsControl, PluginMember } from "../../../src/plugins/api";
import { MCP_ATTACHMENT_LIMITS, WORK_CONTROL_TOOLS } from "./contract";
import { createToolServer } from "./server";

/* Why: It serves the current protocol per request, and clients that still open with `initialize` without a session. */
const handler = createMcpHandler(
  ({ authInfo }) => createToolServer(authInfo?.extra?.["member"] as PluginMember),
  { legacy: "stateless", maxRequestBodySize: MCP_ATTACHMENT_LIMITS.maxBodyBytes },
);

/* Why: The first request that needs the permission tells the client to ask the member for it, before any tool runs. */
async function callsControlTool(request: Request): Promise<boolean> {
  if (request.method !== "POST") return false;
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    /* Why: The handler answers a body that isn't JSON with the protocol's own error. */
    return false;
  }
  return (Array.isArray(body) ? body : [body]).some((message: unknown) => {
    const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown } };
    const name = params?.name;
    return (
      method === "tools/call" && typeof name === "string" && Object.hasOwn(WORK_CONTROL_TOOLS, name)
    );
  });
}

export async function answerRequest(
  member: PluginMember,
  request: Request,
): Promise<Response | NeedsControl> {
  if (!member.may.control && (await callsControlTool(request))) return { needs: "control" };
  return handler.fetch(request, {
    authInfo: { token: "", clientId: "", scopes: [], extra: { member } },
  });
}
