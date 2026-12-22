import { JOB_KIND, ulid } from "../core";
import {
  WORK_SCHEDULE_FREQUENCIES,
  emitJobReady,
  enqueueJobOnceSteps,
  getWorkItemSteps,
  insertWorkScheduleSteps,
  proposalVisibleSteps,
  updateWorkScheduleSteps,
  workScheduleSteps,
  workSchedulesForUserSteps,
  workStartSteps,
  type Db,
  type Job,
  type NewJob,
  type Q,
  type Steps,
  type WorkScheduleFrequency,
  type WorkScheduleRecord,
  type WorkScheduleSnapshot,
} from "../db";
import { actorRefusalSteps, saveWorkSteps, type StartActor, type StartRefusal } from "./start";
import {
  isValidTimeZone,
  localWeekday,
  nextWorkScheduleOccurrence,
  parseLocalTime,
  workScheduleOccurrenceOnLocalDay,
  type WorkScheduleOccurrence,
} from "./schedule-time";

export const WORK_SCHEDULE_QUEUE = JOB_KIND.workSchedule;

/** The saved work key of one occurrence. Safe to retry: the same schedule and day saves one item. */
export function workScheduleOccurrenceKey(scheduleId: string, localDate: string): string {
  return `schedule:${scheduleId}:${localDate}`;
}

function workScheduleJobKey(scheduleId: string, localDate: string): string {
  return `${WORK_SCHEDULE_QUEUE}:${scheduleId}:${localDate}`;
}

function occurrenceJob(
  scheduleId: string,
  occurrence: WorkScheduleOccurrence,
  now: number,
): NewJob {
  return {
    queue: WORK_SCHEDULE_QUEUE,
    jobKey: workScheduleJobKey(scheduleId, occurrence.localDate),
    payload: { scheduleId, localDate: occurrence.localDate },
    runAt: occurrence.at,
    now,
  };
}

/** One schedule as the API returns it, including its next occurrence and why one failed. */
export type WorkScheduleView = {
  id: string;
  itemId: string;
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: string;
  frequency: WorkScheduleFrequency;
  localTime: string;
  timeZone: string;
  state: WorkScheduleRecord["state"];
  nextOccurrence: number | null;
  failureReason: string | null;
  createdAt: number;
  updatedAt: number;
};

export function scheduleView(schedule: WorkScheduleRecord): WorkScheduleView {
  return {
    id: schedule.id,
    itemId: schedule.sourceItemId,
    title: schedule.snapshot.title,
    brief: schedule.snapshot.brief,
    acceptanceCriteria: schedule.snapshot.acceptanceCriteria,
    repository: schedule.snapshot.repository,
    mode: schedule.snapshot.mode,
    frequency: schedule.frequency,
    localTime: schedule.localTime,
    timeZone: schedule.timeZone,
    state: schedule.state,
    nextOccurrence: schedule.nextDueAt,
    failureReason: schedule.failureReason,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
  };
}

export type CreateWorkScheduleInput = {
  actor: StartActor;
  itemId: string;
  version: number;
  frequency: string;
  localTime: string;
  timeZone: string;
  sessionIds?: readonly string[];
  now?: number;
};

export type WorkScheduleResult =
  | { ok: true; schedule: WorkScheduleRecord }
  | { ok: false; refusal: StartRefusal };

type InternalScheduleResult = WorkScheduleResult & { enqueued?: boolean };

