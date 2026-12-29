import { journalCaught } from "../journal";
import {
  auditWorkspaceAccessSteps,
  createWorkspaceInvite,
  getWorkspaceSteps,
  listWorkspaceInvites,
  revokeWorkspaceInvite,
  type WorkspaceSession,
  type Db,
} from "../db";
import { JsonBodyError } from "../webhook-body";
import { ContractBodyError, readBody, send } from "../http-contract";
import { workspaceContracts as routes } from "./http-contracts";
import { isWorkspaceAdmin } from "./eligibility";
import { GITHUB_LOGIN } from "./github-identity";
import { validWorkspaceCsrf, workspaceId, type WorkspacePrincipal } from "./session";

const PATH = "/api/workspaces/invites";

export async function handleWorkspaceInvites(
  request: Request,
  options: {
    store: Db;
    principal: WorkspacePrincipal;
    session: WorkspaceSession;
    origin: string;
    now: number;
  },
): Promise<Response | null> {
  if (new URL(request.url).pathname !== PATH) return null;
  const contract =
    request.method === "POST"
      ? routes.invite
      : request.method === "PUT"
        ? routes.revoke
        : routes.invites;
  const { store, principal } = options;
  if (!isWorkspaceAdmin(principal.role)) {
    const audit = {
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      action: "access.denied",
      subject: PATH,
      now: options.now,
    };
    await store.run((q) => auditWorkspaceAccessSteps(q, audit));
    return send(contract, 403, { error: "Workspace administration is required." });
  }
  const workspace = await store.run((q) => getWorkspaceSteps(q, principal.workspaceId));
  if (workspace === null) return send(contract, 404, { error: "Workspace no longer exists." });
  if (workspace.organizationId !== null)
    return send(contract, 409, { error: "This workspace does not accept GitHub invites." });
  if (request.method === "GET")
    return send(routes.invites, 200, {
      invites: await listWorkspaceInvites(store, principal.workspaceId),
    });
  if (request.method !== "POST" && request.method !== "PUT")
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: { "cache-control": "no-store" } },
    );
  if (
    request.headers.get("origin") !== options.origin ||
    !validWorkspaceCsrf(request, options.session)
  )
    return send(contract, 403, { error: "CSRF token required." });
  try {
    if (request.method === "POST") {
      const body = await readBody(routes.invite, request, 16 * 1024);
      const githubLogin = body.login.trim().replace(/^@/, "");
      if (!GITHUB_LOGIN.test(githubLogin))
        throw new Error("Enter a GitHub user name and choose admin or member.");
      await createWorkspaceInvite(store, {
        id: workspaceId(options.now),
        workspaceId: principal.workspaceId,
        actorId: principal.userId,
        githubLogin,
        role: body.role ?? "member",
        now: options.now,
      });
    } else {
      const { inviteId } = await readBody(routes.revoke, request, 16 * 1024);
      await revokeWorkspaceInvite(store, {
        workspaceId: principal.workspaceId,
        actorId: principal.userId,
        inviteId,
        now: options.now,
      });
    }
  } catch (error) {
    if (error instanceof ContractBodyError && error.issues.length)
      return send(contract, 400, {
        error:
          request.method === "POST"
            ? "Enter a GitHub user name and choose admin or member."
            : "Choose an invite and set revoked to true.",
      });
    journalCaught(error, "invites.handleWorkspaceInvites", null);
    const message =
      error instanceof ContractBodyError || error instanceof JsonBodyError
        ? "Expected a JSON body of at most 16 KiB."
        : error instanceof Error
          ? error.message
          : "The invite could not be changed.";
    return send(contract, 400, { error: message });
  }
  return send(contract, 200, { ok: true });
}
