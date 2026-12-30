import {
  searchControlSteps,
  setSessionHiddenSteps,
  getWorkItemSteps,
  itemVisibleWith,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type WorkspaceSession,
} from "../db";
import { validWorkspaceCsrf } from "../workspace";
import { readBody, send } from "../http-contract";
import { visibilityContract as contract } from "./http-contracts";

type Access = {
  principal: { workspaceId: string; userId: string };
  session: WorkspaceSession;
  origin: string;
  sessionIds: readonly string[];
};

export async function sessionVisibility(store: Db, request: Request, access: Access | undefined) {
  if (!access) return send(contract, 401, { error: "Sign in to Paws." });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (
    request.headers.get("origin") !== access.origin ||
    !validWorkspaceCsrf(request, access.session)
  )
    return send(contract, 403, { error: "A valid CSRF token is required." });
  const input = await readBody(contract, request, 4096).catch(() => null);
  if (!input) return send(contract, 400, { error: "Send the work and its search visibility." });
  const { workspaceId, userId } = access.principal;
  return store.transaction(function* (q) {
    if (!workspaceMemberUsable(yield* workspaceMemberSteps(q, workspaceId, userId)))
      return send(contract, 403, { error: "Only active members can change search visibility." });
    const item = yield* getWorkItemSteps(q, input.itemId, true);
    if (!item || !itemVisibleWith(item, access.sessionIds))
      return send(contract, 404, { error: "Issue not found." });
    const control = yield* searchControlSteps(q, item.id, access.principal);
    if (!control)
      return send(contract, 403, {
        error: "Only the starter or an admin can change search visibility.",
      });
    if (control.hidden !== input.hidden)
      yield* setSessionHiddenSteps(q, control, input.hidden, userId, Date.now());
    return send(contract, 200, { hidden: input.hidden });
  });
}
