import { loadSettings, readAgentSettings } from "../config";
import {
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
    home: string;
    csrfToken: string;
    principal: { workspaceId: string; userId: string; role: string };
    trustedOrigin?: string;
  },
) {
  const { store, home, principal } = options;
  const denied = () => json({ error: "Workspace administration is required." }, 403);
  if (!isWorkspaceAdmin(principal.role) || !localRequest(request, options.trustedOrigin))
    return denied();
  let change: AccountRequirements | undefined;
  if (request.method === "PUT") {
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
    const parsed = RequiredAccountsChange.safeParse(await readJson(request).catch(() => null));
    if (!parsed.success) return json({ error: "Invalid account requirements." }, 400);
    change = parsed.data.requirements;
  } else if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const { implementer, reviewer } = readAgentSettings(loadSettings(home)).defaults;
  const suggested = [...new Set([implementer.agent, reviewer.agent])];
  const view = await store.transaction((q) =>
    requiredAccountsViewSteps(q, principal, suggested, change),
  );
  return view ? json(view) : denied();
}
