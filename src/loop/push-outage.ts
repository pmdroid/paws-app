import { hostAddress } from "../core";
import { isCodeHostError } from "../plugins";
import {
  releasePushOutageJobsSteps,
  endPushOutageSteps,
  getJobSteps,
  getPushOutageSteps,
  getWorkItemSteps,
  listPushOutagesSteps,
  parkLeasedJobSteps,
  saveMergeWaitSteps,
  recordPushOutageSteps,
  setPushOutageQuestionSteps,
  takePushOutageProbeSteps,
  updateWaitSteps,
  type Db,
  type Q,
  type Steps,
  type Job,
  type PushOutage,
} from "../db";
import { PushOutageError, pushOutageProbeDelayMs } from "../git";
import { journal } from "../journal";
import { cancelQuestionSteps, getQuestionSteps } from "../questions";
import { askSteps } from "./operations";

export const PUSH_OUTAGE_QUESTION_MS = 60 * 60_000;
export const PUSH_OUTAGE_HOLD_MS = 60 * 60_000;

export function pushOutageBanner(outage: PushOutage): string {
  return `GitHub refuses pushes from the Paws app since ${new Date(outage.startedAt).toISOString()}. Pushes wait and retry.`;
}

export function* holdPushSteps(q: Q, repository: string, jobId: number | null): Steps<void> {
  const outage = yield* getPushOutageSteps(q, repository);
  if (outage === null || jobId === null || outage.probeJobId === jobId) return;
  if (outage.probeJobId !== null && (yield* jobLiveSteps(q, outage.probeJobId)))
    throw new PushOutageError(["push"], outage.lastError, true);
  yield* takePushOutageProbeSteps(q, repository, jobId);
}

export async function holdPush(store: Db, repository: string, jobId: number | null): Promise<void> {
  await store.transaction((q) => holdPushSteps(q, repository, jobId));
}

export async function pushRefused(
  store: Db,
  input: {
    repository: string;
    error: PushOutageError;
    jobId: number | null;
    installationUrl: string | null;
    now: number;
  },
): Promise<PushOutage | null> {
  return await store.transaction(function* (q) {
    const current = yield* getPushOutageSteps(q, input.repository);
    if (input.error.held) return current;
    const outage = yield* recordPushOutageSteps(q, {
      repository: input.repository,
      error: scrubTokens(input.error.stderr.trim()).slice(0, 4096),
      jobId: input.jobId,
      installationUrl: input.installationUrl,
      now: input.now,
      delayMs: pushOutageProbeDelayMs,
    });
    if (current === null)
      journal(`push outage on ${input.repository}: ${outage.lastError.split("\n")[0] ?? ""}`);
    return outage;
  });
}

export async function parkForPushOutage(
  store: Db,
  job: Job,
  outage: PushOutage,
  now: number,
): Promise<"parked" | "lost"> {
  const payload =
    typeof job.payload === "object" && job.payload !== null && !Array.isArray(job.payload)
      ? { ...(job.payload as Record<string, unknown>) }
      : {};
  delete payload.ciWaitChecks;
  return store.transaction(function* (q): Steps<"parked" | "lost"> {
    const current = yield* getPushOutageSteps(q, outage.repository, true);
    const probe = current?.probeJobId === job.id;
    const runAt = current === null ? now : probe ? current.nextProbeAt : now + PUSH_OUTAGE_HOLD_MS;
    if (current) payload.pushOutage = current.repository;
    else delete payload.pushOutage;
    const ok = yield* parkLeasedJobSteps(q, job, {
      runAt,
      payload,
      attempts: job.attempts - 1,
      now,
    });
    if (!ok) return "lost";
    if (current && typeof payload.itemId === "string") {
      const message = probe
        ? `${pushOutageBanner(current)} Next try at ${new Date(current.nextProbeAt).toISOString()}.`
        : pushOutageBanner(current);
      const wait = yield* saveMergeWaitSteps(
        q,
        payload.itemId,
        "push_outage",
        message,
        now,
        runAt,
        { repository: current.repository },
      );
      yield* updateWaitSteps(q, wait, { deadlineAt: runAt, atDeadline: "retry" });
    }
    return "parked";
  });
}

export async function pushWorked(
  store: Db,
  repository: string,
  now: number,
): Promise<PushOutage | null> {
  const ended = await store.transaction(function* (q) {
    const outage = yield* endPushOutageSteps(q, repository);
    if (outage === null) return null;
    yield* releasePushOutageJobsSteps(q, repository, now);
    if (outage.questionId !== null) yield* cancelQuestionSteps(q, outage.questionId, now);
    return outage;
  });
  if (ended) journal(`push outage on ${repository} ended`);
  return ended;
}

export async function askAboutPushOutage(
  store: Db,
  repository: string,
  now: number,
): Promise<"asked" | "not_yet" | "already" | "no_session"> {
  return await store.transaction(function* (q) {
    const outage = yield* getPushOutageSteps(q, repository);
    if (outage === null || now - outage.startedAt < PUSH_OUTAGE_QUESTION_MS) return "not_yet";
    if (outage.questionId !== null) return "already";
    let open = false;
    for (const entry of yield* listPushOutagesSteps(q)) {
      const question = entry.questionId ? yield* getQuestionSteps(q, entry.questionId) : null;
      if (question?.status === "open" || question?.status === "queued") open = true;
    }
    if (open) return "already";
    const probe = outage.probeJobId === null ? null : yield* getJobSteps(q, outage.probeJobId);
    const itemId =
      probe && typeof (probe.payload as { itemId?: unknown } | null)?.itemId === "string"
        ? (probe.payload as { itemId: string }).itemId
        : null;
    const item = itemId ? yield* getWorkItemSteps(q, itemId) : null;
    if (!item || item.cancelRequested) return "no_session";
    const asked = yield* askSteps(
      q,
      {
        itemId: item.id,
        runId: item.currentRunId,
        sessionId: item.sessionId,
        workspace: true,
      },
      "push-outage",
      pushOutageQuestion(outage),
      { reason: "push_outage", now },
    );
    yield* setPushOutageQuestionSteps(q, repository, asked.question.id);
    return "asked";
  });
}

export function pushOutageQuestion(outage: PushOutage): string {
  const since = new Date(outage.startedAt).toISOString();
  const check = outage.installationUrl
    ? `[the Paws App's installation settings](${outage.installationUrl})`
    : "the Paws App's installation settings on GitHub";
  return [
    `GitHub has refused every push from the Paws app to ${outage.repository} since ${since}. Pushes for this workspace wait and retry; no task fails because of it.`,
    `Please check ${check}: its repository access and its Contents permission. This question closes by itself once a push works again.`,
    "Last error from GitHub:",
    "```",
    outage.lastError,
    "```",
  ].join("\n\n");
}

export function installationSettingsUrl(installationId: string): string | null {
  return hostAddress("connection", { id: installationId });
}

function scrubTokens(text: string): string {
  return text.replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted]");
}

function* jobLiveSteps(q: Q, jobId: number): Steps<boolean> {
  const job = yield* getJobSteps(q, jobId);
  return job?.status === "pending" || job?.status === "running";
}

export function pushOutageCause(error: unknown): PushOutageError | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth++) {
    if (current instanceof PushOutageError) return current;
    if (isCodeHostError(current) && current.code === "push_outage")
      return new PushOutageError(["push"], current.message);
    current = current.cause;
  }
  return null;
}
