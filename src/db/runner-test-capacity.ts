import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export const RUNNER_TEST_RESERVE = { cpus: 2, memoryGb: 4 } as const;
export type TestCapacity = { cpus: number; memoryGb: number };
/* Invariant: What the largest test of a Closeout takes, with the checks that ask for it. */
export type TestNeed = TestCapacity & { checks: string[] };

export function* runnerTestCapacitySteps(q: Q, runnerId: string): Steps<TestCapacity> {
  const { runnerHostStatus: host } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ cpuCount: host.cpuCount, memoryBytes: host.memoryTotalBytes })
      .from(host)
      .where(eq(host.runnerId, runnerId)),
  );
  return {
    cpus: row?.cpuCount == null ? 4 : Math.max(0, row.cpuCount - RUNNER_TEST_RESERVE.cpus),
    memoryGb:
      row?.memoryBytes == null
        ? 8
        : Math.max(
            0,
            Math.floor((row.memoryBytes / 1024 ** 3 - RUNNER_TEST_RESERVE.memoryGb) * 10) / 10,
          ),
  };
}
