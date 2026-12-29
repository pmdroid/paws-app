import { send } from "../http-contract";
import { integrationContracts } from "./integration";
import {
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  listWorkspaceRepositoriesSteps,
  workspaceMemberSteps,
  type Q,
  type Steps,
  type WorkspaceSession,
  type Db,
} from "../db";
import { isWorkspaceAdmin } from "./eligibility";
import { journalCaught } from "../journal";
import { validWorkspaceCsrf, type WorkspacePrincipal } from "./session";

export async function handleWorkspaceGitHubIntegration(
  request: Request,
  options: {
    store: Db;
    principal: WorkspacePrincipal;
    session: WorkspaceSession;
    origin: string;
    now: () => number;
    check: (repository: string, signal: AbortSignal) => Promise<boolean>;
  },
): Promise<Response | null> {
  if (new URL(request.url).pathname !== "/api/workspaces/github-integration") return null;
  const contract =
    request.method === "GET" ? integrationContracts.read : integrationContracts.verify;
  const principal = options.principal;
  const { store } = options;
  function* permittedSteps(q: Q) {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    return workspaceMemberUsable(member) && isWorkspaceAdmin(member.role);
  }
  const auditSteps = (q: Q, action: string) =>
    auditWorkspaceAccessSteps(q, {
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      action,
      subject: "github-integration",
      now: options.now(),
    });
  function* denySteps(q: Q) {
    yield* auditSteps(q, "access.denied");
    return send(contract, 403, {
      error: "Workspace administration and a valid CSRF token are required.",
    });
  }
  const deny = () => store.run(denySteps);
  if (!(await store.run(permittedSteps))) return deny();
  if (!["GET", "POST"].includes(request.method))
    return send(contract, 405, { error: "Use GET or POST." });
  const repositories = await store.run((q) =>
    listWorkspaceRepositoriesSteps(q, principal.workspaceId),
  );
  if (request.method === "GET")
    return send(contract, 200, {
      authority: "github-app-installation",
      repositories,
      recovery: "POST /api/workspaces/github-integration",
    });
  function* authorizedSteps(q: Q) {
    return (
      (yield* permittedSteps(q)) &&
      request.headers.get("origin") === options.origin &&
      validWorkspaceCsrf(request, options.session)
    );
  }
  if (!(await store.run(authorizedSteps))) return deny();
  const snapshot = JSON.stringify(repositories);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
  let ready = repositories.length > 0;
  try {
    for (const repository of new Set(repositories.map((entry) => entry.repository))) {
      if (!(await options.check(repository, signal))) ready = false;
    }
  } catch (caughtError1) {
    journalCaught(caughtError1, "github-integration.handleWorkspaceGitHubIntegration.map", null);
    ready = false;
  }
  return await store.transaction(function* (q): Steps<Response> {
    if (
      !(yield* authorizedSteps(q)) ||
      JSON.stringify(yield* listWorkspaceRepositoriesSteps(q, principal.workspaceId)) !== snapshot
    )
      return yield* denySteps(q);
    if (!ready || signal.aborted) {
      yield* auditSteps(q, "github.integration.unavailable");
      return send(contract, 409, {
        error:
          "Restore the configured GitHub App installation and approved repository permissions, then retry.",
      });
    }
    yield* auditSteps(q, "github.integration.revalidated");
    return send(contract, 200, { ok: true });
  });
}
