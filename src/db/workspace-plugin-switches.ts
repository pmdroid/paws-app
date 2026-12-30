import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Q } from "./db";
import { endExtensionEventsSteps } from "./extension-events";
import { issueSourceInstallSteps } from "./issue-sources";
import { readSettingsByPrefixSteps, readSettingSteps, updateSettingSteps } from "./settings";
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
      /^(?:language|model-catalog|issue-provider|agent-provider|agent-tool|event-source|secrets-provider|inference-provider|extension):[a-z0-9][a-z0-9-]*$/,
    ),
  enabled: z.boolean(),
  expectedRevision: z.number().int().nonnegative(),
});

export const PluginChanges = z.strictObject({
  id: z.string().regex(/^extension:[a-z0-9][a-z0-9-]*$/),
  changes: z.boolean(),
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

type Switches = z.infer<typeof saved>;
type Admin = { workspaceId: string; userId: string };

/* Invariant: One admin at a time. Whoever saves over a newer revision gets a conflict. */
function* editableSwitchesSteps(q: Q, { workspaceId, userId }: Admin, expectedRevision: number) {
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
  return expectedRevision === current.revision
    ? { status: 200, current }
    : { status: 409, error: "Settings changed. Reload before saving again." };
}

function* saveSwitchesSteps(
  q: Q,
  { workspaceId, userId }: Admin,
  edited: Switches,
  subject: string,
  now: number,
) {
  const next = { ...edited, revision: edited.revision + 1 };
  yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(next), now);
  yield* auditWorkspaceAccessSteps(q, {
    ...{ workspaceId, userId, action: "settings.plugins", subject, now },
  });
  return { status: 200, ...next };
}

const having = (ids: readonly string[], id: string, has: boolean) =>
  [...new Set([...ids.filter((other) => other !== id), ...(has ? [id] : [])])].sort();

export function* setWorkspacePluginSwitchSteps(
  q: Q,
  who: Admin,
  { id, enabled, expectedRevision }: z.infer<typeof PluginSwitch>,
  now: number,
) {
  const { workspaceId } = who;
  const { current, ...refused } = yield* editableSwitchesSteps(q, who, expectedRevision);
  if (!current) return refused;
  const [kind, name] = id.split(":") as [string, string];
  if (!enabled) {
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
  const edited = { ...current, off: having(current.off, id, !enabled) };
  return yield* saveSwitchesSteps(q, who, edited, (enabled ? "Enabled " : "Disabled ") + id, now);
}

export function* setPluginChangesSteps(
  q: Q,
  who: Admin,
  { id, changes, expectedRevision }: z.infer<typeof PluginChanges>,
  now: number,
) {
  const { current, ...refused } = yield* editableSwitchesSteps(q, who, expectedRevision);
  if (!current) return refused;
  const edited = { ...current, changes: having(current.changes, id, changes) };
  const did = changes ? "Allowed changes by " : "Stopped changes by ";
  return yield* saveSwitchesSteps(q, who, edited, did + id, now);
}

/* Security: A plugin that is installed again starts without the permission. */
export function* forgetPluginChangesSteps(q: Q, id: string, now: number) {
  for (const setting of (yield* readSettingsByPrefixSteps(q, PREFIX)).keys()) {
    const workspaceId = setting.slice(PREFIX.length);
    yield* lockWorkspacePluginSwitchesSteps(q, workspaceId);
    const { changes, ...current } = yield* workspacePluginSwitchesSteps(q, workspaceId);
    if (!changes.includes(id)) continue;
    const next = {
      ...current,
      changes: having(changes, id, false),
      revision: current.revision + 1,
    };
    yield* updateSettingSteps(q, setting, () => JSON.stringify(next), now);
  }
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
