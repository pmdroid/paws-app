import { workStartSteps, type Db, type WorkItemFileRecord } from "../db";
import { memberMayAddWorkFiles } from "./access";
import { listWorkItemFiles } from "./store";

export type MayAddWorkFiles = (
  store: Db,
  member: { workspaceId: string; userId: string },
  itemId: string,
) => Promise<boolean>;

export type McpConnectionLive = (grantId: string) => Promise<boolean>;

export async function agentWorkFiles(
  store: Db,
  itemId: string,
  options: { mayAdd?: MayAddWorkFiles; mcpLive?: McpConnectionLive } = {},
): Promise<WorkItemFileRecord[]> {
  const rows = await listWorkItemFiles(store, itemId, "input");
  const added = rows.filter(
    (row) =>
      row.addedBy !== null &&
      (row.source === "person" || (row.source === "mcp" && row.grantId !== null)),
  );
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
  const live = new Map<string, boolean>();
  for (const row of added) {
    if (row.source !== "mcp" || live.has(row.grantId as string)) continue;
    const grantId = row.grantId as string;
    live.set(grantId, options.mcpLive === undefined ? false : await options.mcpLive(grantId));
  }
  return added.filter(
    (row) =>
      allowed.get(row.addedBy as string) === true &&
      (row.source !== "mcp" || live.get(row.grantId as string) === true),
  );
}
