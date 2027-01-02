import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { WorkflowStepState, WorkStep } from "../core";
import type { Q, Steps } from "./db";
import type { ExecutionState } from "./executions";
import { itemDriverFactsSteps, type ItemJob, type ItemQuestion } from "./liveness";
import { listWaitsSteps, type WaitRecord } from "./wait-record";
import { stepPlacesSteps } from "./work-place";

type Working = Readonly<{
  state: ExecutionState;
  createdAt: number;
  /* Invariant: A turn without a command. */
  held: boolean;
}>;

/* Invariant: Everything that carries the work on from the step it is at. */
export type StepLife = Readonly<{
  /* Invariant: Null for work that nobody started, or that is over. */
  step: WorkStep | null;
  state: WorkflowStepState | null;
  /* Invariant: The newest execution of this step, as long as it isn't over. */
  execution: Working | null;
  jobs: readonly ItemJob[];
  waits: readonly WaitRecord[];
  questions: readonly ItemQuestion[];
}>;

/* Invariant: The next turn has no slot yet. */
export const waitsForTurn = ({ step, execution }: StepLife): boolean =>
  step === "implement" && execution?.state === "waiting";

/* Invariant: A turn whose slot is there and whose command isn't says nothing, because only a job or a wait makes that one. */
export const stepLives = ({ execution, jobs, waits, questions }: StepLife): boolean =>
  (!!execution && !(execution.held && execution.state === "working")) ||
  jobs.length + questions.length > 0 ||
  waits.some((wait) => wait.reason !== "item_clock" && wait.detail.pausedAt === undefined);

/* Invariant: The one place that says whether somebody still carries the work on. Several items take the same few queries. */
export function* stepLifeSteps(
  q: Q,
  ids: readonly string[],
  now: number,
): Steps<Map<string, StepLife>> {
  if (!ids.length) return new Map();
  const places = yield* stepPlacesSteps(q, ids);
  const open = yield* openExecutionsSteps(
    q,
    ids,
    [...places.values()].flatMap(({ executionId }) => executionId ?? []),
  );
  const { jobs, questions } = yield* itemDriverFactsSteps(q, ids, now);
  const waits = Map.groupBy(yield* listWaitsSteps(q, ids), (row) => row.itemId);
  return new Map<string, StepLife>(
    ids.map((id) => {
      const { step = null, state = null, executionId = null } = places.get(id) ?? {};
      const ofStep = open.filter((row) =>
        row.itemId === null
          ? row.id === executionId
          : row.itemId === id && (row.purpose === "implement" ? "implement" : "closeout") === step,
      );
      const execution = ofStep.find((row) => row.id === executionId) ?? ofStep[0] ?? null;
      return [
        id,
        {
          ...{ step, state, execution },
          ...{ jobs: jobs.get(id) ?? [], questions: questions.get(id) ?? [] },
          waits: waits.get(id) ?? [],
        },
      ];
    }),
  );
}

/* Invariant: What runs for the items themselves, and the calls to the code host that their steps name. */
function* openExecutionsSteps(q: Q, itemIds: readonly string[], named: readonly string[]) {
  const { execution: e, workExecution: w } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        ...{ id: e.id, itemId: w.itemId, purpose: w.purpose },
        ...{ state: e.state, dispatchId: e.dispatchId, createdAt: e.createdAt },
      })
      .from(e)
      .leftJoin(w, eq(w.executionId, e.id))
      .where(and(isNull(e.endedAt), or(inArray(w.itemId, [...itemIds]), inArray(e.id, [...named]))))
      .orderBy(desc(e.number)),
  );
  return rows.map(({ dispatchId, ...row }) => ({
    ...row,
    held: row.purpose === "implement" && dispatchId === null,
  }));
}
