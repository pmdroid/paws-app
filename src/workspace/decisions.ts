import { journalCaught } from "../journal";
import { changeDecision, decisionAnswers, listDecisions } from "../decisions";
import { type WorkspaceSession, type Db } from "../db";
import { ContractBodyError, ContractResponseError, readBody, send } from "../http-contract";
import { workspaceContracts as routes } from "./http-contracts";
import { JsonBodyError } from "../webhook-body";
import { requestWorkspaceSession, validWorkspaceCsrf, type WorkspacePrincipal } from "./session";

export async function handleDecisions(
  request: Request,
  options: {
    store: Db;
    principal: WorkspacePrincipal;
    session: WorkspaceSession;
    origin: string;
    clientId: string;
    now: () => number;
  },
): Promise<Response | null> {
  if (new URL(request.url).pathname !== "/api/workspaces/decisions") return null;
  const actor = { ...options.principal, clientId: options.clientId };
  if (request.method === "GET")
    return send(routes.decisions, 200, {
      decisions: await listDecisions(
        options.store,
        actor,
        new URL(request.url).searchParams.get("search")?.slice(0, 1000),
      ),
      answers: await decisionAnswers(options.store, actor),
    });
  if (request.method !== "POST")
    return Response.json(
      { error: "Use GET or POST." },
      { status: 405, headers: { "cache-control": "no-store" } },
    );
  if (
    request.headers.get("origin") !== options.origin ||
    !validWorkspaceCsrf(request, options.session)
  )
    return send(routes.decide, 403, { error: "CSRF token required." });
  try {
    const value = await readBody(routes.decide, request, 16 * 1024);
    const current = await requestWorkspaceSession(options.store, request, options.now());
    if (
      !current ||
      current.principal.workspaceId !== actor.workspaceId ||
      current.principal.userId !== actor.userId
    )
      return send(routes.decide, 401, { error: "Sign in again before saving a decision." });
    const id = await changeDecision(options.store, actor, value, options.now());
    return send(routes.decide, 200, { id });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "decisions.handleDecisions.readWorkspaceJson", null);
    let message = error instanceof Error ? error.message : "The decision could not be saved.";
    if (error instanceof ContractBodyError && error.issues.length)
      message = error.issues.some((issue) => !issue.path.length)
        ? "Choose a confirmed answer or an existing decision."
        : "Invalid decision fields.";
    if (error instanceof JsonBodyError)
      message =
        error.reason === "type"
          ? "Expected JSON"
          : error.reason === "missing"
            ? "Missing body"
            : "Request too large";
    return send(routes.decide, 400, { error: message });
  }
}