export function* createWorkScheduleSteps(
  q: Q,
  input: CreateWorkScheduleInput,
): Steps<InternalScheduleResult> {
  const refuse = (reason: StartRefusal["reason"], message: string) =>
    ({ ok: false, refusal: { reason, message } }) as const;
  const frequency = WORK_SCHEDULE_FREQUENCIES.find((known) => known === input.frequency);
  if (!frequency) return refuse("invalid", "Choose a daily or weekly schedule.");
  const time = parseLocalTime(input.localTime);
  if (!time) return refuse("invalid", "Give the local time as HH:MM, such as 09:30.");
  if (!isValidTimeZone(input.timeZone))
    return refuse("invalid", "Choose a valid IANA time zone, such as Europe/Berlin.");
  if (!input.itemId.trim()) return refuse("invalid", "Choose a saved proposal to schedule.");
  if (!Number.isInteger(input.version) || input.version < 0)
    return refuse("invalid", "Send the proposal version you saw.");
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return { ok: false, refusal: actor };
  const start = yield* workStartSteps(q, input.itemId);
  const item = yield* getWorkItemSteps(q, input.itemId);
  if (
    start === null ||
    item === null ||
    start.workspaceId !== input.actor.workspaceId ||
    !(yield* proposalVisibleSteps(q, input.itemId, input.sessionIds ?? []))
  )
    return refuse("not_found", "Paws has no such work in this workspace.");
  if (item.state !== "proposed" || start.startedAt !== null)
    return refuse("not_proposed", "Only work that has not started can be scheduled.");
  if (start.version !== input.version)
    return refuse("changed", "The work changed after you looked at it. Check it again first.");
  const brief = item.brief?.issue;
  if (!brief) return refuse("not_proposed", "Only a saved brief can be scheduled.");
  const snapshot: WorkScheduleSnapshot = {
    title: item.title,
    brief: brief.description ?? "",
    acceptanceCriteria: brief.acceptanceCriteria ?? null,
    repository: start.repository,
    mode: start.mode,
  };
  const now = input.now ?? Date.now();
  const weekday = localWeekday(now, input.timeZone);
  const next = nextWorkScheduleOccurrence({
    frequency,
    localTime: time.text,
    timeZone: input.timeZone,
    weekday,
    after: now,
  });
  if (!next) return refuse("invalid", "Paws could not find a next occurrence for that schedule.");
  const id = ulid(now);
  const schedule = yield* insertWorkScheduleSteps(q, {
    id,
    workspaceId: input.actor.workspaceId,
    userId: input.actor.userId,
    sourceItemId: input.itemId,
    sourceVersion: input.version,
    snapshot,
    frequency,
    localTime: time.text,
    timeZone: input.timeZone,
    weekday,
    nextDueAt: next.at,
    now,
  });
  const job = yield* enqueueJobOnceSteps(q, occurrenceJob(id, next, now));
  return { ok: true, schedule, enqueued: job.inserted };
}

export async function createWorkSchedule(
  store: Db,
  input: CreateWorkScheduleInput,
): Promise<WorkScheduleResult> {
  const outcome = await store.transaction(function* (q) {
    const result = yield* createWorkScheduleSteps(q, input);
    return { result, enqueued: result.ok && result.enqueued === true };
  });
  if (outcome.enqueued) emitJobReady(store);
  if (!outcome.result.ok) return outcome.result;
  return { ok: true, schedule: outcome.result.schedule };
}

export type UpdateWorkScheduleInput = {
  actor: StartActor;
  id: string;
  action: "pause" | "resume" | "end";
  now?: number;
};

export type UpdateWorkScheduleResult =
  | { ok: true; schedule: WorkScheduleRecord }
  | { ok: false; refusal: StartRefusal };

type InternalUpdateResult = UpdateWorkScheduleResult & { enqueued?: boolean };

function* changeWorkScheduleSteps(
  q: Q,
  input: UpdateWorkScheduleInput,
): Steps<InternalUpdateResult> {
  const refuse = (reason: StartRefusal["reason"], message: string) =>
    ({ ok: false, refusal: { reason, message } }) as const;
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return { ok: false, refusal: actor };
  const schedule = yield* workScheduleSteps(q, input.id, true);
  if (
    schedule === null ||
    schedule.workspaceId !== input.actor.workspaceId ||
    schedule.userId !== input.actor.userId
  )
    return refuse("not_found", "Paws has no such schedule.");
  const now = input.now ?? Date.now();
  if (input.action === "pause") {
    if (schedule.state === "ended")
      return refuse("not_proposed", "This schedule has ended and cannot be paused.");
    if (schedule.state === "paused") return { ok: true, schedule };
    const updated = yield* updateWorkScheduleSteps(q, schedule.id, {
      state: "paused",
      nextDueAt: null,
      updatedAt: now,
    });
    return { ok: true, schedule: updated! };
  }
  if (input.action === "end") {
    if (schedule.state === "ended") return { ok: true, schedule };
    const updated = yield* updateWorkScheduleSteps(q, schedule.id, {
      state: "ended",
      nextDueAt: null,
      updatedAt: now,
    });
    return { ok: true, schedule: updated! };
  }
  if (schedule.state === "ended")
    return refuse("not_proposed", "This schedule has ended and cannot be resumed.");
  if (schedule.state === "active") return { ok: true, schedule };
  const next = nextWorkScheduleOccurrence({
    frequency: schedule.frequency,
    localTime: schedule.localTime,
    timeZone: schedule.timeZone,
    weekday: schedule.weekday,
    after: now,
  });
  if (!next) return refuse("invalid", "Paws could not find a next occurrence for that schedule.");
  const updated = yield* updateWorkScheduleSteps(q, schedule.id, {
    state: "active",
    nextDueAt: next.at,
    updatedAt: now,
  });
  const job = yield* enqueueJobOnceSteps(q, occurrenceJob(schedule.id, next, now));
  return { ok: true, schedule: updated!, enqueued: job.inserted };
}

export async function updateWorkSchedule(
  store: Db,
  input: UpdateWorkScheduleInput,
): Promise<UpdateWorkScheduleResult> {
  const outcome = await store.transaction(function* (q) {
    const result = yield* changeWorkScheduleSteps(q, input);
    return { result, enqueued: result.ok && result.enqueued === true };
  });
  if (outcome.enqueued) emitJobReady(store);
  if (!outcome.result.ok) return outcome.result;
  return { ok: true, schedule: outcome.result.schedule };
}

