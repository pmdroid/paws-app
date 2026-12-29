import { send, readBody } from "../http-contract";
import { resourceContracts as routes } from "./http-contracts";
import {
  ownAgent,
  readRequiredAccountsSteps,
  requiredAccountsViewSteps,
  type AccountRequirements,
  type Db,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { localRequest, sameToken } from "./handler";

export const REQUIRED_ACCOUNTS_PATH = "/api/settings/required-accounts";

export async function handleRequiredAccountsRequest(
  request: Request,
  options: {
    store: Db;
    installed?: () => readonly string[];
    csrfToken: string;
    principal: { workspaceId: string; userId: string; role: string };
    trustedOrigin?: string;
  },
) {
  const { store, principal } = options;
  const op = request.method === "PUT" ? routes.saveAccounts : routes.accounts;
  const denied = () => send(op, 403, { error: "Workspace administration is required." });
  if (!isWorkspaceAdmin(principal.role) || !localRequest(request, options.trustedOrigin))
    return denied();
  let change: AccountRequirements | undefined;
  if (request.method === "PUT") {
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
    const parsed = await readBody(routes.saveAccounts, request, 128 * 1024).catch(() => null);
    const invalid = () => send(op, 400, { error: "Invalid account requirements." });
    if (!parsed) return invalid();
    change = parsed.requirements;
    const saved = await store.run((q) => readRequiredAccountsSteps(q, principal.workspaceId));
    // Invariant: The saved requirement of an agent that was removed stays until an admin clears it.
    const known = (agent: string) => ownAgent(store, agent) || Object.hasOwn(saved, agent);
    if (!Object.keys(change).every(known)) return invalid();
  } else if (request.method !== "GET") return send(op, 405, { error: "Method not allowed" });
  const suggested = (options.installed?.() ?? []).filter((agent) => ownAgent(store, agent));
  const view = await store.transaction((q) =>
    requiredAccountsViewSteps(q, principal, suggested, change),
  );
  return view ? send(op, 200, view) : denied();
}
