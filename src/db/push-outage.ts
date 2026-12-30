import { and, asc, eq, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
import { type Q, type Steps, type Db } from "./db";
import { jsonField } from "./json-text";
import { least } from "./pull-comments";

export type PushOutage = {
  repository: string;
  startedAt: number;
  lastError: string;
  lastFailedAt: number;
  failedProbes: number;
  nextProbeAt: number;
  probeJobId: number | null;
  installationUrl: string | null;
  questionId: string | null;
};

export function* getPushOutageSteps(
  q: Q,
  repository: string,
  lock = false,
): Steps<PushOutage | null> {
  const { pushOutage } = q.t;
  const select = q.orm.select().from(pushOutage).where(eq(pushOutage.repository, repository));
  return (yield* q.one(lock ? select.for("update") : select)) ?? null;
}

export async function getPushOutage(store: Db, repository: string): Promise<PushOutage | null> {
  return store.run((q) => getPushOutageSteps(q, repository));
}

export function* listPushOutagesSteps(q: Q): Steps<PushOutage[]> {
  const { pushOutage } = q.t;
  return yield* q.all(
    q.orm.select().from(pushOutage).orderBy(asc(pushOutage.startedAt), asc(pushOutage.repository)),
  );
}

type PushOutageRefusal = {
  repository: string;
  error: string;
  jobId: number | null;
  installationUrl: string | null;
  now: number;
  delayMs: (failedProbes: number) => number;
};

export function* recordPushOutageSteps(q: Q, input: PushOutageRefusal): Steps<PushOutage> {
  const { pushOutage } = q.t;
  const current = yield* getPushOutageSteps(q, input.repository);
  const failedProbes = current === null ? 0 : current.failedProbes + 1;
  yield* q.exec(
    q.orm
      .insert(pushOutage)
      .values({
        repository: input.repository,
        startedAt: input.now,
        lastError: input.error,
        lastFailedAt: input.now,
        failedProbes,
        nextProbeAt: input.now + input.delayMs(failedProbes),
        probeJobId: input.jobId,
        installationUrl: input.installationUrl,
      })
      .onConflictDoUpdate({
        target: pushOutage.repository,
        set: {
          lastError: sql`excluded.last_error`,
          lastFailedAt: sql`excluded.last_failed_at`,
          failedProbes: sql`excluded.failed_probes`,
          nextProbeAt: sql`excluded.next_probe_at`,
          probeJobId: sql`excluded.probe_job_id`,
          installationUrl: sql`COALESCE(excluded.installation_url, ${pushOutage.installationUrl})`,
        },
      }),
  );
  return (yield* getPushOutageSteps(q, input.repository))!;
}

export async function recordPushOutage(store: Db, input: PushOutageRefusal): Promise<PushOutage> {
  return store.run((q) => recordPushOutageSteps(q, input));
}

export function* takePushOutageProbeSteps(q: Q, repository: string, jobId: number) {
  const { pushOutage } = q.t;
  yield* q.exec(
    q.orm
      .update(pushOutage)
      .set({ probeJobId: jobId })
      .where(eq(pushOutage.repository, repository)),
  );
}

export function* setPushOutageQuestionSteps(q: Q, repository: string, questionId: string | null) {
  const { pushOutage } = q.t;
  yield* q.exec(
    q.orm.update(pushOutage).set({ questionId }).where(eq(pushOutage.repository, repository)),
  );
}

export function* endPushOutageSteps(q: Q, repository: string): Steps<PushOutage | null> {
  const { pushOutage } = q.t;
  const [current] = yield* q.all(
    q.orm.delete(pushOutage).where(eq(pushOutage.repository, repository)).returning(),
  );
  return current ?? null;
}

export function* releasePushOutageJobsSteps(q: Q, repository: string, now: number): Steps<void> {
  const { job, waitRecord } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ runAt: least(q, sql`${job.runAt}`, sql`${now}`) })
      .where(
        and(
          eq(job.queue, JOB_KIND.merge),
          eq(job.status, "pending"),
          eq(jsonField(job.payload, "pushOutage"), repository),
        ),
      ),
  );
  yield* q.exec(
    q.orm
      .delete(waitRecord)
      .where(
        and(
          eq(waitRecord.reason, "push_outage"),
          eq(jsonField(waitRecord.detail, "repository"), repository),
        ),
      ),
  );
}
