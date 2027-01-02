import type { WorkspaceSession } from "../db";
import { journalCaught } from "../journal";
import { ContractBodyError, ContractResponseError, readBody, send } from "../http-contract";
import { localRepositoryContracts as routes } from "./http-contracts";
import { validWorkspaceCsrf, type WorkspacePrincipal } from "../workspace";
import type { LocalRepositories } from "./folders";
import type { LocalRepository } from "./types";

export const LOCAL_REPOSITORIES_PATH = "/api/local-repositories";

export const LOCAL_CHANGE_PATH = "/api/work/local-change";

const BROWSE = "browse";

const MAX_BODY = 16 * 1024;

export const isLocalRepositoriesPath = (path: string): boolean =>
  path === LOCAL_REPOSITORIES_PATH || path.startsWith(`${LOCAL_REPOSITORIES_PATH}/`);

// Security: This holds no path, not even in the answer to the request that sent it. Only the list to pick from does.
const folderView = ({ id, name, branch }: LocalRepository) => ({ id, name, branch });

export async function handleLocalRepositoriesRequest(
  request: Request,
  options: {
    folders:
      | (Pick<LocalRepositories, "browse" | "register" | "remove"> &
          Partial<Pick<LocalRepositories, "list" | "inspect">>)
      | undefined;
    principal: WorkspacePrincipal | undefined;
    session?: WorkspaceSession | undefined;
  },
): Promise<Response> {
  const { folders, principal, session } = options;
  const [, id] = new URL(request.url).pathname.split(`${LOCAL_REPOSITORIES_PATH}/`);
  if (id === undefined && request.method === "GET") {
    if (!principal) return send(routes.list, 401, { error: "Sign in to Paws." });
    const listed = principal.role === "admin" ? await folders?.list?.(principal.workspaceId) : null;
    return listed
      ? send(routes.list, 200, { folders: listed })
      : send(routes.list, 403, { error: "Only the owner of a local Paws can list its folders." });
  }
  const inspecting = request.method === "PUT" ? routes.apply : routes.inspect;
  const contract =
    id === "inspect"
      ? inspecting
      : id === undefined
        ? routes.register
        : id === BROWSE
          ? routes.browse
          : routes.remove;
  if (principal === undefined) return send(contract, 401, { error: "Sign in to Paws." });
  const allowed =
    id === "inspect" ? inspecting.method : id === undefined || id === BROWSE ? "POST" : "DELETE";
  if (request.method !== allowed)
    return new Response(null, { status: 405, headers: { allow: allowed } });
  if (session !== undefined && !validWorkspaceCsrf(request, session))
    return send(contract, 403, { error: "A valid CSRF token is required." });
  if (principal.role !== "admin" || !folders)
    return send(contract, 403, { error: "Only the owner of a local Paws can change its folders." });
  const { workspaceId, userId } = principal;
  const actor = { workspaceId, userId };
  if (id === "inspect") {
    if (!folders.inspect)
      return send(inspecting, 403, { error: "Folder inspection is not available." });
    const input =
      request.method === "PUT"
        ? await readBody(routes.apply, request, MAX_BODY).catch(() => null)
        : await readBody(routes.inspect, request, MAX_BODY).catch(() => null);
    if (!input) return send(inspecting, 400, { error: "Choose a local Git folder." });
    try {
      const result = await folders.inspect({ ...input, workspaceId }, request.signal);
      return result.ok
        ? send(inspecting, 200, result)
        : send(inspecting, 400, { error: result.message });
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
      journalCaught(error, "local-repositories.inspect", null);
      return send(inspecting, 500, { error: "Paws couldn't inspect this folder. Try again." });
    }
  }
  if (id === BROWSE) {
    const body = await readBody(routes.browse, request, MAX_BODY).catch(() => null);
    if (body === null) return send(contract, 400, { error: "Send the folder's path as JSON." });
    try {
      const listed = await folders.browse(workspaceId, body.path);
      return listed.ok
        ? send(contract, 200, listed)
        : send(contract, 400, { error: listed.message });
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
      journalCaught(error, "local-repositories.browse", null);
      return send(contract, 500, { error: "Paws couldn't list the folders. Try again." });
    }
  }
  if (id !== undefined) {
    // Why: Clients may send the colon of an ID encoded. No ID holds any other special character.
    const removed = await folders.remove(actor, id.replace(/%3a/i, ":"));
    return removed
      ? send(contract, 200, { ok: true })
      : send(contract, 404, { error: "Paws has no such folder." });
  }
  const input = await readBody(routes.register, request, MAX_BODY).catch(() => null);
  if (input === null) return send(contract, 400, { error: "Send the folder's path as JSON." });
  try {
    const result = await folders.register({ actor, ...input }, request.signal);
    return result.ok
      ? send(contract, 201, folderView(result.repository))
      : send(contract, 400, { error: result.message, reason: result.reason });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "local-repositories.register", null);
    return send(contract, 500, { error: "Paws couldn't read the folder. Try again." });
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
  const { method } = request;
  const contract = method === "GET" ? routes.change : routes.accept;
  if (principal === undefined) return send(contract, 401, { error: "Sign in to Paws." });
  if (method !== "GET" && method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (method === "POST" && session !== undefined && !validWorkspaceCsrf(request, session))
    return send(contract, 403, { error: "A valid CSRF token is required." });
  const { workspaceId, userId } = principal;
  const mayAccept = principal.role === "admin" && folders;
  try {
    if (method === "GET") {
      // Why: The page asks this about all finished work, and most of it has no change of a folder.
      const itemId = new URL(request.url).searchParams.get("item") ?? "";
      return send(
        contract,
        200,
        mayAccept ? await mayAccept.change(workspaceId, itemId, request.signal) : null,
      );
    }
    if (!mayAccept)
      return send(contract, 403, { error: "Only the owner of a local Paws can accept a change." });
    const body = await readBody(routes.accept, request, MAX_BODY).catch((error) =>
      error instanceof ContractBodyError &&
      error.issues.length > 0 &&
      error.issues.every(({ path }) => path[0] === "newBranch")
        ? ("bad_name" as const)
        : null,
    );
    if (body === null)
      return send(contract, 400, { error: "Send the change and a branch name as JSON." });
    if (body === "bad_name") return send(contract, 200, { outcome: "refused", reason: body });
    return send(contract, 200, await mayAccept.accept({ workspaceId, userId }, body));
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    if (!request.signal.aborted) journalCaught(error, "local-repositories.change", null);
    return send(contract, 500, { error: "Paws couldn't finish this. Try again." });
  }
}
