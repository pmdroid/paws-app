import { createHash } from "node:crypto";
import { insertMcpWorkOriginSteps, mcpWorkOriginSteps, type Db, type Q, type Steps } from "../db";
import { saveWorkSteps, type StartRefusal } from "../work-start";
import {
  AddWorkInput,
  type AddWorkRequest,
  type AddWorkResult,
  type RuntimeReadScope,
  type WriteErrorCode,
} from "./contract";
import {
  refuse,
  refuseMcpWrite,
  runMcpWrite,
  workAddress,
  type WriteOptions,
  type WriteOutcome,
} from "./write";

/** What the request digest covers. Project and labels are not inputs yet and digest as empty. */
export type AddWorkDigestInput = Pick<
  AddWorkRequest,
  "title" | "brief" | "acceptanceCriteria" | "repository" | "mode"
> & { project?: string | null; labels?: readonly string[] };

/**
 * A digest of what an `add_work` request asks for, stored with the item it created. It is
 * sha256 over a fixed-order JSON array, so the same request always gives the same digest.
 */
export function addWorkRequestDigest(input: AddWorkDigestInput): string {
  const fields = [
    input.repository?.toLowerCase() ?? null,
    input.title.trim(),
    input.brief.trim(),
    input.acceptanceCriteria?.trim() || null,
    input.mode,
    input.project ?? null,
    [...(input.labels ?? [])].sort(),
  ];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** The start command's refusals, as the fixed write errors. */
function codeOf(reason: StartRefusal["reason"]): WriteErrorCode {
  if (reason === "invalid") return "invalid_input";
  if (reason === "actor") return "not_allowed";
  if (reason === "repository" || reason === "not_found") return "not_found";
  return "unavailable";
}

/**
 * The client's idempotency key, kept apart from keys the dashboard and sources use and from
 * other members' keys, so a key never returns someone else's item.
 */
const storedKey = (scope: RuntimeReadScope, key: string) => `mcp:${scope.userId}:${key}`;

function* addMcpWorkSteps(
  q: Q,
  scope: RuntimeReadScope,
  request: AddWorkRequest,
  now: number,
  origin: string | null,
): Steps<WriteOutcome<AddWorkResult>> {
  const repository = request.repository?.toLowerCase() ?? null;
  if (repository !== null && !scope.repositories.includes(repository)) return refuse("not_found");
  const saved = yield* saveWorkSteps(q, {
    actor: { workspaceId: scope.workspaceId, userId: scope.userId },
    title: request.title,
    brief: request.brief,
    acceptanceCriteria: request.acceptanceCriteria ?? null,
    repository,
    mode: request.mode,
    idempotencyKey: storedKey(scope, request.idempotencyKey),
    now,
  });
  if (!saved.ok) return refuse(codeOf(saved.refusal.reason));
  const { item, start } = saved;
  if (saved.created) {
    yield* insertMcpWorkOriginSteps(q, {
      itemId: item.id,
      workspaceId: scope.workspaceId,
      grantId: scope.grantId,
      requestDigest: addWorkRequestDigest(request),
      now,
    });
  } else {
    // A replay answers only with an item this member added through MCP that this connection reaches.
    const first = yield* mcpWorkOriginSteps(q, item.id);
    const reachable =
      start.repository === null || scope.repositories.includes(start.repository.toLowerCase());
    if (first === null || first.userId !== scope.userId || !reachable) return refuse("not_found");
  }
  return {
    ok: true,
    itemId: item.id,
    output: {
      key: item.key,
      address: workAddress(origin, item.key),
      state: item.state,
      replayed: !saved.created,
    },
  };
}

/**
 * `add_work`: save a proposed work item as the connection's member, narrowed by the connection,
 * and record that it came in through this connection. Nothing starts.
 */
export async function addMcpWork(
  store: Db,
  scope: RuntimeReadScope,
  input: unknown,
  options: WriteOptions = {},
): Promise<WriteOutcome<AddWorkResult>> {
  const now = options.now ?? Date.now();
  const parsed = AddWorkInput.safeParse(input);
  if (!parsed.success) return refuseMcpWrite(store, scope, "add_work", now, "invalid_input");
  return runMcpWrite(store, scope, "add_work", now, (q) =>
    addMcpWorkSteps(q, scope, parsed.data, now, options.origin ?? null),
  );
}
