import type { WorkspaceSession } from "../db";
import { journalCaught } from "../journal";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { validWorkspaceCsrf, type WorkspacePrincipal } from "../workspace";
import type { LocalRepositories } from "./folders";
import { AcceptLocalChangeSchema, type LocalRepository } from "./types";

export const LOCAL_REPOSITORIES_PATH = "/api/local-repositories";

export const LOCAL_CHANGE_PATH = "/api/work/local-change";

const BROWSE = "browse";

const MAX_BODY = 16 * 1024;

export const isLocalRepositoriesPath = (path: string): boolean =>
  path === LOCAL_REPOSITORIES_PATH || path.startsWith(`${LOCAL_REPOSITORIES_PATH}/`);

// Security: This holds no path, not even in the answer to the request that sent it. Only the list to pick from does.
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

function browsedPath(body: unknown): string | null | undefined {
  if (typeof body !== "object" || body === null || !("path" in body)) return undefined;
  const { path } = body;
  return path === null || typeof path === "string" ? path : undefined;
}

export async function handleLocalRepositoriesRequest(
  request: Request,
  options: {
    folders: Pick<LocalRepositories, "browse" | "register" | "remove"> | undefined;
    principal: WorkspacePrincipal | undefined;
    session?: WorkspaceSession | undefined;
  },
): Promise<Response> {
  const { folders, principal, session } = options;
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  const [, id] = new URL(request.url).pathname.split(`${LOCAL_REPOSITORIES_PATH}/`);
  const allowed = id === undefined || id === BROWSE ? "POST" : "DELETE";
  if (request.method !== allowed)
    return new Response(null, { status: 405, headers: { allow: allowed } });
  if (session !== undefined && !validWorkspaceCsrf(request, session))
    return jsonResponse({ error: "A valid CSRF token is required." }, 403);
  if (principal.role !== "admin" || !folders)
    return jsonResponse({ error: "Only the owner of a local Paws can change its folders." }, 403);
  const { workspaceId, userId } = principal;
  const actor = { workspaceId, userId };
  if (id === BROWSE) {
    const body = await readBoundedJson(request, MAX_BODY).catch(() => null);
    const path = browsedPath(body);
    if (path === undefined) return jsonResponse({ error: "Send the folder's path as JSON." }, 400);
    try {
      const listed = await folders.browse(workspaceId, path);
      return listed.ok ? jsonResponse(listed) : jsonResponse({ error: listed.message }, 400);
    } catch (error) {
      journalCaught(error, "local-repositories.browse", null);
      return jsonResponse({ error: "Paws couldn't list the folders. Try again." }, 500);
    }
  }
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

type ChangeOptions = {
  folders: Pick<LocalRepositories, "accept" | "change"> | undefined;
  principal: WorkspacePrincipal | undefined;
  session?: WorkspaceSession | undefined;
};

/* Invariant: A refusal is an answer, not an error, so the page can say what stands in the way. */
export async function handleLocalChangeRequest(
  request: Request,
  { folders, principal, session }: ChangeOptions,
): Promise<Response> {
  if (principal === undefined) return jsonResponse({ error: "Sign in to Paws." }, 401);
  const { method } = request;
  if (method !== "GET" && method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (method === "POST" && session !== undefined && !validWorkspaceCsrf(request, session))
    return jsonResponse({ error: "A valid CSRF token is required." }, 403);
  const { workspaceId, userId } = principal;
  const mayAccept = principal.role === "admin" && folders;
  try {
    if (method === "GET") {
      // Why: The page asks this about all finished work, and most of it has no change of a folder.
      const itemId = new URL(request.url).searchParams.get("item") ?? "";
      return jsonResponse(
        mayAccept ? await mayAccept.change(workspaceId, itemId, request.signal) : null,
      );
    }
    if (!mayAccept)
      return jsonResponse({ error: "Only the owner of a local Paws can accept a change." }, 403);
    const body = AcceptLocalChangeSchema.safeParse(
      await readBoundedJson(request, MAX_BODY).catch(() => null),
    );
    if (body.success)
      return jsonResponse(await mayAccept.accept({ workspaceId, userId }, body.data));
    if (body.error.issues.every(({ path }) => path[0] === "newBranch"))
      return jsonResponse({ outcome: "refused", reason: "bad_name" });
    return jsonResponse({ error: "Send the change and a branch name as JSON." }, 400);
  } catch (error) {
    if (!request.signal.aborted) journalCaught(error, "local-repositories.change", null);
    return jsonResponse({ error: "Paws couldn't finish this. Try again." }, 500);
  }
}