export async function listWorkSchedules(
  store: Db,
  workspaceId: string,
  userId: string,
): Promise<WorkScheduleRecord[]> {
  return store.run((q) => workSchedulesForUserSteps(q, workspaceId, userId));
}

export type WorkScheduleRunResult = {
  status: "created" | "existing" | "refused" | "skipped" | "missing";
  scheduleId: string;
  itemId?: string;
  refusal?: StartRefusal;
  nextOccurrence?: number | null;
};

type InternalRunResult = { result: WorkScheduleRunResult; enqueued: boolean };

function* runWorkScheduleSteps(
  q: Q,
  input: { scheduleId: string; now: number },
): Steps<InternalRunResult> {
  const schedule = yield* workScheduleSteps(q, input.scheduleId, true);
  if (schedule === null)
    return { result: { status: "missing", scheduleId: input.scheduleId }, enqueued: false };
  if (schedule.state !== "active")
    return { result: { status: "skipped", scheduleId: schedule.id }, enqueued: false };
  const now = input.now;
  const recurrence = {
    frequency: schedule.frequency,
    localTime: schedule.localTime,
    timeZone: schedule.timeZone,
    weekday: schedule.weekday,
  };
  const today = workScheduleOccurrenceOnLocalDay(recurrence, now);
  // Skip missed dates older than today: an occurrence only runs on its own local day at or
  // after its local time, and a schedule that was offline catches up with today alone.
  const occurrence = today !== null && today.at <= now ? today : null;
  if (occurrence === null) {
    const next = nextWorkScheduleOccurrence({ ...recurrence, after: now });
    const updated = yield* updateWorkScheduleSteps(q, schedule.id, {
      ...(next ? { nextDueAt: next.at } : { state: "ended", nextDueAt: null }),
      updatedAt: now,
    });
    let enqueued = false;
    if (next) {
      const job = yield* enqueueJobOnceSteps(q, occurrenceJob(schedule.id, next, now));
      enqueued = job.inserted;
    }
    return {
      result: {
        status: "skipped",
        scheduleId: schedule.id,
        nextOccurrence: updated?.nextDueAt ?? null,
      },
      enqueued,
    };
  }
  const saved = yield* saveWorkSteps(q, {
    actor: { workspaceId: schedule.workspaceId, userId: schedule.userId },
    title: schedule.snapshot.title,
    brief: schedule.snapshot.brief,
    acceptanceCriteria: schedule.snapshot.acceptanceCriteria,
    repository: schedule.snapshot.repository,
    mode: schedule.snapshot.mode,
    idempotencyKey: workScheduleOccurrenceKey(schedule.id, occurrence.localDate),
    needsApproval: false,
    now,
  });
  const next = nextWorkScheduleOccurrence({ ...recurrence, after: occurrence.at });
  const updated = yield* updateWorkScheduleSteps(q, schedule.id, {
    ...(next ? { nextDueAt: next.at } : { state: "ended", nextDueAt: null }),
    failureReason: saved.ok ? null : saved.refusal.message,
    updatedAt: now,
  });
  let enqueued = false;
  if (next) {
    const job = yield* enqueueJobOnceSteps(q, occurrenceJob(schedule.id, next, now));
    enqueued = job.inserted;
  }
  const nextOccurrence = updated?.nextDueAt ?? null;
  if (!saved.ok)
    return {
      result: {
        status: "refused",
        scheduleId: schedule.id,
        refusal: saved.refusal,
        nextOccurrence,
      },
      enqueued,
    };
  return {
    result: {
      status: saved.created ? "created" : "existing",
      scheduleId: schedule.id,
      itemId: saved.item.id,
      nextOccurrence,
    },
    enqueued,
  };
}

/** Create this schedule's proposal for its current local occurrence, at most once per date. */
export async function runWorkScheduleOccurrence(
  store: Db,
  input: { scheduleId: string; now?: number },
): Promise<WorkScheduleRunResult> {
  const now = input.now ?? Date.now();
  const outcome = await store.transaction((q) =>
    runWorkScheduleSteps(q, { scheduleId: input.scheduleId, now }),
  );
  if (outcome.enqueued) emitJobReady(store);
  return outcome.result;
}

/** The job handler that runs one due schedule occurrence. */
export function workScheduleJobHandler(
  store: Db,
  now: () => number = Date.now,
): (job: Job) => Promise<void> {
  return async (job) => {
    const payload = job.payload as { scheduleId?: unknown } | null;
    if (typeof payload?.scheduleId !== "string") return;
    await runWorkScheduleOccurrence(store, { scheduleId: payload.scheduleId, now: now() });
  };
}
