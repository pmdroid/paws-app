import { journalCaught } from "../journal";
import {
  connectionReadsSteps,
  recordConnectionReadsSteps,
  taskToolRequesterSteps,
  type Db,
  type TaskToolRequester,
} from "../db";
import type { ToolContext, ToolDependency, ToolGrants } from "../tool-grants";
import type { ToolAnswer, ToolRegistry } from "../tool-registry";
import type { HostTools } from "./linear-tools";

export type ConnectionTools = {
  registry: ToolRegistry;
  grants: Pick<ToolGrants, "recheck">;
  enabled: () => Promise<boolean>;
};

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
    const recorded = await store
      .run((q) =>
        recordConnectionReadsSteps(
          q,
          fresh.map((dependency) => ({
            ...dependency,
            runId,
            readRunId: runId,
            itemId,
            workspaceId: context.workspaceId,
            memberId: owner,
            destination: input.surface,
            createdAt: input.now(),
          })),
        ),
      )
      .then(
        () => true,
        (error: unknown) => {
          journalCaught(error, "loop.connectionTools.record", itemId);
          return false;
        },
      );
    if (!recorded) return refuse("Paws withheld the answer because it could not record the read.");
    released.push(...fresh);
    return answer;
  }
}

export async function readsPublishable(input: {
  tools: ConnectionTools | undefined;
  store: Db;
  itemId: string;
  runIds: readonly string[];
}): Promise<boolean> {
  const reads = await input.store.run((q) => connectionReadsSteps(q, input.itemId, input.runIds));
  if (!reads.length) return true;
  if (!input.tools || !(await input.tools.enabled().catch(() => false))) return false;
  const groups = new Map<string, { context: ToolContext; dependencies: ToolDependency[] }>();
  for (const read of reads) {
    const key = JSON.stringify([read.workspaceId, read.memberId, read.destination, read.runId]);
    const group = groups.get(key) ?? {
      context: {
        workspaceId: read.workspaceId,
        actor: { kind: "member", memberId: read.memberId },
        destination: { kind: read.destination === "planning" ? "planning" : "code" },
        modelProvider: "runner",
        requestId: `run-${read.runId}`,
      },
      dependencies: [],
    };
    const { grantId, connectionId, operation, resource } = read;
    group.dependencies.push({ grantId, connectionId, operation, resource });
    groups.set(key, group);
  }
  for (const { context, dependencies } of groups.values())
    if (
      !(await input.tools.grants.recheck(context, dependencies, "publication").catch(() => false))
    )
      return false;
  return true;
}
