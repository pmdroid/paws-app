import { eq } from "drizzle-orm";
import type { TaskMode } from "../core";
import { type Q, type Db } from "./db";
import type { PlanScope } from "./tasks";

export type TaskScopeEstimate = {
  paths: string[];
  files: number;
  lines: number;
  confident: boolean;
};

export type StoredTaskClassification =
  | {
      mode: TaskMode;
      estimate?: TaskScopeEstimate;
      repository?: boolean;
      redirect?: { taskKey: string; itemId: string };
      context?: string;
      sourceItemId?: string;
      planScope?: PlanScope;
    }
  | { mode: "clarify"; question: string };

function stored(q: Q, classification: StoredTaskClassification): unknown {
  return classification;
}

export function* getTaskClassificationSteps(q: Q, taskKey: string) {
  const { taskRequest } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ classification: taskRequest.classification })
      .from(taskRequest)
      .where(eq(taskRequest.taskKey, taskKey)),
  );
  if (!row) return null;
  return row.classification as StoredTaskClassification;
}

export async function getTaskClassification(
  store: Db,
  taskKey: string,
): Promise<StoredTaskClassification | null> {
  return store.run((q) => getTaskClassificationSteps(q, taskKey));
}

export function* saveTaskClassificationSteps(
  q: Q,
  taskKey: string,
  classification: StoredTaskClassification,
) {
  const { taskRequest } = q.t;
  yield* q.exec(
    q.orm
      .insert(taskRequest)
      .values({ taskKey, classification: stored(q, classification) })
      .onConflictDoNothing(),
  );
}

export async function saveTaskClassification(
  store: Db,
  taskKey: string,
  classification: StoredTaskClassification,
): Promise<void> {
  await store.run((q) => saveTaskClassificationSteps(q, taskKey, classification));
}

export function* resolveTaskClassificationSteps(
  q: Q,
  input: { taskKey: string; itemId: string; context: string },
) {
  const { taskRequest } = q.t;
  const taskKey = `resolved:${input.taskKey}`;
  yield* saveTaskClassificationSteps(q, taskKey, {
    mode: "code",
    context: input.context,
    sourceItemId: input.itemId,
  });
  yield* q.exec(
    q.orm
      .update(taskRequest)
      .set({
        classification: stored(q, { mode: "code", redirect: { taskKey, itemId: input.itemId } }),
      })
      .where(eq(taskRequest.taskKey, input.taskKey)),
  );
}

export async function resolveTaskClassification(
  store: Db,
  input: { taskKey: string; itemId: string; context: string },
): Promise<void> {
  await store.transaction((q) => resolveTaskClassificationSteps(q, input));
}
