import { journalCaught } from "../journal";
import {
  auditWorkspaceAccessSteps,
  createWorkspaceInvite,
  getWorkspaceSteps,
  listWorkspaceInvites,
  revokeWorkspaceInvite,
  type WorkspaceRole,
  type WorkspaceSession,
  type Db,
} from "../db";
import { readWorkspaceJson } from "./administration";
import { isWorkspaceAdmin } from "./eligibility";
import { GITHUB_LOGIN } from "./github-identity";
import { validWorkspaceCsrf, workspaceId, type WorkspacePrincipal } from "./session";

const PATH = "/api/workspaces/invites";

/**
 * Admins invite GitHub accounts to a workspace that signs in with GitHub. GET lists the open
 * invites, POST `{ login, role }` adds one, and PUT `{ inviteId, revoked: true }` withdraws one.
 */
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
    return reply({ error: "Workspace administration is required." }, 403);
  }
  const workspace = await store.run((q) => getWorkspaceSteps(q, principal.workspaceId));
  if (workspace === null) return reply({ error: "Workspace no longer exists." }, 404);
  if (workspace.organizationId !== null)
    return reply({ error: "This workspace's members come from Linear." }, 409);
  if (request.method === "GET")
    return reply({ invites: await listWorkspaceInvites(store, principal.workspaceId) });
  if (request.method !== "POST" && request.method !== "PUT")
    return reply({ error: "Method not allowed" }, 405);
  if (
    request.headers.get("origin") !== options.origin ||
    !validWorkspaceCsrf(request, options.session)
  )
    return reply({ error: "CSRF token required." }, 403);
  let body: unknown;
  try {
    body = await readWorkspaceJson(request);
  } catch (error) {
    journalCaught(error, "invites.handleWorkspaceInvites.readWorkspaceJson", null);
    return reply({ error: "Expected a JSON body of at most 16 KiB." }, 400);
  }
  try {
    if (request.method === "POST") {
      if (
        !record(body) ||
        Object.keys(body).some((key) => key !== "login" && key !== "role") ||
        typeof body["login"] !== "string" ||
        !GITHUB_LOGIN.test(body["login"].trim().replace(/^@/, "")) ||
        (body["role"] !== undefined && body["role"] !== "admin" && body["role"] !== "member")
      )
        throw new Error("Enter a GitHub user name and choose admin or member.");
      await createWorkspaceInvite(store, {
        id: workspaceId(options.now),
        workspaceId: principal.workspaceId,
        actorId: principal.userId,
        githubLogin: body["login"].trim().replace(/^@/, ""),
        role: (body["role"] ?? "member") as WorkspaceRole,
        now: options.now,
      });
    } else {
      if (
        !record(body) ||
        Object.keys(body).length !== 2 ||
        typeof body["inviteId"] !== "string" ||
        body["revoked"] !== true
      )
        throw new Error("Choose an invite and set revoked to true.");
      await revokeWorkspaceInvite(store, {
        workspaceId: principal.workspaceId,
        actorId: principal.userId,
        inviteId: body["inviteId"],
        now: options.now,
      });
    }
    return reply({ ok: true });
  } catch (error) {
    journalCaught(error, "invites.handleWorkspaceInvites", null);
    return reply(
      { error: error instanceof Error ? error.message : "The invite could not be changed." },
      400,
    );
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
