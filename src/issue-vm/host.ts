import { setTimeout as delay } from "node:timers/promises";
import {
  closeIssueVmAwakeSteps,
  hostIssueVmUnitSteps,
  runnerStandingSteps,
  updateLiveIssueVmStateSteps,
  vmHostDisksSteps,
  type Db,
  type HostIssueVmUnit,
} from "../db";
import type { IssueVmDriver, IssueVmFound } from "./lifecycle";

export type HostIssueVmDriverOptions = {
  store: Db;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const POLL_MS = 2_000;
const STALE_MS = 120_000;
const DELETE_MS = 120_000;
const GONE = ["deleting", "deleted", "failed"];

export function createHostIssueVmDriver(options: HostIssueVmDriverOptions): IssueVmDriver {
  const { store } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));

  async function unit(id: string): Promise<HostIssueVmUnit & { hostRunnerId: string }> {
    const row = await store.run((q) => hostIssueVmUnitSteps(q, id));
    if (row === null) throw new Error(`There is no issue VM ${id}`);
    if (row.hostRunnerId === null) throw new Error(`Issue VM ${id} has no VM host`);
    return { ...row, hostRunnerId: row.hostRunnerId };
  }

  // Invariant: Until the host reports the unit running (or stopped) after now. To create, also until the VM's runner enrolled.
  async function until(
    id: string,
    signal: AbortSignal,
    running: boolean,
    { enrolled = false, diskGone = false } = {},
  ) {
    const since = now();
    for (;;) {
      signal.throwIfAborted();
      const row = await unit(id);
      if (enrolled && row.failure) throw new Error(row.failure);
      const report = diskGone
        ? await store.run((q) => vmHostDisksSteps(q, row.hostRunnerId))
        : null;
      if (
        row.unitSeenAt !== null &&
        row.unitSeenAt >= since &&
        row.unitRunning === running &&
        (!enrolled || row.runnerId !== null) &&
        (!diskGone || (report !== null && report.reportedAt >= since && !report.disks.includes(id)))
      )
        return;
      await wait(POLL_MS, signal);
    }
  }

  async function hostGone(hostRunnerId: string) {
    const standing = await store.run((q) => runnerStandingSteps(q, hostRunnerId));
    return standing === null || standing.revokedAt !== null;
  }

  return {
    create: (id, call) => until(id, call.signal, true, { enrolled: true }),
    wake: (id, call) => until(id, call.signal, true),
    sleep: (id, call) => until(id, call.signal, false),
    async delete(id, call) {
      const { hostRunnerId, state } = await unit(id);
      const at = now();
      await store.transaction(function* (q) {
        // Why: The sweep asks for a VM that is deleting already. A failed VM stays failed, because its item may still wait for a replacement.
        if (!GONE.includes(state)) {
          const set = { id, generation: call.generation, state: "deleting", now: at } as const;
          if (!(yield* updateLiveIssueVmStateSteps(q, set)))
            throw new Error(`Issue VM ${id} changed before its delete began`);
        }
        yield* closeIssueVmAwakeSteps(q, { issueVmId: id, now: at });
      });
      if (await hostGone(hostRunnerId)) return;
      const timeout = AbortSignal.timeout(DELETE_MS);
      try {
        await until(id, AbortSignal.any([call.signal, timeout]), false, { diskGone: true });
      } catch (error) {
        if (!timeout.aborted) throw error;
        throw new Error(
          `The VM host has not reported issue VM ${id} stopped with its disk removed`,
          { cause: error },
        );
      }
    },
    async reconcile(id): Promise<IssueVmFound> {
      const row = await store.run((q) => hostIssueVmUnitSteps(q, id));
      if (row === null || row.hostRunnerId === null) return "missing";
      if (await hostGone(row.hostRunnerId)) return "missing";
      if (row.unitSeenAt === null || now() - row.unitSeenAt > STALE_MS)
        throw new Error(`The VM host has not reported issue VM ${id} recently`);
      if (row.unitRunning) return "awake";
      return GONE.includes(row.state) ? "missing" : "asleep";
    },
  };
}
