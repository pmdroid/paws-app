import { and, asc, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export type LinearProjectTeams = {
  workspaceId: string;
  projectId: string;
  teamIds: readonly string[];
  now: number;
};

export function* linearProjectTeamsSteps(
  q: Q,
  workspaceId: string,
  projectId: string,
): Steps<string[]> {
  const table = q.t.linearProjectTeam;
  const rows = yield* q.all(
    q.orm
      .select({ teamId: table.teamId })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.projectId, projectId)))
      .orderBy(asc(table.teamId)),
  );
  return rows.map((row) => row.teamId);
}
