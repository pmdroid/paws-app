import { isWorkspaceAdmin } from "./eligibility";
import { journalCaught } from "../journal";
import {
  auditWorkspaceAccessSteps,
  changeWorkspaceRole,
  changeWorkspaceRevocation,
  getWorkspaceSteps,
  listWorkspaceMemberSummariesSteps,
  listWorkspaceAuditSteps,
  listWorkspaceRepositoriesSteps,
  replaceWorkspaceRepositoriesSteps,
  standaloneTeamId,
  workspaceMemberSteps,
  type WorkspaceRole,
  type WorkspaceSession,
  type Db,
} from "../db";
import type { LinearMembershipReads } from "../linear";
import { validWorkspaceCsrf, type WorkspacePrincipal } from "./session";

export async function handleWorkspaceAdministration(
  request: Request,
  options: {
    store: Db;
    principal: WorkspacePrincipal;
    session: WorkspaceSession;
    origin: string;
    now: number;
    /** Absent when Paws runs without Linear and people sign in with GitHub. */
    memberships?: LinearMembershipReads;
    interruptItem?: (itemId: string) => Promise<void>;
    onMemberRevoked?: () => Promise<void>;
    verifyTeam?: (id: string, signal: AbortSignal) => Promise<boolean>;
  },
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (
    path !== "/api/workspaces/members" &&
    path !== "/api/workspaces/repositories" &&
    path !== "/api/workspaces/audit"
  )
    return null;
  const principal = options.principal;
  const { store } = options;
  const workspaceId = principal.workspaceId;
  const deny = async (message: string) => {
    const audit = {
      workspaceId,
      userId: principal.userId,
      action: "access.denied",
      subject: path,
      now: options.now,
    };
    await store.run((q) => auditWorkspaceAccessSteps(q, audit));
    return Response.json(
      { error: message },
      { status: 403, headers: { "cache-control": "no-store" } },
    );
  };
  if (!isWorkspaceAdmin(principal.role)) return deny("Workspace administration is required.");
  if (path === "/api/workspaces/audit") {
    if (request.method !== "GET")
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    const cursor = new URL(request.url).searchParams.get("before");
    const before = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
    if (
      (cursor !== null && !/^[1-9][0-9]*$/.test(cursor)) ||
      !Number.isSafeInteger(before) ||
      before < 1
    )
      return Response.json({ error: "Invalid audit cursor." }, { status: 400 });
    return Response.json(await store.run((q) => listWorkspaceAuditSteps(q, workspaceId, before)), {
      headers: { "cache-control": "no-store" },
    });
  }
  if (request.method === "GET")
    return Response.json(
      path.endsWith("/members")
        ? { members: await store.run((q) => listWorkspaceMemberSummariesSteps(q, workspaceId)) }
        : { repositories: await store.run((q) => listWorkspaceRepositoriesSteps(q, workspaceId)) },
      { headers: { "cache-control": "no-store" } },
    );
  if (request.method !== "PUT")
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  if (
    request.headers.get("origin") !== options.origin ||
    !validWorkspaceCsrf(request, options.session)
  )
    return deny("CSRF token required.");
  let body: unknown;
  try {
    body = await readWorkspaceJson(request);
  } catch (caughtError1) {
    journalCaught(
      caughtError1,
      "administration.handleWorkspaceAdministration.readWorkspaceJson",
      null,
    );
    return Response.json({ error: "Expected a JSON body of at most 16 KiB." }, { status: 400 });
  }
  if (!record(body))
    return Response.json({ error: "Invalid workspace settings." }, { status: 400 });
  try {
    if (path.endsWith("/members")) {
      if (
        Object.keys(body).length !== 2 ||
        typeof body["userId"] !== "string" ||
        !(
          typeof body["revoked"] === "boolean" ||
          (typeof body["role"] === "string" && ["admin", "member"].includes(body["role"]))
        )
      )
        throw new Error(
          "revoked" in body
            ? "Choose a workspace member and set revoked to true or false."
            : "Choose a workspace member and role.",
        );
      const userId = body["userId"];
      const member = await store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
      const workspace = await store.run((q) => getWorkspaceSteps(q, workspaceId));
      if (member === null || workspace === null) throw new Error("Choose a workspace member.");
      if (typeof body["revoked"] === "boolean") {
        const stopped = await changeWorkspaceRevocation(store, {
          workspaceId: principal.workspaceId,
          actorId: principal.userId,
          userId: member.userId,
          revoked: body["revoked"],
          now: options.now,
        });
        if (body["revoked"])
          void Promise.resolve()
            .then(() => options.onMemberRevoked?.())
            .catch((error) => journalCaught(error, "administration.revoke.disconnect", null));
        // The durable stop is already committed. Interrupt the attached execution as well.
        for (const itemId of stopped)
          void Promise.resolve()
            .then(() => options.interruptItem?.(itemId))
            .catch((error) => journalCaught(error, "administration.revoke.interruptItem", itemId));
        return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
      }
      // A member who joined by invite has no Linear account to check. The admin's choice stands.
      let verified;
      if (member.linearUserId !== null) {
        if (workspace.organizationId === null || options.memberships === undefined)
          throw new Error("Linear membership could not be verified.");
        verified = await options.memberships.member(
          workspace.organizationId,
          member.linearUserId,
          AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
        );
        if (
          verified.organizationId !== workspace.organizationId ||
          verified.userId !== member.linearUserId
        )
          throw new Error("Linear membership could not be verified.");
      }
      await changeWorkspaceRole(options.store, {
        workspaceId: principal.workspaceId,
        actorId: principal.userId,
        userId: body["userId"],
        role: body["role"] as WorkspaceRole,
        now: options.now,
        verified,
      });
    } else {
      if (
        Object.keys(body).length !== 1 ||
        !Array.isArray(body["repositories"]) ||
        body["repositories"].length > 100
      )
        throw new Error("Choose repositories and their Linear teams.");
      const repositories: { repository: string; teamId: string }[] = [];
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
      const workspace = await store.run((q) => getWorkspaceSteps(q, workspaceId));
      if (workspace === null) throw new Error("Workspace no longer exists.");
      for (const entry of body["repositories"]) {
        if (workspace.organizationId === null) {
          // Without Linear every invited member works on every connected repository, so each
          // repository belongs to the workspace's one team.
          if (
            !record(entry) ||
            Object.keys(entry).some((key) => key !== "repository" && key !== "teamId") ||
            typeof entry["repository"] !== "string" ||
            !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry["repository"])
          )
            throw new Error("Choose a repository.");
          repositories.push({
            repository: entry["repository"].toLowerCase(),
            teamId: standaloneTeamId(workspaceId),
          });
          continue;
        }
        if (
          !record(entry) ||
          Object.keys(entry).length !== 2 ||
          typeof entry["repository"] !== "string" ||
          !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry["repository"]) ||
          typeof entry["teamId"] !== "string" ||
          entry["teamId"].trim() === "" ||
          entry["teamId"].length > 200
        )
          throw new Error("Choose a repository and its Linear team.");
        if (
          options.verifyTeam === undefined ||
          !(await options.verifyTeam(entry["teamId"], signal))
        )
          throw new Error("The Linear team could not be verified.");
        repositories.push({
          repository: entry["repository"].toLowerCase(),
          teamId: entry["teamId"],
        });
      }
      const current = await store.run((q) => getWorkspaceSteps(q, workspaceId));
      if (current === null) throw new Error("Workspace no longer exists.");
      const replacement = {
        workspaceId,
        actorId: principal.userId,
        repositories,
        now: options.now,
      };
      await store.transaction((q) => replaceWorkspaceRepositoriesSteps(q, replacement));
    }
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    journalCaught(error, "administration.handleWorkspaceAdministration.endsWith", null);
    return Response.json(
      {
        error: error instanceof Error ? error.message : "Workspace settings could not be changed.",
      },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
}

export async function readWorkspaceJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw new Error("Expected JSON");
  const reader = request.body?.getReader();
  if (reader === undefined) throw new Error("Missing body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      length += result.value.byteLength;
      if (length > 16 * 1024) {
        await reader.cancel();
        throw new Error("Request too large");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
