import type { IssueVmState } from "../core";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Q, Steps } from "./db";
import type { IssueVm } from "./issue-vms";
import { SLOT_WORK_KINDS, TEARDOWN_UNRESOLVED } from "./runner-capacity";

const ON_STATES = ["awake", "unknown"] as const satisfies readonly IssueVmState[];

export type OvertimeIssueVm = {
  vm: IssueVm;
  // Why: The VM's last turn, when its command has expired and Paws knows of no end to it.
  turn: { runId: string; expiresAt: number } | null;
};

export function* startIssueVmSleepClocksSteps(q: Q, now: number) {
  const { issueVm: v } = q.t;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ wantAt: now })
      .where(and(eq(v.want, "asleep"), isNull(v.wantAt), inArray(v.state, ON_STATES))),
  );
}

export function* setIssueVmAnswersSinceSteps(q: Q, input: { id: string; since: number | null }) {
  const { issueVm: v } = q.t;
  yield* q.exec(q.orm.update(v).set({ answersSince: input.since }).where(eq(v.id, input.id)));
}

/* Why: The VMs that are on although Paws wants them asleep, or whose last turn is past its time. */
export function* overtimeIssueVmsSteps(
  q: Q,
  input: { now: number; id?: string },
): Steps<OvertimeIssueVm[]> {
  const { issueVm: v } = q.t;
  const w = alias(q.t.runnerWork, "w");
  const c = alias(q.t.runnerCommand, "c");
  const rows = yield* q.all(
    q.orm
      .select({ vm: v, runId: w.runId, expiresAt: c.expiresAt })
      .from(v)
      .leftJoin(
        w,
        and(
          eq(w.runnerId, v.runnerId),
          sql`NOT EXISTS (SELECT 1 FROM runner_result r WHERE r.run_id = ${w.runId}
            AND r.generation = ${w.generation} AND r.command_id = ${w.commandId})`,
          or(isNull(w.endedAt), sql.raw(TEARDOWN_UNRESOLVED)),
          sql`EXISTS (SELECT 1 FROM runner_command own WHERE own.id = ${w.commandId}
            AND own.kind IN ${SLOT_WORK_KINDS} AND own.expires_at <= ${input.now}
            AND NOT EXISTS (SELECT 1 FROM runner_work later_work
              JOIN runner_command later ON later.id = later_work.command_id
              WHERE later_work.runner_id = ${w.runnerId} AND later.kind IN ${SLOT_WORK_KINDS}
                AND later.ordinal > own.ordinal))`,
        ),
      )
      .leftJoin(c, eq(c.id, w.commandId))
      .where(
        and(
          inArray(v.state, ON_STATES),
          or(eq(v.want, "asleep"), isNotNull(c.id)),
          input.id === undefined ? undefined : eq(v.id, input.id),
        ),
      )
      .orderBy(v.id),
  );
  return rows.map(({ vm, runId, expiresAt }) => ({
    vm: vm as IssueVm,
    turn: runId === null || expiresAt === null ? null : { runId, expiresAt },
  }));
}
