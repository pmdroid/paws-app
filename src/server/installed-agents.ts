import { HOOK_AGENTS, SUPPORTED_AGENTS } from "../core";
import type { InstalledAgent, InstalledAgentsResponse } from "../dashboard";
import { SKILL_AGENTS } from "../db";
import { journalCaught } from "../journal";
import type { AgentProvider } from "../plugins";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

/* Security: Every member can read this, so it holds only what a provider declares, never a credential or setting. */
function installedAgentView(provider: AgentProvider): InstalledAgent {
  const id = provider.definition.name;
  const among = (names: readonly string[]) => names.includes(id);
  // Invariant: Paws signs in to an added agent only by its default methods, and never through a browser address.
  const signIns = among(SUPPORTED_AGENTS)
    ? provider.signIns
    : provider.signIns.filter(
        (method) =>
          method.kind !== "browser" && method.id === provider.defaultSignIn[method.billing],
      );
  const models = declaredModels(provider);
  return {
    id,
    label: provider.label,
    signIns: signIns.map((method) => ({
      id: method.id,
      kind: method.kind,
      billing: method.billing,
      ...(method.kind === "api-key" ? { vendor: method.vendor } : {}),
      ...(method.kind === "token" ? { help: method.help } : {}),
      ...(method.kind === "browser" ? { label: method.label, notice: method.notice } : {}),
    })),
    ...(models ? { models } : {}),
    supports: {
      accountRules: among(SUPPORTED_AGENTS),
      sharedKeys: among(SUPPORTED_AGENTS),
      extraUsage: among(SUPPORTED_AGENTS),
      skills: among(SKILL_AGENTS),
      hooks: among(HOOK_AGENTS),
    },
  };
}

function declaredModels(provider: AgentProvider): InstalledAgent["models"] {
  try {
    return provider.models?.().map(({ id, label, efforts }) => ({
      id,
      label,
      efforts: [...efforts],
    }));
  } catch (error) {
    // Why: One plugin whose models fail must not hide the other agents.
    journalCaught(error, "installed-agents.declaredModels", null);
    return undefined;
  }
}

export function handleInstalledAgentsRequest(
  request: Request,
  principal: Pick<WorkspacePrincipal, "role">,
  installed: () => readonly AgentProvider[],
): Response {
  if (request.method !== "GET")
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  const agents = installed()
    .map(installedAgentView)
    .sort((a, b) => a.label.localeCompare(b.label));
  const body: InstalledAgentsResponse = { admin: isWorkspaceAdmin(principal.role), agents };
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}
