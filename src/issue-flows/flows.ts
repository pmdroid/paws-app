import { createHash } from "node:crypto";
import { parse } from "yaml";
import { findFile } from "../configuration";
import { storable } from "../core";
import {
  addWorkflowRunSteps,
  endWorkflowRunSteps,
  getWorkItemSteps,
  issueScopeSteps,
  lockNewestWorkflowRunSteps,
  lockOpenFlowSteps,
  openFlowSteps,
  saveWorkflowRunSteps,
  wakeRunSteps,
  workflowFilesSteps,
  workflowSourceSteps,
  workflowTeamsSteps,
  workIssueSteps,
  workItemParentSteps,
  workStartSteps,
  type Q,
  type Steps,
  type WorkflowFileRow,
  type WorkflowRunRow,
  type WorkItemRecord,
  type WorkStartRecord,
} from "../db";
import { pickProblemsSteps } from "../helper-models";
import { assertRunMove, assertStepMove } from "./moves";
import { DEFAULT, elsewhere, pickFlow, type Picked } from "./pick";
import { blockOf, ISSUE, SHIPPED, SHIPPED_FLOW, type FlowShape } from "./shape";

export type IssueRun = WorkflowRunRow<FlowShape>;
type Saved = Readonly<{
  item: Pick<WorkItemRecord, "id" | "title" | "brief" | "issue">;
  start: Pick<WorkStartRecord, "workspaceId" | "repository">;
}>;
export type Chosen = Readonly<{
  id: string;
  team: string | null;
  definition: FlowShape;
  commit: string | null;
  why: Extract<Picked, { kind: "flow" }>["why"];
}>;

/* Invariant: What `work@1` can hold. The agent gets the whole text from the work itself. */
export const MOST_TEXT = 17_000;

/* Invariant: `content` names exactly the text and the repository that somebody approves. */
export function issueWork({ item, start }: Saved) {
  const { description = "", acceptanceCriteria = null } = item.brief?.issue ?? {};
  const text = [
    description,
    ...(acceptanceCriteria ? [`Acceptance criteria:\n${acceptanceCriteria}`] : []),
  ].join("\n\n");
  const { title } = item;
  const repository = start.repository ?? "";
  const link = item.issue?.url;
  return {
    work: { title, text: storable(text, MOST_TEXT), repository, ...(link ? { link } : {}) },
    content: createHash("sha256")
      .update(JSON.stringify([title, text, repository]))
      .digest("hex"),
  };
}

/* Invariant: The agent has not begun, so the text can still change and a person can still say no. */
export function waitsForFlow({ definition, steps }: IssueRun): boolean {
  const { implement } = blockOf(definition)!;
  return ["open", "ready", "failed"].includes(steps[implement]!.state);
}

/* Why: A file that was never right may stand for a yes that the team wants, so work that would have taken it must not
 * silently take another flow. */
function doorsOf({ definition, text, workflow }: WorkflowFileRow): Pick<FlowShape, "trigger"> {
  if (definition !== null) return definition as FlowShape;
  const byDefault = workflow.split("/").at(-1) === DEFAULT;
  let read: unknown;
  try {
    read = parse(text);
  } catch {
    // Why: Nobody can tell which label this file wants. The Workflows page shows what is wrong with it.
    return { trigger: byDefault ? [{ use: ISSUE, with: {} }] : [] };
  }
  const { trigger } = (read ?? {}) as { trigger?: unknown };
  const named = (Array.isArray(trigger) ? trigger : []) as ({
    use?: unknown;
    with?: { label?: unknown; from?: unknown } | null;
  } | null)[];
  const fromOf = (one: (typeof named)[number]) =>
    typeof one?.with?.from === "string" ? { from: one.with.from } : {};
  if (byDefault) {
    const doors = named.filter((one) => one?.use === ISSUE);
    return {
      trigger: (doors.length ? doors : [null]).map((one) => ({ use: ISSUE, with: fromOf(one) })),
    };
  }
  return {
    trigger: named.flatMap((one) =>
      one?.use === ISSUE && typeof one.with?.label === "string"
        ? [{ use: ISSUE, with: { label: one.with.label, ...fromOf(one) } }]
        : [],
    ),
  };
}

