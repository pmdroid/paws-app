import { z } from "zod";
import { JsonBodyError, jsonResponse, readBoundedJson } from "../webhook-body";
import type { WorkspacePrincipal } from "../workspace";
import type { McpWorkControl } from "./control";

export const MCP_REQUESTS_PATH = "/api/mcp-requests";
export const MCP_PRE_APPROVALS_PATH = "/api/mcp-pre-approvals";
const APPROVE_PATH = "/api/mcp-requests/approve";
const REFUSE_PATH = "/api/mcp-requests/refuse";
const REMOVE_PATH = "/api/mcp-pre-approvals/remove";
const BODY_LIMIT = 4096;

const DecisionBody = z.object({ id: z.string().min(1).max(64) }).strict();
const PreApprovalBody = z
  .object({
    action: z.enum(["pause", "resume", "stop"]),
    repository: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  })
  .strict();

const error = (message: string, status: number) => jsonResponse({ error: message }, status);

export function isMcpWritesPath(path: string): boolean {
  return [
    MCP_REQUESTS_PATH,
    APPROVE_PATH,
    REFUSE_PATH,
    MCP_PRE_APPROVALS_PATH,
    REMOVE_PATH,
  ].includes(path);
}

async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T | Response> {
  let value: unknown;
  try {
    value = await readBoundedJson(request, BODY_LIMIT);
  } catch (caught) {
    if (caught instanceof JsonBodyError && caught.reason === "size")
      return error("Request body is too large.", 413);
    if (caught instanceof JsonBodyError && caught.reason === "type")
      return error("JSON is required.", 415);
    return error("Send a JSON body.", 400);
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : error("The request body is not valid.", 400);
}

function methodNotAllowed(allow: string): Response {
  return Response.json(
    { error: "Method not allowed." },
    { status: 405, headers: { allow, "cache-control": "no-store" } },
  );
}

export async function handleMcpWritesRequest(
  request: Request,
  options: { control: McpWorkControl | null; principal: WorkspacePrincipal },
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!isMcpWritesPath(path)) return null;
  const { control } = options;
  if (control === null) return error("MCP requests are not available.", 404);
  const principal = {
    workspaceId: options.principal.workspaceId,
    userId: options.principal.userId,
  };
  if (path === MCP_REQUESTS_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return jsonResponse({ requests: await control.requests(principal) });
  }
  if (path === APPROVE_PATH || path === REFUSE_PATH) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const parsed = await body(request, DecisionBody);
    if (parsed instanceof Response) return parsed;
    const decision = await control.decide(
      principal,
      parsed.id,
      path === APPROVE_PATH ? "approve" : "refuse",
    );
    if (decision.kind === "not_found") return error("Request not found.", 404);
    if (decision.kind === "unavailable")
      return error("Paws can't change work right now. Try again.", 503);
    return jsonResponse(
      { request: decision.request },
      decision.kind === "already_decided" ? 409 : 200,
    );
  }
  if (path === MCP_PRE_APPROVALS_PATH && request.method === "GET")
    return jsonResponse({ preApprovals: await control.preApprovals(principal) });
  if (request.method !== "POST")
    return methodNotAllowed(path === REMOVE_PATH ? "POST" : "GET, POST");
  const parsed = await body(request, PreApprovalBody);
  if (parsed instanceof Response) return parsed;
  if (path === REMOVE_PATH)
    return (await control.removePreApproval(principal, parsed.action, parsed.repository))
      ? jsonResponse({ removed: true })
      : error("Pre-approval not found.", 404);
  const added = await control.addPreApproval(principal, parsed.action, parsed.repository);
  return added === null
    ? error("Pick a repository you can see.", 400)
    : jsonResponse({ preApprovals: added });
}
