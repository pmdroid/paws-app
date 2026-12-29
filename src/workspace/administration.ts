import { ContractResponseError, ContractBodyError, send, readBody } from "../http-contract";
import { HTTP_CONTRACTS, workspaceContracts as routes } from "./http-contracts";
import { isWorkspaceAdmin } from "./eligibility";
import { journalCaught } from "../journal";
import {
  auditWorkspaceAccessSteps,
  changeWorkspaceRole,
  changeWorkspaceRevocation,
  listWorkspaceMemberSummariesSteps,
  listWorkspaceAuditSteps,
  listWorkspaceRepositoriesSteps,
  replaceWorkspaceRepositoriesSteps,
  standaloneTeamId,
  type WorkspaceRole,
  type WorkspaceSession,
  type Db,
} from "../db";
import { validWorkspaceCsrf, type WorkspacePrincipal } from "./session";

export async function handleWorkspaceAdministration(
  request: Request,
  options: {
    store: Db;
    principal: WorkspacePrincipal;
    session: WorkspaceSession;
    origin: string;
    now: number;
    interruptItem?: (itemId: string) => Promise<void>;
    onMemberRevoked?: () => Promise<void>;
  },
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (
    path !== "/api/workspaces/members" &&
    path !== "/api/workspaces/repositories" &&
    path !== "/api/workspaces/audit"
  )
    return null;
  const contract = HTTP_CONTRACTS.find(
    (route) => route.path === path && route.method === request.method,
  );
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
    if (contract) return send(contract, 403, { error: message });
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
      return send(routes.audit, 400, { error: "Invalid audit cursor." });
    return send(
      routes.audit,
      200,
      await store.run((q) => listWorkspaceAuditSteps(q, workspaceId, before)),
    );
  }
  if (request.method === "GET")
    return path.endsWith("/members")
      ? send(routes.members, 200, {
          members: await store.run((q) => listWorkspaceMemberSummariesSteps(q, workspaceId)),
        })
      : send(routes.repositories, 200, {
          repositories: await store.run((q) => listWorkspaceRepositoriesSteps(q, workspaceId)),
        });
  if (request.method !== "PUT")
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  if (
    request.headers.get("origin") !== options.origin ||
    !validWorkspaceCsrf(request, options.session)
  )
    return deny("CSRF token required.");
  let body: unknown;
  try {
    body = contract
      ? await readBody(routes.replace, request, 16 * 1024)
      : await readWorkspaceJson(request);
  } catch (caughtError1) {
    journalCaught(
      caughtError1,
      "administration.handleWorkspaceAdministration.readWorkspaceJson",
      null,
    );
    const issue = caughtError1 instanceof ContractBodyError ? caughtError1.issues[0] : undefined;
    if (contract) {
      let error = "Expected a JSON body of at most 16 KiB.";
      if (issue) {
        if (!issue.path.length && issue.code === "invalid_type")
          error = "Invalid workspace settings.";
        else error = issue.path.length > 1 ? "Choose a repository." : "Choose repositories.";
      }
      return send(contract, 400, { error });
    }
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
      if (typeof body["revoked"] === "boolean") {
        const stopped = await changeWorkspaceRevocation(store, {
          workspaceId: principal.workspaceId,
          actorId: principal.userId,
          userId,
          revoked: body["revoked"],
          now: options.now,
        });
        if (body["revoked"])
          void Promise.resolve()
            .then(() => options.onMemberRevoked?.())
            .catch((error) => journalCaught(error, "administration.revoke.disconnect", null));
        for (const itemId of stopped)
          void Promise.resolve()
            .then(() => options.interruptItem?.(itemId))
            .catch((error) => journalCaught(error, "administration.revoke.interruptItem", itemId));
        return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
      }
      await changeWorkspaceRole(options.store, {
        workspaceId: principal.workspaceId,
        actorId: principal.userId,
        userId,
        role: body["role"] as WorkspaceRole,
        now: options.now,
      });
    } else {
      const entries = body["repositories"] as { repository: string }[];
      const repositories = entries.map(({ repository }) => ({
        repository: repository.toLowerCase(),
        teamId: standaloneTeamId(workspaceId),
      }));
      const replacement = {
        workspaceId,
        actorId: principal.userId,
        repositories,
        now: options.now,
      };
      await store.transaction((q) => replaceWorkspaceRepositoriesSteps(q, replacement));
    }
    if (contract) return send(contract, 200, { ok: true });
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "administration.handleWorkspaceAdministration.endsWith", null);
    const bodyError = {
      error: error instanceof Error ? error.message : "Workspace settings could not be changed.",
    };
    if (contract) return send(contract, 400, bodyError);
    return Response.json(bodyError, { status: 400, headers: { "cache-control": "no-store" } });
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
