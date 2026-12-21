import type { LinearCommand } from "../core";
import { listWorkItemsSteps, mergeCallInFlightSteps, type Db, type Q, type Steps } from "../db";
import { journalCaught } from "../journal";

/** Where commands applied in a transaction forward from, and whether a job became ready. */
export type CommandContext = { self: string | undefined; notifications: { ready: boolean } };

function* sessionMergingSteps(q: Q, sessionId: string): Steps<boolean> {
  for (const item of yield* listWorkItemsSteps(q))
    if (item.sessionKey === sessionId && (yield* mergeCallInFlightSteps(q, item.id))) return true;
  return false;
}

/**
 * Hands committed stop and cancel commands to the loop, then interrupts each stopped session that
 * has no merge call in flight. The first failure is thrown after every command and interrupt ran.
 */
export async function deliverStopCommands(
  store: Db,
  commands: readonly LinearCommand[],
  sessions: ReadonlySet<string>,
  options: {
    notify: (command: LinearCommand) => void;
    interrupt?: (sessionId: string) => Promise<void>;
  },
): Promise<void> {
  const failures: unknown[] = [];
  try {
    for (const command of commands) options.notify(command);
  } catch (error) {
    journalCaught(error, "linear-administration.deliver.notify", null);
    failures.push(error);
  }
  const interruptible: string[] = [];
  for (const id of sessions)
    if (!(await store.run((q) => sessionMergingSteps(q, id)))) interruptible.push(id);
  const results = await Promise.allSettled(
    interruptible.map(async (id) => options.interrupt?.(id)),
  );
  for (const result of results) if (result.status === "rejected") failures.push(result.reason);
  if (failures.length > 0) throw failures[0];
}
