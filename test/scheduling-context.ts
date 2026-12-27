import { saveItemSchedulingSteps, type Db } from "../src/db";

/* Why: What the scheduler knows about an item beyond its row. */
export function saveSchedulingContext(
  db: Db,
  input: {
    itemId: string;
    priority?: number;
    projectId?: string;
    projectLeadId?: string;
    paths?: readonly string[];
  },
): Promise<void> {
  return db.run((q) =>
    saveItemSchedulingSteps(q, {
      itemId: input.itemId,
      projectId: input.projectId ?? null,
      projectKnown: Number(input.projectId !== undefined),
      priority: input.priority ?? 0,
      paths: input.paths ? JSON.stringify(input.paths) : null,
      projectLeadId: input.projectLeadId ?? null,
      replaceLead: Number(input.projectLeadId !== undefined),
    }),
  );
}
