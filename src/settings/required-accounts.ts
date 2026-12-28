import { readInstallationAgents } from "../config";
import {
  RequiredAccountsChange,
  requiredAccountsViewSteps,
  type AccountRequirements,
  type Db,
} from "../db";
import { SUPPORTED_AGENTS } from "../core";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const REQUIRED_ACCOUNTS_PATH = "/api/settings/required-accounts";

export async function handleRequiredAccountsRequest(
  request: Request,
  options: {
    store: Db;
    home: string;
    installed?: () => readonly string[];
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
  const { profiles } = readInstallationAgents(home);
  const suggested = profiles
    ? [...new Set([profiles.implementer.agent, profiles.reviewer.agent])]
    : SUPPORTED_AGENTS.filter((agent) => options.installed?.().includes(agent));
  const view = await store.transaction((q) =>
    requiredAccountsViewSteps(q, principal, suggested, change),
  );
  return view ? json(view) : denied();
}
