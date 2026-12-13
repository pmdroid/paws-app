import { journalCaught } from "../journal";
import {
  itemToolReadsSteps,
  recordRunToolReadsSteps,
  taskToolRequesterSteps,
  type Db,
  type RunToolRead,
  type TaskToolRequester,
} from "../db";
import type { ToolContext, ToolDependency, ToolGrants } from "../tool-grants";
import type { ToolAnswer, ToolRegistry } from "../tool-registry";
import type { HostTools } from "./linear-tools";

export type ConnectionTools = { registry: ToolRegistry; grants: ToolGrants };

type TaskConnectionTools = HostTools & { dependencies(): ToolDependency[] };

const TASK_TOOL_LIFETIME_MS = 6 * 60 * 60 * 1000;

const ENDED = new Set(["completed", "merged", "cancelled", "failed", "manual"]);

const refuse = (text: string): ToolAnswer => ({ text, isError: true });

function live(
  found: TaskToolRequester | null,
  runId: string,
): found is TaskToolRequester & {
  ownerUserId: string;
} {
  return (
    found !== null &&
    found.ownerUserId !== null &&
    found.ownerActive &&
    found.currentRunId === runId &&
    !found.cancelRequested &&
    !ENDED.has(found.state)
  );
}

export async function connectionToolsFor(input: {
  tools: ConnectionTools | undefined;
  store: Db;
  itemId: string;
  runId: string;
  surface: "planning" | "code";
  taken: readonly string[];
  now: () => number;
  lifetimeMs?: number;
}): Promise<TaskConnectionTools | undefined> {
  const { tools, store, itemId, runId } = input;
  if (tools === undefined) return undefined;
  const read = () =>
    store
      .run((q) => taskToolRequesterSteps(q, itemId))
      .catch((error: unknown) => {
        journalCaught(error, "loop.connectionTools", itemId);
        return null;
      });
  const first = await read();
  if (!live(first, runId)) return undefined;
  const owner = first.ownerUserId;
  const context: ToolContext = {
    workspaceId: first.workspaceId,
    actor: { kind: "member", memberId: owner },
    destination: { kind: input.surface },
    modelProvider: "runner",
    requestId: `run-${runId}`,
  };
  const bound = await tools.registry.bind(context, { taken: input.taken });
  if (!bound.definitions.length) return undefined;
  const expiresAt = input.now() + (input.lifetimeMs ?? TASK_TOOL_LIFETIME_MS);
  const released: ToolDependency[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const grants = tools.grants;

  async function current(): Promise<string | null> {
    if (input.now() >= expiresAt) return "These tools expired with this command.";
    const found = await read();
    if (
      !live(found, runId) ||
      found.workspaceId !== context.workspaceId ||
      found.ownerUserId !== owner
    )
      return "This task changed owner or is no longer running.";
    return null;
  }

  return {
    definitions: bound.definitions.map((definition) => ({ ...definition })),
    dependencies: () => released.map((entry) => ({ ...entry })),
    // One call at a time: each call's dependencies are the entries it added to the shared list.
    call(name, args) {
      const next = queue.then(() => one(name, args));
      queue = next.catch(() => undefined);
      return next;
    },
  };

  async function one(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    const before = await current();
    if (before !== null) return refuse(before);
    const seen = bound.dependencies().length;
    const answer = await bound.call(name, args);
    if (answer.isError) return answer;
    const fresh = bound
      .dependencies()
      .slice(seen)
      .map(({ grantId, connectionId, operation, resource }) => ({
        grantId,
        connectionId,
        operation,
        resource,
      }));
    const after = await current();
    if (after !== null) return refuse(after);
    if (!(await grants.recheck(context, fresh, "publication").catch(() => false)))
      return refuse("Paws withheld the answer because access to it changed.");
    // Stored before release, so publication on any worker rechecks what the answer came from.
    const reads = fresh.map((dependency) => ({
      ...dependency,
      runId,
      workspaceId: context.workspaceId,
      memberId: owner,
      destination: input.surface,
    }));
    const stored = await store
      .transaction((q) => recordRunToolReadsSteps(q, itemId, reads, input.now()))
      .then(
        () => true,
        (error: unknown) => {
          journalCaught(error, "loop.connectionTools.record", itemId);
          return false;
        },
      );
    if (!stored) return refuse("Paws withheld the answer because it couldn't record its source.");
    released.push(...fresh);
    return answer;
  }
}

/**
 * Whether everything an item's turns read through Connections may still be published, rechecked
 * from the stored reads so any worker sees them. An item that read nothing passes without a
 * recheck. A grant revoked and granted again for the same connection, operation and resource
 * counts as the current grant.
 */
export async function toolReadsPublishable(input: {
  tools: ConnectionTools | undefined;
  store: Db;
  itemId: string;
}): Promise<boolean> {
  const reads = await input.store.run((q) => itemToolReadsSteps(q, input.itemId));
  if (!reads.length) return true;
  const grants = input.tools?.grants;
  if (!grants) return false;
  const groups = new Map<string, RunToolRead[]>();
  for (const read of reads) {
    const key = JSON.stringify([read.runId, read.workspaceId, read.memberId, read.destination]);
    groups.set(key, [...(groups.get(key) ?? []), read]);
  }
  for (const [first, ...rest] of groups.values()) {
    const group = [first!, ...rest];
    const context: ToolContext = {
      workspaceId: first!.workspaceId,
      actor: { kind: "member", memberId: first!.memberId },
      destination: { kind: first!.destination },
      modelProvider: "runner",
      requestId: `run-${first!.runId}`,
    };
    const current = await grants.allowed(context).catch(() => []);
    const dependencies = group.map(({ grantId, connectionId, operation, resource }) => ({
      grantId:
        current.find(
          (grant) =>
            grant.connectionId === connectionId &&
            grant.operation === operation &&
            grant.resource === resource,
        )?.grantId ?? grantId,
      connectionId,
      operation,
      resource,
    }));
    if (!(await grants.recheck(context, dependencies, "publication").catch(() => false)))
      return false;
  }
  return true;
}
