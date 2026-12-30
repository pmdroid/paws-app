import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Q } from "./db";
import { endExtensionEventsSteps } from "./extension-events";
import { issueSourceInstallSteps } from "./issue-sources";
import { readSettingSteps, updateSettingSteps } from "./settings";
import { auditWorkspaceAccessSteps, workspaceMemberUsable } from "./workspace";

const PREFIX = "workspace-plugins-off:";
const key = (workspaceId: string) => PREFIX + workspaceId;
const saved = z.strictObject({
  revision: z.number().int().nonnegative(),
  off: z.array(z.string()),
  /* Security: The plugins whose tools may change something here. Empty until an admin adds one. */
  changes: z.array(z.string()).default([]),
});
export const PluginSwitch = z.strictObject({
  id: z
    .string()
    .regex(
      /^(?:issue-provider|agent-provider|agent-tool|event-source|secrets-provider|inference-provider|extension):[a-z0-9][a-z0-9-]*$/,
    ),
  enabled: z.boolean(),
  expectedRevision: z.number().int().nonnegative(),
});

export function* workspacePluginSwitchesSteps(q: Q, workspaceId: string) {
  const value = yield* readSettingSteps(q, key(workspaceId));
  return value === null
    ? { revision: 0, off: [] as string[], changes: [] as string[] }
    : saved.parse(JSON.parse(value));
}

export function* workspacePluginOffSteps(q: Q, workspaceId: string, id: string) {
  return (yield* workspacePluginSwitchesSteps(q, workspaceId)).off.includes(id);
}

export function* lockWorkspacePluginSwitchesSteps(q: Q, workspaceId: string) {
  const w = q.t.workspace;
  return yield* q.one(
    q.orm.select({ id: w.id }).from(w).where(eq(w.id, workspaceId)).for("update"),
  );
}

export function* setWorkspacePluginSwitchSteps(
  q: Q,
  who: { workspaceId: string; userId: string },
  input: z.infer<typeof PluginSwitch>,
  now: number,
) {
  const { workspaceId, userId } = who;
  const { workspaceMember: m } = q.t;
  const workspace = yield* lockWorkspacePluginSwitchesSteps(q, workspaceId);
  const member = yield* q.one(
    q.orm
      .select({ role: m.role, active: m.active, revokedAt: m.revokedAt })
      .from(m)
      .where(and(eq(m.workspaceId, workspaceId), eq(m.userId, userId)))
      .for("update"),
  );
  if (!workspace || !workspaceMemberUsable(member) || member.role !== "admin")
    return { status: 403, error: "Workspace access denied." };
  const current = yield* workspacePluginSwitchesSteps(q, workspaceId);
  if (input.expectedRevision !== current.revision)
    return { status: 409, error: "Settings changed. Reload before saving again." };
  const [kind, name] = input.id.split(":") as [string, string];
  if (!input.enabled) {
    const install =
      kind === "issue-provider" && (yield* issueSourceInstallSteps(q, workspaceId, name, true));
    if (install && install.state !== "disconnected")
      return { status: 409, error: "Disconnect " + name + " before turning it off." };
    if (kind === "extension")
      yield* endExtensionEventsSteps(
        q,
        { plugin: name, workspaceId },
        "The plugin was turned off.",
      );
  }
  const off = new Set(current.off);
  if (input.enabled) off.delete(input.id);
  else off.add(input.id);
  const next = { ...current, revision: current.revision + 1, off: [...off].sort() };
  yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(next), now);
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "settings.plugins",
    subject: (input.enabled ? "Enabled " : "Disabled ") + input.id,
    now,
  });
  return { status: 200, ...next };
}

/* Why: The workspace whose switches a setting holds, or null for any other setting. */
export const workspaceOfPluginSwitches = (settingKey: string) =>
  settingKey.startsWith(PREFIX) ? settingKey.slice(PREFIX.length) : null;

/* Invariant: A plugin that was off stays off under its new ID. The revision rises, so a page that still shows the old ID can't save over it. */
export function* renameWorkspacePluginSwitchSteps(
  q: Q,
  workspaceId: string,
  { from, to }: { from: string; to: string },
  now: number,
) {
  yield* lockWorkspacePluginSwitchesSteps(q, workspaceId);
  const { revision, off, changes } = yield* workspacePluginSwitchesSteps(q, workspaceId);
  if (!off.includes(from)) return;
  const next = {
    revision: revision + 1,
    off: off.map((id) => (id === from ? to : id)).sort(),
    changes,
  };
  yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(next), now);
}

/* Invariant: A waiting item's existing pin keeps its prior agent availability. A disabled
 * agent at first selection remains blocked until an admin enables it again. */
export function* itemWorkspaceAgentOffSteps(
  q: Q,
  itemId: string,
  workspaceId: string,
  agent: string,
) {
  const raw = yield* readSettingSteps(q, "item-implementer:" + itemId);
  const id = "agent-provider:" + agent;
  const off = yield* workspacePluginOffSteps(q, workspaceId, id);
  if (!off || !raw) return off;
  const pin = JSON.parse(raw) as { workspaceId: string; offAtPin?: string[] };
  return pin.workspaceId !== workspaceId || (pin.offAtPin ?? []).includes(id);
}