function* chooseSteps(q: Q, { item, start }: Saved): Steps<Chosen | { refused: string }> {
  const { workspaceId, repository } = start;
  const shipped = { id: SHIPPED, team: null, definition: SHIPPED_FLOW, commit: null } as const;
  const source = yield* workflowSourceSteps(q, workspaceId);
  if (!source) return { ...shipped, why: "shipped" };
  if (source.commit === null)
    return {
      refused: `Paws could not read the workflows of ${source.repository} yet. ${source.problem ?? "Start the work again in a few minutes."}`,
    };
  const rows = yield* workflowFilesSteps(q, workspaceId);
  const byName = new Map(
    (yield* workflowTeamsSteps(q, workspaceId)).map((team) => [team.name, team]),
  );
  const teams = Object.fromEntries(byName);
  const scope = yield* issueScopeSteps(q, item.id);
  const picked = pickFlow(
    rows.flatMap((row) => {
      const team = row.team === null ? null : byName.get(row.team);
      if (team === undefined) return [];
      const repositories = team?.repositories ?? null;
      return [{ id: row.workflow, team: row.team, repositories, definition: doorsOf(row) }];
    }),
    {
      repository,
      labels: scope.labels,
      team: scope.team ?? undefined,
      project: scope.project ?? undefined,
    },
  );
  if (picked.kind === "refused") return { refused: picked.reason };
  const row = rows.find(({ workflow }) => workflow === picked.id);
  if (!row) return { ...shipped, why: picked.why };
  const value = row.definition as FlowShape | null;
  const good = value && { value, version: row.goodObject! };
  const taken = { id: row.workflow, team: row.team, problem: row.problem, good };
  const found = findFile("workflows", [taken], teams, row.workflow);
  if (found.kind === "none") return { refused: found.reason };
  const { id, team } = found.file;
  const no = elsewhere(id, value!, repository);
  if (no) return { refused: no };
  /* Why: Otherwise the agent works first, and the flow stops at a step that can't ask its model. */
  const gone = (yield* pickProblemsSteps(q, workspaceId, value!.steps)).filter(
    ({ optional }) => !optional,
  );
  if (gone.length)
    return {
      refused: `The workflow ${id} can't start. ${gone.map(({ text }) => text).join(" ")} Change that and hand the issue over again.`,
    };
  return { id, team, definition: value!, commit: row.commit, why: picked.why };
}

export type Front =
  /* Invariant: Nothing stands before the start: its flow has come to the agent. */
  | { kind: "none" }
  /* Invariant: The work waits for this run already, and no tracker can hand it over again. */
  | { kind: "again"; run: string }
  | { kind: "refused"; message: string }
  /* Invariant: `first` says that the agent is the first step, so the work starts now. */
  | { kind: "take"; flow: Chosen; first: boolean };

const refused = (message: string): Front => ({ kind: "refused", message });

/* Security: The one question in front of every start of work. Called with the lock of the item. Only the run itself can name
 * `flow`, so no button, outside request or second hand-over gets past a yes that the flow asks for. */
export function* flowFrontSteps(
  q: Q,
  saved: Saved,
  flow?: Readonly<{ run: string; content: string }>,
): Steps<Front> {
  const { item } = saved;
  const open = yield* lockOpenFlowSteps<FlowShape>(q, item.id);
  if (flow)
    return open?.id === flow.run && issueWork(saved).content === flow.content
      ? { kind: "none" }
      : refused("The work changed after this step. Its flow has to begin again.");
  if (open) {
    // Why: Work that began in Paws can change while it waits, and then a person starts it here again.
    const begunHere = !item.issue || (yield* workIssueSteps(q, item.id)) !== null;
    return begunHere ? { kind: "again", run: open.id } : refused("This work waits for its flow.");
  }
  const parent = yield* workItemParentSteps(q, item.id);
  if (parent?.state === "proposed" && (yield* openFlowSteps(q, parent.id)))
    return refused("This belongs to work that waits for its flow.");
  const chosen = yield* chooseSteps(q, saved);
  if ("refused" in chosen) return refused(chosen.refused);
  const { when, takes } = chosen.definition.steps[blockOf(chosen.definition)!.implement]!;
  const first = !when && Object.values(takes).every((from) => from === "trigger");
  return { kind: "take", flow: chosen, first };
}

