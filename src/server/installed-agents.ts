import type { InstalledAgent, InstalledAgentsResponse } from "../dashboard";
import { send } from "../http-contract";
import { agentsContract } from "./http-contracts";
import { journalCaught } from "../journal";
import { isOwnAgent, type AgentProvider, type AgentWithSignIns } from "../plugins";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

/* Security: Every member can read this, so it holds only what a provider declares, never a credential or setting. */
function installedAgentView(provider: AgentWithSignIns): InstalledAgent {
  const id = provider.definition.name;
  const own = isOwnAgent(id);
  const models = declaredModels(provider);
  return {
    id,
    label: provider.label,
    signIns: provider.signIns.map((method) => ({
      id: method.id,
      provider: method.provider,
      kind: method.kind,
      label: method.label,
      description: method.description,
      link: { label: method.link.label, url: method.link.url },
      ...(method.kind === "browser" ? { notice: method.notice } : {}),
    })),
    ...(models ? { models } : {}),
    supports: {
      accountRules: own,
      extraUsage: own,
      skills: provider.skills,
      hooks: provider.hooks,
      review: provider.review !== null,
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
  installed: () => readonly AgentWithSignIns[],
): Response {
  if (request.method !== "GET") return send(agentsContract, 405, { error: "Method not allowed" });
  const agents = installed()
    .map(installedAgentView)
    .sort((a, b) => a.label.localeCompare(b.label));
  const body: InstalledAgentsResponse = { admin: isWorkspaceAdmin(principal.role), agents };
  return send(agentsContract, 200, body);
}
