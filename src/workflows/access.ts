import {
  workflowRunHeadsSteps,
  workflowTeamsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Q,
  type Steps,
} from "../db";
import { canStartWork } from "../workspace";
import type { Run } from "./runner";

/* Security: Asked before each step and each press, so a change to a team counts at once. */
export function* runRefusalSteps(q: Q, run: Run): Steps<string | null> {
  if (run.team === null) return null;
  const team = (yield* workflowTeamsSteps(q, run.workspaceId)).find(
    ({ name }) => name === run.team,
  );
  if (!team) return `Paws has no team ${run.team} any more. An admin can add it.`;
  const extra = run.definition.repositories.find((one) => !team.repositories.includes(one));
  return extra ? `The team ${run.team} may not use ${extra}. An admin can allow it.` : null;
}

/* Security: The teams whose runs this person may see, or null for an admin, who sees all. */
export function* teamsOfSteps(q: Q, workspaceId: string, userId: string): Steps<string[] | null> {
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!member || !workspaceMemberUsable(member)) return [];
  if (member.role === "admin") return null;
  return (yield* workflowTeamsSteps(q, workspaceId))
    .filter(({ people }) => people.includes(userId))
    .map(({ name }) => name);
}

/* Security: The one rule for who sees a run. The list, the count, the page and each press go by the same query. */
export function* seesRunSteps(
  q: Q,
  { workspaceId, id }: Pick<Run, "workspaceId" | "id">,
  userId: string,
): Steps<boolean> {
  const teams = yield* teamsOfSteps(q, workspaceId, userId);
  return (yield* workflowRunHeadsSteps(q, { workspaceId, teams, id, limit: 1 })).length > 0;
}

export function* personRefusalSteps(q: Q, run: Run, userId: string): Steps<string | null> {
  if (!(yield* seesRunSteps(q, run, userId)))
    return "Only the people of this team and admins can do this.";
  const may = canStartWork(yield* workspaceMemberSteps(q, run.workspaceId, userId));
  return may.allowed ? yield* runRefusalSteps(q, run) : may.reason;
}
