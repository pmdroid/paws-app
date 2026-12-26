import { AGENTS_API_PATH, type InstalledAgent, type InstalledAgentsResponse } from "../agents";
import { journalCaught } from "../journal";
import { esc } from "./format";
import { routeHref } from "./route";
import { settingsChoice } from "./ui/design-markup";

/* Why: Accounts, costs and old runs still name agents that are no longer installed. */
const PAST_NAMES: ReadonlyMap<string, string> = new Map([
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
  // Why: Saved links to a filtered issue list still carry this older name.
  ["Claude Code", "Claude"],
]);

let lastLoaded: readonly InstalledAgent[] = [];

export function agentName(agents: readonly InstalledAgent[], id: string): string {
  return agents.find((agent) => agent.id === id)?.label ?? PAST_NAMES.get(id) ?? id;
}

/* Why: Lists of past work show many agents and have no installed list of their own. */
export const pastAgentName = (id: string): string => agentName(lastLoaded, id);

export function addAgentNotice(admin: boolean): string {
  return `<p class="settings-empty" data-no-agent>No coding agent is installed. ${
    admin
      ? `<a href="${routeHref({ view: "workspace", page: "plugins" })}">Add a coding agent</a>.`
      : "An admin has to add one."
  }</p>`;
}

export const agentsWith = (
  agents: readonly InstalledAgent[] | null | undefined,
  feature: keyof InstalledAgent["supports"],
): string[] => (agents ?? []).filter((agent) => agent.supports[feature]).map(({ id }) => id);

export function agentChoices(
  agents: readonly InstalledAgent[] | null | undefined,
  feature: "skills" | "hooks",
  chosen: readonly string[],
): string {
  const name = feature === "skills" ? "skill" : "hook";
  return `<div role="group" aria-label="Agents">${agentsWith(agents, feature)
    .map((id) =>
      settingsChoice({
        kind: "checkbox",
        name: `${name}-agent`,
        value: id,
        defaultChecked: chosen.includes(id),
        label: agentName(agents ?? [], id),
      }),
    )
    .join("")}</div>`;
}

/* Why: Empty when an installed agent can take the skill or hook, and otherwise says why none can be added. */
export function noAgentFor(
  agents: readonly InstalledAgent[] | null | undefined,
  feature: "skills" | "hooks",
): string {
  if (!agents)
    return `<p class="settings-empty" role="status">The installed agents could not be loaded. Reload to add ${feature}.</p>`;
  if (!agents.length) return addAgentNotice(true);
  return agentsWith(agents, feature).length
    ? ""
    : `<p class="settings-empty" data-no-agent>No installed agent can use ${feature}.</p>`;
}

/* Why: Null when the list cannot be read. A page then keeps its saved choices and never calls them removed. */
export async function loadAgents(engine: string): Promise<InstalledAgentsResponse | null> {
  try {
    const response = await fetch(new URL(AGENTS_API_PATH, engine), { cache: "no-store" });
    if (!response.ok) throw new Error(`The installed agents answered ${response.status}.`);
    const listed = (await response.json()) as InstalledAgentsResponse;
    if (!Array.isArray(listed?.agents)) return null;
    lastLoaded = listed.agents;
    return listed;
  } catch (error) {
    journalCaught(error, "agents.loadAgents", null);
    return null;
  }
}

/* Why: A settings page keeps its data between visits, and an agent may have been added or removed
   since. A form changed while the list loads is not repainted, because that would undo the change. */
export async function refreshAgents(
  engine: string,
  root: EventTarget,
  known: readonly InstalledAgent[] | null | undefined,
  apply: (agents: InstalledAgent[], repaint: boolean) => void | Promise<void>,
): Promise<void> {
  let changed = false;
  const change = () => {
    changed = true;
  };
  for (const name of ["input", "change"]) root.addEventListener(name, change);
  const listed = await loadAgents(engine);
  for (const name of ["input", "change"]) root.removeEventListener(name, change);
  if (listed && JSON.stringify(listed.agents) !== JSON.stringify(known))
    await apply(listed.agents, !changed);
}

export function installedName(agents: readonly InstalledAgent[] | null, id: string): string {
  const missing = agents && !agents.some((agent) => agent.id === id) ? " (not installed)" : "";
  return agentName(agents ?? [], id) + missing;
}

/* Invariant: A saved agent stays selected when it was removed, so saving a form never changes it. */
export function agentOptions(
  agents: readonly InstalledAgent[] | null,
  selected: string,
  feature: keyof InstalledAgent["supports"],
): string {
  const offered = agentsWith(agents, feature);
  const ids = !selected || offered.includes(selected) ? offered : [selected, ...offered];
  return ids
    .map(
      (id) =>
        `<option value="${esc(id)}"${id === selected ? " selected" : ""}>${esc(installedName(agents, id))}</option>`,
    )
    .join("");
}
