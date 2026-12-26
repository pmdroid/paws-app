import type { InstalledAgent } from "../agents";
import { routeHref } from "./route";

/* Why: Accounts, costs and old runs still name agents that are no longer installed. */
const PAST_NAMES: ReadonlyMap<string, string> = new Map([
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
]);

export function agentName(agents: readonly InstalledAgent[], id: string): string {
  return agents.find((agent) => agent.id === id)?.label ?? PAST_NAMES.get(id) ?? id;
}

export function addAgentNotice(admin: boolean): string {
  return `<p class="settings-empty" data-no-agent>No coding agent is installed. ${
    admin
      ? `<a href="${routeHref({ view: "workspace", page: "plugins" })}">Add a coding agent</a>.`
      : "An admin has to add one."
  }</p>`;
}
