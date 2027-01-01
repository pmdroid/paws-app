import {
  followUpAccessibleSteps,
  followUpsAccessibleSteps,
  workflowRunHeadsSteps,
  workflowTeamsSteps,
  waitingWorkflowRunsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Q,
  type StatusRunHead,
  type Steps,
  type WorkflowRunFilter,
  type WorkflowRunLine,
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

type Used = Pick<StatusRunHead, "team" | "itemId" | "repositories" | "repository">;
type Team = Readonly<{ name: string; people: readonly string[]; repositories: readonly string[] }>;
function refusalOf({ team: name, itemId, repositories, repository }: Used, teams: readonly Team[]) {
  if (name === null) return null;
  const team = teams.find((one) => one.name === name);
  if (!team) return `Paws has no team ${name} any more. An admin can add it.`;
  const used = [...repositories, ...(itemId !== null && repository ? [repository] : [])];
  const extra = used.find((one) => !team.repositories.includes(one));
  return extra ? `The team ${name} may not use ${extra}. An admin can allow it.` : null;
}

/* Security: Asked before each step and each press, so a change to a team counts at once. */
export function* runRefusalSteps(q: Q, run: Run): Steps<string | null> {
  const { team, itemId, definition } = run;
  if (team === null) return null;
  const { repository = null } = run.input as { repository?: string };
  return refusalOf(
    { team, itemId, repositories: definition.repositories, repository },
    yield* workflowTeamsSteps(q, run.workspaceId),
  );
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
function* seesItemSteps(
  q: Q,
  run: Pick<Run, "workspaceId" | "team" | "itemId">,
  userId: string,
): Steps<boolean> {
  if (run.team !== null || run.itemId === null) return false;
  const { workspaceId } = run;
  if (!canStartWork(yield* workspaceMemberSteps(q, workspaceId, userId)).allowed) return false;
  return yield* followUpAccessibleSteps(q, run.itemId, { workspaceId, userId });
}

/* Security: The one rule for who sees a run. The list, the count, the page and each press go by the same query. */
export function* seesRunSteps(
  q: Q,
  run: Pick<Run, "workspaceId" | "id" | "team" | "itemId">,
  userId: string,
): Steps<boolean> {
  const { workspaceId, id } = run;
  const teams = yield* teamsOfSteps(q, workspaceId, userId);
  if (yield* seesItemSteps(q, run, userId)) return true;
  return (yield* workflowRunHeadsSteps(q, { workspaceId, teams, id, limit: 1 })).length > 0;
}

/* Security: `seesRunSteps` and `personRefusalSteps` for many runs at once. A run that isn't in the answer is not for this person.
 * Otherwise it says why nobody can press its buttons now, or why this person can't. */
export type RunSight = Readonly<{ stopped: string | null; presses: boolean }>;
export function* runsSeenSteps(
  q: Q,
  runs: readonly StatusRunHead[],
  userId: string,
): Steps<Map<string, RunSight>> {
  const seen = new Map<string, RunSight>();
  for (const [workspaceId, rows] of Map.groupBy(runs, (run) => run.workspaceId)) {
    const member = yield* workspaceMemberSteps(q, workspaceId, userId);
    const teams = yield* workflowTeamsSteps(q, workspaceId);
    const usable = member !== null && workspaceMemberUsable(member);
    const { allowed } = canStartWork(member);
    const ofIssues = rows.flatMap(({ team, itemId }) => (team === null && itemId ? [itemId] : []));
    const issues =
      allowed && ofIssues.length
        ? yield* followUpsAccessibleSteps(q, [...new Set(ofIssues)], { workspaceId, userId })
        : new Set<string>();
    for (const run of rows) {
      const inTeam = teams.some(
        ({ name, people }) => name === run.team && people.includes(userId),
      );
      const sees =
        (usable && (member.role === "admin" || inTeam)) ||
        (run.team === null && run.itemId !== null && issues.has(run.itemId));
      if (!sees) continue;
      const stopped = refusalOf(run, teams);
      seen.set(run.id, { stopped, presses: allowed && stopped === null });
    }
  }
  return seen;
}

type Asked = Omit<WorkflowRunFilter, "teams" | "issues">;

/* Invariant: As many as asked for while there are more, so a page that hides issues still leads to the next one. */
export function* seenRunsSteps(q: Q, userId: string, asked: Asked): Steps<WorkflowRunLine[]> {
  const teams = yield* teamsOfSteps(q, asked.workspaceId, userId);
  if (teams === null) return yield* workflowRunHeadsSteps(q, { ...asked, teams });
  const seen: WorkflowRunLine[] = [];
  for (let after = asked.after; ;) {
    const page = yield* workflowRunHeadsSteps(q, {
      ...{ ...asked, teams, issues: true },
      ...(after ? { after } : {}),
    });
    for (const line of page) {
      if (line.team !== null || (yield* seesItemSteps(q, line, userId))) seen.push(line);
      if (seen.length === asked.limit) return seen;
    }
    after = page.at(-1);
    if (!after || page.length < asked.limit) return seen;
  }
}

const COUNTED_AT_ONCE = 100;
export function* waitingForSteps(q: Q, workspaceId: string, userId: string): Steps<number> {
  const teams = yield* teamsOfSteps(q, workspaceId, userId);
  if (teams === null) return yield* waitingWorkflowRunsSteps(q, { workspaceId, teams });
  let found = 0;
  for (let after: WorkflowRunLine | undefined; ;) {
    const page: WorkflowRunLine[] = yield* workflowRunHeadsSteps(q, {
      ...{ workspaceId, teams, issues: true, limit: COUNTED_AT_ONCE },
      ...(after ? { after } : {}),
    });
    /* Why: What waits comes first in this order, so the first one that doesn't is the end. */
    for (const line of page) {
      if (!line.waits) return found;
      if (line.team !== null || (yield* seesItemSteps(q, line, userId))) found += 1;
    }
    after = page.at(-1);
    if (page.length < COUNTED_AT_ONCE) return found;
  }
}

export function* personRefusalSteps(q: Q, run: Run, userId: string): Steps<string | null> {
  if (!(yield* seesRunSteps(q, run, userId)))
    return run.team === null && run.itemId !== null
      ? "Only people who may see this issue and start work can do this."
      : "Only the people of this team and admins can do this.";
  const may = canStartWork(yield* workspaceMemberSteps(q, run.workspaceId, userId));
  return may.allowed ? yield* runRefusalSteps(q, run) : may.reason;
}

/* Security: A person may send work only where the file or its team allows it. An issue may also stay where it is. */
export function* repositoriesSteps(q: Q, run: Run): Steps<readonly string[]> {
  let { repositories } = run.definition;
  if (!repositories.length && run.team !== null)
    repositories =
      (yield* workflowTeamsSteps(q, run.workspaceId)).find(({ name }) => name === run.team)
        ?.repositories ?? [];
  const { repository } = run.input as { repository?: string };
  return run.itemId === null || !repository || repositories.includes(repository)
    ? repositories
    : [repository, ...repositories];
}

/* Security: What a person approves can name a repository. Null when this run may use it. */
export function* repositoryRefusalSteps(q: Q, run: Run, value: unknown): Steps<string | null> {
  const { repository } = (value ?? {}) as { repository?: unknown };
  if (typeof repository !== "string" || !repository) return null;
  return (yield* repositoriesSteps(q, run)).includes(repository)
    ? null
    : `This workflow may not use ${repository}.`;
}
