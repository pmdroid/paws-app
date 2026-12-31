import type {
  WorkflowPress,
  WorkflowPressResponse,
  WorkflowRunLine,
  WorkflowRunPage,
  WorkflowRunsResponse,
} from "../dashboard";
import {
  emitJobReady,
  lockWorkflowRunSteps,
  waitingWorkflowRunsSteps,
  workflowRunHeadsSteps,
  workspaceMemberSteps,
  type Q,
  type Steps,
  type WorkflowRunLine as StoredLine,
} from "../db";
import { canStartWork } from "../workspace";
import { personRefusalSteps, seesRunSteps, teamsOfSteps } from "./access";
import type { Definition } from "./definition";
import {
  askedOf,
  contractOf,
  lineOf,
  pageSteps,
  repositoriesSteps,
  sightSteps,
  type PeopleOptions,
  type Viewer,
} from "./run-page";
import {
  again,
  close,
  decide,
  DECISION,
  machine,
  personSteps,
  retry,
  write,
  type Run,
  type With,
} from "./runner";
import { emptyLists, filledIn, formOf, thingId } from "./shown";

const AT_ONCE = 50;

export type RunsAsked = Readonly<{
  team?: string | undefined;
  workflow?: string | undefined;
  state?: WorkflowRunLine["state"] | undefined;
  after?: Pick<StoredLine, "id" | "waits"> | undefined;
}>;

type How = Parameters<typeof personSteps>[4];
/* Invariant: A string is why Paws can't do it. */
function* howSteps(
  q: Q,
  context: With,
  { userId, keys }: Viewer,
  run: Run,
  own: PeopleOptions["own"],
  press: WorkflowPress,
): Steps<How | string> {
  if (press.do === "stop") return close;
  if (!Object.hasOwn(run.definition.steps, press.step)) return "This step isn't in the workflow.";
  const { kit } = context;
  const { step } = press;
  const contract = contractOf(kit, run, step);
  const repositories = yield* repositoriesSteps(q, run);
  const elsewhere = ({ repository }: Readonly<Record<string, unknown>>) =>
    repository && !repositories.includes(repository as string)
      ? "This workflow may not use this repository."
      : null;
  switch (press.do) {
    case "machine":
      return machine(step, userId, press.go);
    case "retry":
      return retry(context, step, userId);
    case "again":
      return again(context, step, userId, press.hint?.trim() || undefined);
    case "write":
    case "it-worked": {
      if (!contract) return "The plugin of this step isn't installed.";
      const gives = filledIn(formOf(contract, {}, repositories), press.value, emptyLists(contract));
      const no = elsewhere(gives);
      if (no) return no;
      return press.do === "write"
        ? write(context, step, userId, gives)
        : retry(context, step, userId, { gives });
    }
    case "press": {
      if (run.definition.steps[step]!.use !== DECISION) return "There is nothing to decide here.";
      if (run.steps[step]!.state !== "asking") return "Somebody already decided this.";
      const { form, notes, show } = askedOf(kit, run, step, repositories);
      const { choice, belongsTo } = press;
      const value =
        form && press.value
          ? filledIn(form, press.value, show as Readonly<Record<string, unknown>>)
          : show;
      const no = form && press.value ? elsewhere(value as Readonly<Record<string, unknown>>) : null;
      if (no) return no;
      if (belongsTo === undefined) return decide(context, step, userId, { choice, value });
      const { sight } = yield* sightSteps(q, own, run, keys);
      const chosen = notes
        .flatMap(({ things }, place) =>
          things.map((thing, index) => ({ id: thingId(String(place), index), thing })),
        )
        .find(({ id }) => id === belongsTo)?.thing;
      if (!chosen || (chosen.work && !sight.work.has(chosen.work)))
        return "What you chose isn't in the notes any more.";
      return decide(context, step, userId, { choice, value, belongsTo: chosen });
    }
  }
}

export function createPeople(options: PeopleOptions) {
  const { store, own, contextOf } = options;
  const read = async (viewer: Viewer, runId: string): Promise<WorkflowRunPage | null> => {
    const context = await contextOf(viewer.workspaceId);
    return store.run((q) => pageSteps(q, options, context, viewer, runId));
  };

  return {
    read,
    async list({ workspaceId, userId }: Viewer, asked: RunsAsked): Promise<WorkflowRunsResponse> {
      const { team, workflow, state, after: last } = asked;
      return store.run(function* (q) {
        const teams = yield* teamsOfSteps(q, workspaceId, userId);
        const may = canStartWork(yield* workspaceMemberSteps(q, workspaceId, userId)).allowed;
        const lines = yield* workflowRunHeadsSteps(q, {
          ...{ workspaceId, teams, limit: AT_ONCE + 1 },
          ...(team ? { team } : {}),
          ...(workflow ? { workflow } : {}),
          ...(state ? { state } : {}),
          ...(last ? { after: last } : {}),
        });
        const shown = lines.slice(0, AT_ONCE);
        const end = lines.length > AT_ONCE ? shown.at(-1) : undefined;
        return {
          runs: shown.map((line) => lineOf(line, may)),
          next: end ? `${end.waits ? 1 : 0}.${end.id}` : null,
        };
      });
    },
    async waiting({ workspaceId, userId }: Viewer): Promise<number> {
      return store.run(function* (q) {
        if (!canStartWork(yield* workspaceMemberSteps(q, workspaceId, userId)).allowed) return 0;
        const teams = yield* teamsOfSteps(q, workspaceId, userId);
        return yield* waitingWorkflowRunsSteps(q, { workspaceId, teams });
      });
    },
    /* Invariant: Null when there is no such run for this person. */
    async press(
      viewer: Viewer,
      runId: string,
      press: WorkflowPress,
    ): Promise<WorkflowPressResponse | null> {
      const { workspaceId, userId } = viewer;
      const context = await contextOf(workspaceId);
      const did = await store.transaction(function* (q) {
        const run = yield* lockWorkflowRunSteps<Definition>(q, runId);
        if (run?.workspaceId !== workspaceId || !(yield* seesRunSteps(q, run, userId))) return null;
        if (run.revision !== press.seen) return { kind: "changed" as const };
        const refusal = (tx: Q, held: Run) => personRefusalSteps(tx, held, userId);
        const no = yield* refusal(q, run);
        if (no) return { kind: "refused" as const, reason: no };
        const how = yield* howSteps(q, context, viewer, run, own, press);
        if (typeof how === "string") return { kind: "refused" as const, reason: how };
        const who = { workspaceId, runId, by: userId, seen: press.seen };
        return yield* personSteps(q, context, who, refusal, how);
      });
      if (!did || did.kind === "refused") return did;
      if (did.kind === "saved") emitJobReady(store);
      const page = await read(viewer, runId);
      return page && { kind: did.kind, page };
    },
  };
}
export type People = ReturnType<typeof createPeople>;
