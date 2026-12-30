import type { AgentHookEvent, AgentHooks, InstalledAgentHook } from "./agent-runner-api";

/* Why: Closeout's Stop hook first, then each workspace hook in its own group. A workspace hook
 * only ever adds a group, so it cannot remove or take the place of Closeout's.
 */
export function mergeHooks(
  closeout: Record<string, unknown> | null,
  workspace: readonly InstalledAgentHook[],
  command: (hook: InstalledAgentHook) => Record<string, unknown>,
): AgentHooks {
  const merged: Partial<Record<AgentHookEvent["name"], AgentHooks["Stop"] & {}>> = closeout
    ? { Stop: [{ hooks: [closeout] }] }
    : {};
  for (const hook of workspace) {
    const groups = (merged[hook.event.name] ??= []);
    groups.push({
      ...(hook.event.matcher ? { matcher: hook.event.matcher } : {}),
      hooks: [{ type: "command", ...command(hook), timeout: hook.timeout }],
    });
  }
  return merged;
}
