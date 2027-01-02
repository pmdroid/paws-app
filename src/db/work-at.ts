import { inArray, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { OPEN_PLACES, statesAt, WORK_STEPS, type WorkAt, type Where } from "../core";
import type { Q } from "./db";

/* Invariant: The table of the work itself, or an alias of it. */
type Item = PgTable & Record<"id" | "state", AnyPgColumn>;

const NUMBER = sql.raw(
  `array_position(ARRAY[${WORK_STEPS.map((step) => `'${step}'`).join(", ")}], at_step.work_step)`,
);

/* Invariant: The step that open work is at is the first of its four that isn't done, or the last. None while the agent hasn't
 * begun.
 */
const atStep = (
  { t: { workflowRun: r, workflowStep: s, execution: e } }: Q,
  item: Item,
  out: SQL,
) =>
  sql`(SELECT CASE WHEN at_step.work_step <> 'implement' OR at_step.state NOT IN ('open', 'ready') THEN ${out} END
    FROM ${r} AS at_run
    JOIN ${s} AS at_step ON at_step.run_id = at_run.id
    LEFT JOIN ${e} AS at_turn ON at_turn.id = at_step.execution_id AND at_turn.ended_at IS NULL
    WHERE at_run.item_id = ${item}.${sql.identifier(item.id.name)} AND at_run.ended_at IS NULL
      AND at_step.work_step IS NOT NULL
    ORDER BY at_step.state = 'done', ${NUMBER} * CASE at_step.state WHEN 'done' THEN -1 ELSE 1 END LIMIT 1)`;
const turnWaits = sql.raw(
  `(at_step.work_step = 'implement' AND coalesce(at_turn.state = 'waiting', false))`,
);

/* Invariant: The place of the work, to read in one query with its state. A reader that gives a whole item always has it. */
export const workAt = (q: Q, item: Item = q.t.workItem) =>
  sql<WorkAt | null>`${atStep(
    q,
    item,
    sql`json_build_object('step', at_step.work_step, 'turnWaits', ${turnWaits}, 'interrupted', at_step.interrupted)`,
  )}`;

const placeWord = sql`CASE
  WHEN at_step.interrupted THEN 'interrupted'
  WHEN at_step.work_step = 'implement' THEN CASE WHEN ${turnWaits} THEN 'slot' ELSE 'agent' END
  WHEN at_step.work_step = 'closeout' THEN 'closeout'
  ELSE 'delivery' END`;

/* Invariant: The same as `isAt`, for a condition. It asks for the step only when the life of the work doesn't settle it. */
export function isAtSql(q: Q, item: Item, ...places: readonly Where[]): SQL {
  const open = OPEN_PLACES.filter((place) => places.includes(place));
  const all = open.length === OPEN_PLACES.length;
  const states = places.filter((place) => !open.includes(place as never)).flatMap(statesAt);
  if (all) states.push(...statesAt(null));
  const life = states.length ? inArray(item.state, states) : undefined;
  if (all || !open.length) return life ?? sql`false`;
  return or(
    life,
    sql`(${inArray(item.state, statesAt(null))} AND ${inArray(atStep(q, item, placeWord), open)})`,
  )!;
}
