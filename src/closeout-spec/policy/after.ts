import type { DecisionItem, ResolvedRequirement } from "../types";

type Item = Pick<ResolvedRequirement, "id" | "kind"> & {
  after?: readonly string[];
  fast?: boolean;
};

/* Invariant: Works for both a policy's items and the steps of one run. Ids outside `steps` count as
   settled, so callers judge them on their own. The next step is always the first one of the input that
   waits for nothing, so the input order holds wherever `after` leaves it open. */
export function afterOrder<T>(
  steps: readonly T[],
  read: (step: T) => { id: string; after?: readonly string[] },
): T[] {
  const left = steps.map((step) => ({ step, ...read(step) }));
  const order: T[] = [];
  while (left.length > 0) {
    const open = new Set(left.map((entry) => entry.id));
    const ready = left.findIndex((entry) => !entry.after?.some((id) => open.has(id)));
    order.push(...left.splice(Math.max(ready, 0), 1).map((entry) => entry.step));
  }
  return order;
}

export function checkAfter(items: readonly Item[], setup: ReadonlySet<string>): string | undefined {
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    for (const id of item.after ?? []) {
      if (id === item.id) return `item ${item.id}: after names the check itself`;
      if (setup.has(id))
        return `item ${item.id}: after names ${id}, which is a setup step and always runs first`;
      if (!byId.has(id)) return `item ${item.id}: after names ${id}, which is not a check`;
    }
  }
  const settled = new Set<string>();
  const cycleFrom = (id: string, stack: readonly string[]): string[] | undefined => {
    const start = stack.indexOf(id);
    if (start >= 0) return [...stack.slice(start), id];
    if (settled.has(id)) return undefined;
    for (const named of byId.get(id)?.after ?? []) {
      const cycle = cycleFrom(named, [...stack, id]);
      if (cycle !== undefined) return cycle;
    }
    settled.add(id);
    return undefined;
  };
  for (const item of items) {
    const cycle = cycleFrom(item.id, []);
    if (cycle !== undefined) return `after forms a cycle: ${cycle.join(" -> ")}`;
  }
  return undefined;
}

/* Why: With review_first the turn ends once these pass. One that waits for a slow check would keep it open. */
export function earlyCommands(items: readonly Item[]): Set<string> {
  const early = new Set<string>();
  for (const item of afterOrder(items, (entry) => entry)) {
    if (item.kind !== "command" || item.fast !== true) continue;
    if ((item.after ?? []).every((id) => early.has(id))) early.add(item.id);
  }
  return early;
}

/* Why: A check that waits for a plugin check also waits for the commands before that one. */
export function prerequisites(items: readonly Item[]): Map<string, Set<string>> {
  const all = new Map<string, Set<string>>();
  for (const item of afterOrder(items, (entry) => entry)) {
    const before = new Set<string>();
    for (const id of item.after ?? []) {
      before.add(id);
      for (const earlier of all.get(id) ?? []) before.add(earlier);
    }
    all.set(item.id, before);
  }
  return all;
}

export function waitingMessage(ids: readonly string[]): string {
  return `waiting for ${ids.join(", ")}`;
}

/* Why: Only Closeout runs plugin checks and reviews, and only Paws sees published evidence. The run that
   holds the other commands can't answer for a command behind one of these, so it gets a run of its own. */
export function commandsBehind(items: readonly Item[]): string[] {
  return [...commandGates(items)].flatMap(([id, gates]) => (gates.length > 0 ? [id] : []));
}

/* Why: What a command waits for, directly or not, and that isn't a command itself. */
function commandGates(items: readonly Item[]): Map<string, string[]> {
  const commands = new Set(items.flatMap(({ id, kind }) => (kind === "command" ? [id] : [])));
  const before = prerequisites(items);
  return new Map(
    [...commands].map((id) => [
      id,
      [...before.get(id)!].filter((earlier) => !commands.has(earlier)).toSorted(),
    ]),
  );
}

/* Invariant: Commands of one set wait for the same plugin checks and reviews. Closeout starts over with more of those
 * passed than before, and only the same sets find their saved answers. The set with the fewest comes first, so nothing in
 * it waits for a command of another set.
 */
export function oneSet(items: readonly Item[], free: readonly string[]): string[] {
  const gates = commandGates(items);
  const [first] = free
    .flatMap((id) => (gates.has(id) ? [gates.get(id)!] : []))
    .toSorted((a, b) => a.length - b.length);
  const kept = new Set<string>();
  for (const { id, after = [] } of afterOrder(items, (item) => item)) {
    const mine = gates.get(id);
    const waits = after.some((earlier) => free.includes(earlier) && !kept.has(earlier));
    if (free.includes(id) && !waits && (!mine || String(mine) === String(first))) kept.add(id);
  }
  return free.filter((id) => kept.has(id));
}

type AfterView = { rows: readonly DecisionItem[]; bypassed: ReadonlySet<string>; empty: boolean };

export function openAfter(after: readonly string[] | undefined, view: AfterView): string[] {
  return (after ?? []).filter((id) => {
    if (view.bypassed.has(id)) return false;
    const row = view.rows.find((entry) => entry.id === id);
    if (row === undefined) return true;
    // Why: Closeout needs no review for a change without commits.
    if (view.empty && row.kind === "review") return false;
    return row.state !== "passed" && (row.state !== "skipped" || row.message === "setup failed");
  });
}

/* Why: One run takes every due check whose turn has come, together with those that only wait for them.
   A command can't share a run with the plugin check it waits for, and the runner doesn't know that a
   failure was bypassed, so what waits for either gets the next run. */
export function freeChecks(
  items: readonly Item[],
  due: ReadonlySet<string>,
  view: AfterView,
): string[] {
  const free = new Map<string, string>();
  for (const item of afterOrder(items, (entry) => entry)) {
    if (!due.has(item.id)) continue;
    const ready = item.after?.every((id) => {
      const kind = free.get(id);
      if (kind !== undefined)
        return !view.bypassed.has(id) && (kind === "command" || item.kind === "verify");
      if (due.has(id) && !view.bypassed.has(id)) return false;
      return openAfter([id], view).length === 0;
    });
    if (ready !== false) free.set(item.id, item.kind);
  }
  return [...free.keys()];
}

/* Invariant: Only a check without a result can wait. A real result stays, so a failure is never hidden.
   Evidence without enough files is judged as failed, though nobody could have been asked for it yet. */
export function markWaiting(items: readonly Item[], view: AfterView): DecisionItem[] {
  return view.rows.map((row) => {
    const unpublished = row.state === "failed" && row.kind === "evidence";
    if (row.state !== "missing" && row.state !== "stale" && !unpublished) return row;
    if (row.stage?.visualReview === true) return row;
    const open = openAfter(items.find((item) => item.id === row.id)?.after, view);
    return open.length === 0
      ? row
      : { id: row.id, kind: row.kind, state: "waiting", message: waitingMessage(open) };
  });
}
