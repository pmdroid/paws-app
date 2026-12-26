import type { WorkspaceSession } from "../db";
import { journalCaught } from "../journal";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { validWorkspaceCsrf, type WorkspacePrincipal } from "../workspace";
import type { LocalRepositories } from "./folders";
import type { LocalRepository } from "./types";

export const LOCAL_REPOSITORIES_PATH = "/api/local-repositories";

const MAX_BODY = 16 * 1024;

export const isLocalRepositoriesPath = (path: string): boolean =>
  path === LOCAL_REPOSITORIES_PATH || path.startsWith(`${LOCAL_REPOSITORIES_PATH}/`);

// Security: No answer holds the folder's path, not even the one to the request that sent it.
const folderView = ({ id, name, branch }: LocalRepository) => ({ id, name, branch });

function folderInput(body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { path, branch = null, name = null } = body as Record<string, unknown>;
  const optional = (value: unknown): value is string | null =>
    value === null || typeof value === "string";
  return typeof path === "string" && optional(branch) && optional(name)
    ? { path, branch, name }
    : null;
}

export async function handleLocalRepositoriesRequest(
  request: Request,
  options: {
    folders: Pick<LocalRepositories, "register" | "remove"> | undefined;
    principal: WorkspacePrincipal | undefined;
    session?: WorkspaceSession | undefined;
  },
): Promise<Response> {
  const { folders, principal, session } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  const [, id] = new URL(request.url).pathname.split(`${LOCAL_REPOSITORIES_PATH}/`);
  const allowed = id === undefined ? "POST" : "DELETE";
  if (request.method !== allowed)
    return new Response(null, { status: 405, headers: { allow: allowed } });
  if (session !== undefined && !validWorkspaceCsrf(request, session))
    return jsonResponse({ error: "A valid CSRF token is required." }, 403);
  if (principal.role !== "admin" || !folders)
    return jsonResponse({ error: "Only the owner of a local Paws can change its folders." }, 403);
  const { workspaceId, userId } = principal;
  const actor = { workspaceId, userId };
  if (id !== undefined) {
    // Why: Clients may send the colon of an ID encoded. No ID holds any other special character.
    const removed = await folders.remove(actor, id.replace(/%3a/i, ":"));
    return removed
      ? jsonResponse({ ok: true })
      : jsonResponse({ error: "Paws has no such folder." }, 404);
  }
  const input = folderInput(await readBoundedJson(request, MAX_BODY).catch(() => null));
  if (input === null) return jsonResponse({ error: "Send the folder's path as JSON." }, 400);
  try {
    const result = await folders.register({ actor, ...input }, request.signal);
    return result.ok
      ? jsonResponse(folderView(result.repository), 201)
      : jsonResponse({ error: result.message, reason: result.reason }, 400);
  } catch (error) {
    journalCaught(error, "local-repositories.register", null);
    return jsonResponse({ error: "Paws couldn't read the folder. Try again." }, 500);
  }
}
