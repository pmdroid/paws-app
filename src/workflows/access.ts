import {
  followUpAccessibleSteps,
  workflowTeamsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Q,
  type Steps,
} from "../db";
import { canStartWork } from "../workspace";
import { DECISION } from "./definition";
import type { Run } from "./runner";

/* Security: Only a decision that a person really made can approve something, whatever else gave a value in its form. */
export const decidersOf = ({ definition, steps }: Run, from: readonly string[]) =>
  from.map((id) => {
    const row = steps[id];
    const by = (row?.gives as { by?: unknown } | undefined)?.by;
    const real = definition.steps[id]?.use === DECISION && row?.state === "done";
    return real && row.by && row.by === by ? row.by : null;
  });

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

/* Security: A flow for issues that belongs to no team is for everybody who may start work here and may see that issue. */
function* seesItemSteps(q: Q, run: Run, userId: string): Steps<boolean> {
  if (run.team !== null || run.itemId === null) return false;
  const { workspaceId } = run;
  if (!canStartWork(yield* workspaceMemberSteps(q, workspaceId, userId)).allowed) return false;
  return yield* followUpAccessibleSteps(q, run.itemId, { workspaceId, userId });
}

export function* personRefusalSteps(q: Q, run: Run, userId: string): Steps<string | null> {
  const teams = yield* teamsOfSteps(q, run.workspaceId, userId);
  const allowed = teams === null || (run.team !== null && teams.includes(run.team));
  if (!allowed && !(yield* seesItemSteps(q, run, userId)))
    return run.team === null && run.itemId !== null
      ? "Only people who may see this issue and start work can do this."
      : "Only the people of this team and admins can do this.";
  return yield* runRefusalSteps(q, run);
}