/* Invariant: Called with the lock of the item, which has no open run. `userId` started the work, and pays for it. */
export function* beginFlowSteps(
  q: Q,
  saved: Saved,
  flow: Chosen,
  how: Readonly<{ userId: string; first: boolean }>,
  now: number,
): Steps<string> {
  const { workspaceId } = saved.start;
  const { id: workflow, definition, ...rest } = flow;
  const of = { workspaceId, workflow, subject: `paws:${saved.item.id}` };
  const last = yield* lockNewestWorkflowRunSteps(q, of);
  const { work: input, content } = issueWork(saved);
  const { implement } = blockOf(definition)!;
  const names = Object.keys(definition.steps);
  const steps = {
    ...Object.fromEntries(names.map((name) => [name, { state: "open" as const }])),
    [implement]: { state: how.first ? ("running" as const) : ("open" as const), by: how.userId },
  };
  const run = yield* addWorkflowRunSteps(
    q,
    {
      ...{ ...of, ...rest, definition, input, content },
      ...{ trigger: ISSUE, itemId: saved.item.id, version: (last?.version ?? 0) + 1 },
    },
    steps,
    now,
  );
  if (!run) throw new Error("Another start already gave this work a flow");
  if (!how.first || names.length > 4) yield* wakeRunSteps(q, run.id, "start", now);
  return run.id;
}

/* Invariant: Called with the lock of the item, after its text or repository changed. A yes for the old text no longer counts,
 * so the same flow begins again at the same commit. */
export function* issueChangedSteps(q: Q, itemId: string, now: number): Steps<void> {
  const run = yield* lockOpenFlowSteps<FlowShape>(q, itemId);
  if (!run || !waitsForFlow(run)) return;
  const item = yield* getWorkItemSteps(q, itemId);
  const start = yield* workStartSteps(q, itemId);
  if (!item || !start || issueWork({ item, start }).content === run.content) return;
  assertRunMove(run, "replaced");
  yield* endWorkflowRunSteps(q, run, "replaced", "The work changed.", now);
  const { workflow: id, team, definition, commit } = run;
  const flow = { id, team, definition, commit, why: run.why as Chosen["why"] };
  const userId = run.steps[blockOf(definition)!.implement]!.by!;
  yield* beginFlowSteps(q, { item, start }, flow, { userId, first: false }, now);
}

/* Security: Asked before somebody moves work that waits. Null when its flow may work there, or when it has none. */
export function* flowElsewhereSteps(
  q: Q,
  itemId: string,
  repository: string | null,
): Steps<string | null> {
  const run = yield* lockOpenFlowSteps<FlowShape>(q, itemId);
  if (!run) return null;
  const no = elsewhere(run.workflow, run.definition, repository);
  if (no || run.team === null) return no;
  const team = (yield* workflowTeamsSteps(q, run.workspaceId)).find(
    ({ name }) => name === run.team,
  );
  return team && repository !== null && team.repositories.includes(repository)
    ? null
    : `The workflow ${run.workflow} is only for the repositories of the team ${run.team}.`;
}

/* Why: Work that becomes a sub-issue begins again together with its parent, so what it waited for alone is over. */
export function* leaveFlowSteps(q: Q, itemId: string, now: number): Steps<void> {
  const run = yield* lockOpenFlowSteps<FlowShape>(q, itemId);
  if (!run || !waitsForFlow(run)) return;
  assertRunMove(run, "replaced");
  yield* endWorkflowRunSteps(q, run, "replaced", "It now starts with its parent.", now);
}

/* Why: Starting the work again is the way on when the agent could not start, also for somebody else when the first person
 * lost access. It never answers what the flow asks. Gives the run that the work waits for, or null. */
export function* handedAgainSteps(
  q: Q,
  itemId: string,
  userId: string,
  usable: (q: Q, userId: string) => Steps<boolean>,
  now: number,
): Steps<string | null> {
  const run = yield* lockOpenFlowSteps<FlowShape>(q, itemId);
  if (!run || !waitsForFlow(run)) return null;
  const { implement } = blockOf(run.definition)!;
  const { reason: _reason, ...row } = run.steps[implement]!;
  const by = (yield* usable(q, row.by!)) ? row.by! : userId;
  const state = row.state === "failed" ? "ready" : row.state;
  assertStepMove(run, implement, state);
  const steps = { ...run.steps, [implement]: { ...row, by, state } };
  if (yield* saveWorkflowRunSteps(q, run, { ...run, steps }, now))
    yield* wakeRunSteps(q, run.id, `again:${run.revision}`, now);
  return run.id;
}
