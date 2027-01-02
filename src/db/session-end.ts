import { and, desc, eq, inArray } from "drizzle-orm";
import { isAt } from "../core";
import type { Q, Steps } from "./db";
import { itemKeySql } from "./item-key";
import { recordSessionActivitySteps } from "./session-activity";
import { emitSessionMirrorEventSteps, sessionMirrorTransitions } from "./session-mirror";
import { isAtSql } from "./work-at";

/* Invariant: Called with the lock of the item, in the transaction that ends its run. Merged or completed work left its end to
 * the run, and every other work ends its session itself. The closing answer comes first, and only when the answer at the end
 * of the work wasn't one. */
export function* endSessionWithRunSteps(
  q: Q,
  itemId: string,
  closed: "stopped" | "replaced" | null,
  now: number,
): Steps<void> {
  const { workItem: w, workItemEvent: e, sessionActivity: a } = q.t;
  const end = yield* q.one(
    q.orm
      .select({
        ...{ sessionId: w.sessionId, key: itemKeySql(w), state: w.state },
        ...{ event: e.event, version: e.version },
      })
      .from(w)
      .innerJoin(
        e,
        and(eq(e.itemId, w.id), inArray(e.event, ["merge_accepted", "answer_completed"])),
      )
      .where(and(eq(w.id, itemId), isAtSql(q, w, "merged", "finished")))
      .orderBy(desc(e.version))
      .limit(1),
  );
  if (!end) return;
  const said = yield* q.one(
    q.orm
      .select({ kind: a.kind })
      .from(a)
      .where(and(eq(a.itemId, itemId), inArray(a.about, ["merged", "closed"])))
      .orderBy(desc(a.id))
      .limit(1),
  );
  if (said?.kind === "thought") {
    const merged = isAt(end, "merged");
    const rest = closed ? "its other steps were stopped" : "its whole flow is over";
    const how = [...(merged ? ["the change is merged"] : []), rest].join(", and ");
    yield* recordSessionActivitySteps(q, {
      ...{ sessionId: end.sessionId, itemId, kind: "response" },
      body: `${end.key} is finished: ${how}.`,
      sourceKey: `post:flow-over:${itemId}:${end.version}`,
      about: merged ? "merged" : "closed",
      now,
    });
  }
  for (const event of sessionMirrorTransitions({
    ...{ ...end, itemId, from: "delivery" },
    to: isAt(end, "merged") ? "merged" : "finished",
  }))
    yield* emitSessionMirrorEventSteps(q, { ...event, itemId, now });
}
