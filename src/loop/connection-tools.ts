import { journalCaught } from "../journal";
import { taskToolRequesterSteps, type Db, type TaskToolRequester } from "../db";
import type { ToolContext, ToolDependency, ToolGrants } from "../tool-grants";
import type { ToolAnswer, ToolRegistry } from "../tool-registry";
import type { HostTools } from "./linear-tools";

export type ConnectionTools = { registry: ToolRegistry; grants: ToolGrants };

export type TaskConnectionTools = HostTools & {
  dependencies(): ToolDependency[];
  /** Whether everything this turn read may still be published; true without a call when it read nothing. */
  recheck(): Promise<boolean>;
};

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
    recheck: async () =>
      released.length === 0 ||
      grants.recheck(context, [...released], "publication").catch(() => false),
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
    released.push(...fresh);
    return answer;
  }
}
