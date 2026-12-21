import {
  getWorkItemSteps,
  mcpWorkOriginSteps,
  requestMcpWorkStartSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workStartSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { StartWorkInput, type RuntimeReadScope, type StartWorkResult } from "./contract";
import {
  refuse,
  refuseMcpWrite,
  runMcpWrite,
  workAddress,
  type WriteOptions,
  type WriteOutcome,
} from "./write";

function* startMcpWorkSteps(
  q: Q,
  scope: RuntimeReadScope,
  id: string,
  now: number,
  origin: string | null,
): Steps<WriteOutcome<StartWorkResult>> {
  const item = yield* getWorkItemSteps(q, id);
  const added = item === null ? null : yield* mcpWorkOriginSteps(q, item.id);
  const start = item === null ? null : yield* workStartSteps(q, item.id);
  if (item === null || added === null || start === null) return refuse("not_found");
  if (added.workspaceId !== scope.workspaceId || start.workspaceId !== scope.workspaceId)
    return refuse("not_found");
  // Work in a repository is reachable when the connection reaches that repository; work with
  // none yet only by the member who added it.
  const reachable =
    start.repository === null
      ? added.userId === scope.userId
      : scope.repositories.includes(start.repository.toLowerCase());
  if (!reachable) return refuse("not_found");
  const member = yield* workspaceMemberSteps(q, scope.workspaceId, scope.userId);
  if (!workspaceMemberUsable(member)) return { ok: false, code: "not_allowed", itemId: item.id };
  if (item.state !== "proposed" || start.startedAt !== null)
    return { ok: false, code: "not_proposed", itemId: item.id };
  yield* requestMcpWorkStartSteps(q, { itemId: item.id, grantId: scope.grantId, now });
  return {
    ok: true,
    itemId: item.id,
    output: { key: item.key, address: workAddress(origin, item.key), start: "requested" },
  };
}

/**
 * `start_work`: ask for the start of work this connection's member may reach that was added
 * through MCP and still waits as proposed. It records the request; a person approves the start
 * in the dashboard. Nothing starts from MCP.
 */
export async function startMcpWork(
  store: Db,
  scope: RuntimeReadScope,
  input: unknown,
  options: WriteOptions = {},
): Promise<WriteOutcome<StartWorkResult>> {
  const now = options.now ?? Date.now();
  const parsed = StartWorkInput.safeParse(input);
  if (!parsed.success) return refuseMcpWrite(store, scope, "start_work", now, "invalid_input");
  return runMcpWrite(store, scope, "start_work", now, (q) =>
    startMcpWorkSteps(q, scope, parsed.data.id, now, options.origin ?? null),
  );
}
