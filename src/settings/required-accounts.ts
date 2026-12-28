import {
  ownAgent,
  readRequiredAccountsSteps,
  RequiredAccountsChange,
  requiredAccountsViewSteps,
  type AccountRequirements,
  type Db,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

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
  const denied = () => json({ error: "Workspace administration is required." }, 403);
  if (!isWorkspaceAdmin(principal.role) || !localRequest(request, options.trustedOrigin))
    return denied();
  let change: AccountRequirements | undefined;
  if (request.method === "PUT") {
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
    const parsed = RequiredAccountsChange.safeParse(await readJson(request).catch(() => null));
    const invalid = () => json({ error: "Invalid account requirements." }, 400);
    if (!parsed.success) return invalid();
    change = parsed.data.requirements;
    const saved = await store.run((q) => readRequiredAccountsSteps(q, principal.workspaceId));
    // Invariant: The saved requirement of an agent that was removed stays until an admin clears it.
    const known = (agent: string) => ownAgent(store, agent) || Object.hasOwn(saved, agent);
    if (!Object.keys(change).every(known)) return invalid();
  } else if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const suggested = (options.installed?.() ?? []).filter((agent) => ownAgent(store, agent));
  const view = await store.transaction((q) =>
    requiredAccountsViewSteps(q, principal, suggested, change),
  );
  return view ? json(view) : denied();
}
