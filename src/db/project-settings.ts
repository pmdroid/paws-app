import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Q } from "./db";
import { issueSourceInstallSteps } from "./issue-sources";
import { readSettingSteps, updateSettingSteps, readSettingsByPrefixSteps } from "./settings";
import { SESSION_DONE } from "./tracker-session";
import { auditWorkspaceAccessSteps } from "./workspace";
import { workspaceMemberNamesSteps } from "./workspace-auth";
import { storedWorkspaceModeSteps } from "./workspace-mode";
import { workspacePluginOffSteps } from "./workspace-plugin-switches";
import { PROJECT_TRACKER, projectTables, webhookProjectOptionsSteps } from "./workspace-webhooks";

const prefix = "workspace.project-controls:";
const key = (workspaceId: string) => prefix + workspaceId;
const limit = z.int().positive().max(1000).nullable();
const timingSchema = z.discriminatedUnion("sessionDone", [
  z.strictObject({
    sessionDone: z.literal("settled"),
    sessionQuietMinutes: z.int().min(1).max(120),
  }),
  z.strictObject({ sessionDone: z.enum([SESSION_DONE[0], SESSION_DONE[1]]) }),
]);
export const ProjectOverride = z.strictObject({
  runningLimit: limit,
  timing: timingSchema.nullable(),
});
const revision = z.int().nonnegative();
const saved = z.strictObject({
  revision,
  ceiling: limit,
  overrides: z.record(z.string(), ProjectOverride),
});
export const ProjectEdit = z.union([
  z.strictObject({ revision, ceiling: limit }),
  z.strictObject({ revision, projectId: z.string().min(1).max(128), override: ProjectOverride }),
]);

export function* connectedProjectTrackerSteps(q: Q, workspaceId: string, lock = false) {
  if (q.trackerLabels && !q.trackerLabels.has(PROJECT_TRACKER)) return false;
  if ((yield* storedWorkspaceModeSteps(q)) === "local") return false;
  const install = yield* issueSourceInstallSteps(q, workspaceId, PROJECT_TRACKER, lock);
  return (
    install?.state === "connected" &&
    !(yield* workspacePluginOffSteps(q, workspaceId, "issue-provider:" + PROJECT_TRACKER))
  );
}
function decode(raw: string | null): z.infer<typeof saved> {
  return raw === null
    ? { revision: 0, ceiling: null, overrides: {} }
    : saved.parse(JSON.parse(raw));
}
export function* projectControlsSteps(q: Q, workspaceId: string) {
  return decode(yield* readSettingSteps(q, key(workspaceId)));
}
export function* projectTimingSteps(q: Q, workspaceId: string, projectId: string) {
  const controls = yield* projectControlsSteps(q, workspaceId);
  const timing = controls.overrides[projectId]?.timing;
  return timing && (yield* connectedProjectTrackerSteps(q, workspaceId)) ? timing : null;
}
export function* projectDirectorySteps(q: Q, workspaceId: string) {
  const { team, workspace, session, workItem, organization } = projectTables(q);
  const known = yield* webhookProjectOptionsSteps(q, workspaceId);
  const { workspaceRepository: repo, workItemScheduling: scheduling } = q.t;
  const teams = yield* q.all(
    q.orm
      .select({ projectId: team.projectId, teamId: team.teamId, repository: repo.repository })
      .from(team)
      .leftJoin(repo, and(eq(repo.teamId, team.teamId), eq(repo.workspaceId, team.workspaceId)))
      .where(eq(team.workspaceId, workspaceId))
      .orderBy(asc(team.teamId), asc(repo.repository)),
  );
  const leads = yield* q.all(
    q.orm
      .selectDistinctOn([workItem.projectId], {
        projectId: workItem.projectId,
        id: scheduling.projectLeadId,
      })
      .from(workItem)
      .innerJoin(scheduling, eq(scheduling.itemId, workItem.id))
      .innerJoin(session, eq(workItem.sessionKey, session.sessionId))
      .innerJoin(workspace, eq(organization, session.organizationId))
      .where(and(eq(workspace.id, workspaceId), isNotNull(workItem.projectId)))
      .orderBy(workItem.projectId, desc(workItem.createdAt), workItem.id),
  );
  const people = yield* workspaceMemberNamesSteps(q, workspaceId);
  return known.map((project) => {
    const links = teams.filter((link) => link.projectId === project.id);
    const lead = leads.find((row) => row.projectId === project.id)?.id;
    return {
      ...project,
      teams: [...new Set(links.map((link) => link.teamId))],
      lead: lead ? (people.find((p) => p.id === lead || p.trackerId === lead)?.name ?? lead) : null,
      repositories: [...new Set(links.flatMap((link) => link.repository ?? []))],
    };
  });
}

export function* changeProjectControlsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  edit: z.infer<typeof ProjectEdit>,
) {
  // Invariant: The caller holds the workspace and installation rows for the full revision check and write.
  const record = yield* projectControlsSteps(q, workspaceId);
  if (record.revision !== edit.revision) return "stale";
  if ("ceiling" in edit) {
    if (
      edit.ceiling !== null &&
      Object.values(record.overrides).some(
        (row) => row.runningLimit !== null && row.runningLimit > edit.ceiling!,
      )
    )
      return "ceiling";
    record.ceiling = edit.ceiling;
  } else {
    const projects = yield* webhookProjectOptionsSteps(q, workspaceId);
    if (!projects.some((p) => p.id === edit.projectId)) return "unknown";
    const { runningLimit, timing } = edit.override;
    if (runningLimit !== null && record.ceiling !== null && runningLimit > record.ceiling)
      return "ceiling";
    if (timing === null && runningLimit === null) delete record.overrides[edit.projectId];
    else record.overrides[edit.projectId] = edit.override;
  }
  record.revision++;
  const now = Date.now();
  yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(record), now);
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "settings.project-controls",
    subject: JSON.stringify(edit),
    now,
  });
  return "ok";
}
export type ProjectCapacity = { key: string; limit: number };
export function* projectCapacitiesSteps(q: Q, ids: string[]) {
  const result = new Map<string, ProjectCapacity>();
  if (!ids.length) return result;
  const settings = yield* readSettingsByPrefixSteps(q, prefix);
  if (!settings.size) return result;
  const enabled = new Map<string, z.infer<typeof saved>>();
  for (const [name, value] of settings) {
    const workspaceId = name.slice(prefix.length);
    if (yield* connectedProjectTrackerSteps(q, workspaceId))
      enabled.set(workspaceId, decode(value));
  }
  if (!enabled.size) return result;
  const { workspace, session, workItem: i, organization } = projectTables(q);
  const start = q.t.workStart;
  const rows = yield* q.all(
    q.orm
      .select({
        id: i.id,
        projectId: i.projectId,
        workspaceId: sql<
          string | null
        >`case when ${session.sessionId} is null then ${start.workspaceId} else ${workspace.id} end`,
      })
      .from(i)
      .leftJoin(session, eq(session.sessionId, i.sessionKey))
      .leftJoin(workspace, eq(organization, session.organizationId))
      .leftJoin(start, eq(start.itemId, i.id))
      .where(and(inArray(i.id, ids), isNotNull(i.projectId), eq(i.issueProvider, PROJECT_TRACKER))),
  );
  for (const row of rows) {
    if (!row.projectId || !row.workspaceId) continue;
    const entry = enabled.get(row.workspaceId);
    const cap = entry?.overrides[row.projectId]?.runningLimit ?? entry?.ceiling;
    if (cap)
      result.set(row.id, { key: JSON.stringify([row.workspaceId, row.projectId]), limit: cap });
  }
  return result;
}
