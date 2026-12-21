import { workStartSteps, type Db, type WorkItemFileRecord } from "../db";
import { memberMayAddWorkFiles } from "./access";
import { listWorkItemFiles } from "./store";

export type MayAddWorkFiles = (
  store: Db,
  member: { workspaceId: string; userId: string },
  itemId: string,
) => Promise<boolean>;

export async function agentWorkFiles(
  store: Db,
  itemId: string,
  options: { mayAdd?: MayAddWorkFiles } = {},
): Promise<WorkItemFileRecord[]> {
  const rows = await listWorkItemFiles(store, itemId, "input");
  const added = rows.filter((row) => row.source === "person" && row.addedBy !== null);
  if (added.length === 0) return [];
  const start = await store.run((q) => workStartSteps(q, itemId));
  if (start === null) return [];
  const mayAdd = options.mayAdd ?? memberMayAddWorkFiles;
  const allowed = new Map<string, boolean>();
  for (const row of added) {
    const userId = row.addedBy as string;
    if (!allowed.has(userId))
      allowed.set(userId, await mayAdd(store, { workspaceId: start.workspaceId, userId }, itemId));
  }
  return added.filter((row) => allowed.get(row.addedBy as string) === true);
}
