import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Q } from "./db";
import { claimSettingSteps, readSettingSteps, updateSettingSteps } from "./settings";
import { auditWorkspaceAccessSteps, workspaceMemberUsable } from "./workspace";

const key = (id: string) => "workspace-implementer:" + id;
const profile = z.strictObject({
  agent: z.string().min(1).max(64),
  model: z.string().nullable(),
  effort: z.string().optional(),
});
const choice = z.strictObject({ version: z.number().int().positive(), profile });

export function* preserveAgentChoicesSteps(q: Q, current: z.infer<typeof profile>, now: number) {
  // Invariant: Only workspaces present at the upgrade inherit the previous deployment default.
  if (!(yield* claimSettingSteps(q, "agent-choices-migrated", "1", now))) return;
  const saved = JSON.stringify(choice.parse({ version: 1, profile: current }));
  const w = q.t.workspace;
  const rows = yield* q.all(q.orm.select({ id: w.id }).from(w).orderBy(w.id));
  for (const { id } of rows) yield* claimSettingSteps(q, key(id), saved, now);
}

export function* workspaceAgentChoiceSteps(q: Q, workspaceId: string) {
  const agents = q.workspaceAgents?.(workspaceId) ?? [];
  const raw = yield* readSettingSteps(q, key(workspaceId));
  const stored = raw === null ? null : choice.parse(JSON.parse(raw));
  const saved = stored?.profile;
  const selected = saved ?? (agents.length === 1 ? { agent: agents[0]!.id, model: null } : null);
  const provider = agents.find((a) => a.id === selected?.agent);
  const reason = provider
    ? null
    : saved
      ? `Agent not installed: ${saved.agent}`
      : agents.length
        ? "Ask a workspace admin to choose a coding agent"
        : "Add a coding agent";
  const revision = JSON.stringify([
    stored?.version ?? 0,
    agents.map(({ id, version }) => [id, version]),
  ]);
  return { agents, selected, reason, revision, version: stored?.version ?? 0 };
}

export const ChooseAgent = z.strictObject({ agent: z.string(), revision: z.string() });

export function* chooseWorkspaceAgentSteps(
  q: Q,
  who: { workspaceId: string; userId: string },
  input: z.infer<typeof ChooseAgent>,
  now: number,
) {
  const { workspaceId, userId } = who;
  const { workspace: w, workspaceMember: m } = q.t;
  // Invariant: Serialize first writes too, when the workspace has no saved choice to lock.
  const workspace = yield* q.one(
    q.orm.select({ id: w.id }).from(w).where(eq(w.id, workspaceId)).for("update"),
  );
  const member = yield* q.one(
    q.orm
      .select({ role: m.role, active: m.active, revokedAt: m.revokedAt })
      .from(m)
      .where(and(eq(m.workspaceId, workspaceId), eq(m.userId, userId)))
      .for("update"),
  );
  if (!workspace || !workspaceMemberUsable(member) || member.role !== "admin") return 403;
  const current = yield* workspaceAgentChoiceSteps(q, workspaceId);
  if (input.revision !== current.revision) return 409;
  if (!current.agents.some((a) => a.id === input.agent)) return 400;
  const next =
    current.selected?.agent === input.agent
      ? current.selected
      : { agent: input.agent, model: null };
  yield* updateSettingSteps(
    q,
    key(workspaceId),
    () => JSON.stringify({ version: current.version + 1, profile: next }),
    now,
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "choose_agent",
    subject: input.agent,
    now,
  });
  return 200;
}
