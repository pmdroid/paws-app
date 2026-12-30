import { send } from "../http-contract";
import { restartContracts } from "./http-contracts";
import {
  auditWorkspaceAccessSteps,
  listWorkItemsByStatesSteps,
  liveInstancesSteps,
  ownerGoneSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
} from "../db";
import { journal } from "../journal";
import { localRequest, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { askAllToRestartSteps } from "./ask";

export type RestartState = {
  /* Why: Null when this admin may restart Paws. */
  refusal: string | null;
  /* Why: Every start has a new ID, so the page can tell the new Paws from the old one. */
  instance: string;
  live: string[];
  working: number;
};

const NOT_HERE = "This Paws can't restart itself. Stop it where it runs and start it again.";
const MANY_WORKSPACES =
  "This Paws has more than one workspace, so no single workspace can restart it.";

export async function handleRestart(
  request: Request,
  options: {
    store: Db;
    instanceId: string;
    mayRestart: (actor: { workspaceId: string; userId: string }) => Promise<boolean>;
    restart?: () => void;
    principal: WorkspacePrincipal;
    csrfToken: string;
    trustedOrigin?: string;
    now?: () => number;
  },
): Promise<Response> {
  const { store, instanceId, restart, principal } = options;
  const { workspaceId, userId } = principal;
  const contract = request.method === "GET" ? restartContracts.read : restartContracts.restart;
  const denied = (error = "Workspace access denied.") => send(contract, 403, { error });
  if (!localRequest(request, options.trustedOrigin)) return denied();
  const member = await store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
  if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role))
    return denied("Only an admin can restart Paws.");
  const now = options.now?.() ?? Date.now();
  const refusal = !restart
    ? NOT_HERE
    : (await options.mayRestart({ workspaceId, userId }))
      ? null
      : MANY_WORKSPACES;
  const state = await store.run(function* (q) {
    const gone = yield* ownerGoneSteps(q, instanceId, now);
    const live = (yield* liveInstancesSteps(q, now)).map(({ id }) => id);
    return {
      refusal,
      instance: instanceId,
      live: live.filter((id) => !gone(id)),
      working: (yield* listWorkItemsByStatesSteps(q, ["running", "verifying"])).length,
    } satisfies RestartState;
  });
  if (request.method === "GET") return send(contract, 200, state);
  if (request.method !== "POST") return send(contract, 405, { error: "Method not allowed." });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
  if (!restart || refusal !== null) return send(contract, 409, { error: refusal ?? NOT_HERE });
  await store.transaction(function* (q) {
    yield* askAllToRestartSteps(q, now);
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId,
      action: "paws.restart",
      subject: instanceId,
      now,
    });
  });
  journal("Paws restarts: an admin asked for it in the dashboard.");
  // Why: The answer leaves before the server closes.
  setTimeout(restart, 100);
  return send(contract, 202, state);
}
