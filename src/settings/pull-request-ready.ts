import { readBody, send } from "../http-contract";
import { readySettingsSteps, type Db } from "../db";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { localRequest, sameToken } from "./handler";
import { resourceContracts as routes } from "./resources";

export async function handlePullReady(
  request: Request,
  store: Db,
  principal: WorkspacePrincipal,
  csrf: string,
  origin?: string,
) {
  const op = request.method === "PUT" ? routes.savePullReady : routes.pullReady;
  const denied = () => send(op, 403, { error: "Access denied." });
  if (!localRequest(request, origin)) return denied();
  if (request.method === "GET")
    return send(op, 200, await store.run((q) => readySettingsSteps(q, principal)));
  if (request.method !== "PUT") return send(op, 405, { error: "Method not allowed." });
  if (!sameToken(request.headers.get("x-paws-csrf"), csrf)) return denied();
  const data = await readBody(routes.savePullReady, request, 4096).catch(() => null);
  if (!data || (data.workspace && !data.choice))
    return send(op, 400, { error: "Choose a setting and enter 1 to 120 minutes." });
  if (data.workspace && !isWorkspaceAdmin(principal.role)) return denied();
  return send(op, 200, await store.transaction((q) => readySettingsSteps(q, principal, data)));
}
