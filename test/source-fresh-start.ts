import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import type { WorkItemState } from "../src/core";
import {
  beginImplementRun,
  getWorkItem,
  listWorkItems,
  postgresDb,
  workStartSteps,
  type Db,
} from "../src/db";
import {
  handleSessionMessage,
  memberSessionIds,
  SESSION_MESSAGE_PATH,
  type ReadFreshIssue,
} from "../src/session-controls";
import { seed } from "./pglite-fixtures";
import { sessionTimeline } from "./session-timeline";

type Principal = { workspaceId: string; userId: string };

export const STOP_FIRST =
  "Start fresh begins again on finished or stopped work. Stop this work first.";

/* Why: Paws knows the names of its running plugins. A test store knows none until it is told. */
export const labelledDb = (db: Db, labels: Record<string, string>): Db =>
  postgresDb(
    db.orm,
    ...([undefined, undefined, undefined, undefined, undefined] as const),
    new Map(Object.entries(labels)),
  );

export const setState = (db: Db, itemId: string, state: WorkItemState) =>
  seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, itemId)));

/* Why: Presses Start fresh on the session page. */
export async function pressStartFresh(
  db: Db,
  principal: Principal,
  freshIssue: ReadFreshIssue | undefined,
  input: { itemId: string; requestId: string; message?: string },
) {
  const response = await handleSessionMessage(
    new Request(`https://paws.example${SESSION_MESSAGE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Sort them by colour too.", ...input, startFresh: true }),
    }),
    {
      store: db,
      principal,
      sessionIds: await memberSessionIds(db, await getWorkItem(db, input.itemId), principal),
      send: async () => "rejected",
      ...(freshIssue ? { freshIssue } : {}),
    },
  );
  const { error, waits } = (await response!.json()) as { error?: string; waits?: string };
  return { status: response!.status, error: error ?? null, ...(waits && { waits }) };
}

/* Invariant: What holds for Start fresh on work of any issue source. The store holds one started work item of that source. */
export async function checkSourceFreshStart(
  store: Db,
  source: { name: string; label: string; principal: Principal; freshIssue: ReadFreshIssue },
) {
  const db = labelledDb(store, { [source.name]: source.label });
  const { principal, freshIssue } = source;
  const [first] = await listWorkItems(db);
  const origin = first!;
  const press = (itemId: string, requestId: string) =>
    pressStartFresh(db, principal, freshIssue, { itemId, requestId });

  await beginImplementRun(db, origin.id, Date.now());
  expect(await press(origin.id, "running")).toEqual({ status: 409, error: STOP_FIRST });
  for (const state of ["verifying", "merge_queue"] as const) {
    await setState(db, origin.id, state);
    expect(await press(origin.id, state)).toEqual({ status: 409, error: STOP_FIRST });
  }
  await setState(db, origin.id, "merged");
  expect(await press(origin.id, "merged")).toEqual({
    status: 409,
    error: "This work has finished and no longer takes messages.",
  });
  expect((await sessionTimeline(db, origin.id)).startFresh).toBe(false);
  expect(await listWorkItems(db)).toHaveLength(1);

  await setState(db, origin.id, "cancelled");
  expect(await sessionTimeline(db, origin.id)).toMatchObject({
    startFresh: true,
    tracker: source.label,
  });
  const pressed = await Promise.all([press(origin.id, "one"), press(origin.id, "two")]);
  expect(pressed.toSorted((a, b) => a.status - b.status)).toEqual([
    { status: 200, error: null },
    { status: 409, error: "This work already started fresh. Continue on the new session instead." },
  ]);
  const items = await listWorkItems(db);
  expect(items).toHaveLength(2);
  const fresh = items.find((item) => item.id !== origin.id)!;
  expect(fresh).toMatchObject({ state: "queued", issue: origin.issue, linkedPull: null });
  expect(fresh.sessionId).not.toBe(origin.sessionId);
  expect(fresh.brief?.issue).toMatchObject({ title: origin.title, sourceName: source.label });
  expect(fresh.brief?.issue.description).toContain(
    "Follow-up instructions:\nSort them by colour too.",
  );
  const [before, after] = await db.run(function* (q) {
    return [yield* workStartSteps(q, origin.id), yield* workStartSteps(q, fresh.id)];
  });
  expect(after).toMatchObject({
    ...{ proposedBy: principal.userId, startedBy: principal.userId },
    repository: before!.repository,
  });
  expect((await getWorkItem(db, origin.id))!.state).toBe("cancelled");
  return { db, origin, fresh, press };
}
