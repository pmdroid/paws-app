import type { z } from "zod";
import { JsonBodyError } from "../webhook-body";
import { ContractBodyError, readBody, send, type RouteContract } from "../http-contract";
import { writeContracts as routes } from "./http-contracts";
import type { WorkspacePrincipal } from "../workspace";
import type { McpWorkControl } from "./control";

export const MCP_REQUESTS_PATH = routes.requests.path;
export const MCP_PRE_APPROVALS_PATH = routes.list.path;
const APPROVE_PATH = routes.approve.path;
const REFUSE_PATH = routes.refuse.path;
const REMOVE_PATH = routes.remove.path;
const BODY_LIMIT = 4096;

const error = (contract: RouteContract, message: string, status: number) =>
  send(contract, status, { error: message });

export function isMcpWritesPath(path: string): boolean {
  return Object.values(routes).some((contract) => contract.path === path);
}

async function body<S extends z.ZodType>(
  request: Request,
  contract: RouteContract & { request: S },
): Promise<z.output<S> | Response> {
  try {
    return await readBody<S>(contract, request, BODY_LIMIT);
  } catch (caught) {
    if (caught instanceof JsonBodyError && caught.reason === "size")
      return error(contract, "Request body is too large.", 413);
    if (caught instanceof JsonBodyError && caught.reason === "type")
      return error(contract, "JSON is required.", 415);
    if (caught instanceof ContractBodyError && caught.issues.length)
      return error(contract, "The request body is not valid.", 400);
    return error(contract, "Send a JSON body.", 400);
  }
}

function methodNotAllowed(contract: RouteContract, allow: string): Response {
  const response = error(contract, "Method not allowed.", 405);
  response.headers.set("allow", allow);
  return response;
}

export async function handleMcpWritesRequest(
  request: Request,
  options: { control: McpWorkControl | null; principal: WorkspacePrincipal },
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const contract =
    path === MCP_PRE_APPROVALS_PATH && request.method === "GET"
      ? routes.list
      : Object.values(routes).find((r) => r.path === path && r !== routes.list);
  if (!contract) return null;
  const { control } = options;
  if (control === null) return error(contract, "MCP requests are not available.", 404);
  const principal = {
    workspaceId: options.principal.workspaceId,
    userId: options.principal.userId,
  };
  if (path === MCP_REQUESTS_PATH) {
    if (request.method !== "GET") return methodNotAllowed(contract, "GET");
    return send(contract, 200, { requests: await control.requests(principal) });
  }
  if (path === APPROVE_PATH || path === REFUSE_PATH) {
    if (request.method !== "POST") return methodNotAllowed(contract, "POST");
    const parsed = await body(request, path === APPROVE_PATH ? routes.approve : routes.refuse);
    if (parsed instanceof Response) return parsed;
    const decision = await control.decide(
      principal,
      parsed.id,
      path === APPROVE_PATH ? "approve" : "refuse",
    );
    if (decision.kind === "not_found") return error(contract, "Request not found.", 404);
    if (decision.kind === "unavailable")
      return error(contract, "Paws can't change work right now. Try again.", 503);
    return send(contract, decision.kind === "already_decided" ? 409 : 200, {
      request: decision.request,
    });
  }
  if (path === MCP_PRE_APPROVALS_PATH && request.method === "GET")
    return send(contract, 200, { preApprovals: await control.preApprovals(principal) });
  if (request.method !== "POST")
    return methodNotAllowed(contract, path === REMOVE_PATH ? "POST" : "GET, POST");
  const parsed = await body(request, path === REMOVE_PATH ? routes.remove : routes.add);
  if (parsed instanceof Response) return parsed;
  if (path === REMOVE_PATH)
    return (await control.removePreApproval(principal, parsed.action, parsed.repository))
      ? send(contract, 200, { removed: true })
      : error(contract, "Pre-approval not found.", 404);
  const added = await control.addPreApproval(principal, parsed.action, parsed.repository);
  return added === null
    ? error(contract, "Pick a repository you can see.", 400)
    : send(contract, 200, { preApprovals: added });
}
