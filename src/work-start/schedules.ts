import { CODE_CHANGES_ONLY, JOB_KIND, ulid } from "../core";
import * as db from "../db";
import { actorRefusalSteps, saveWorkSteps, type StartActor, type StartRefusal } from "./start";

type Frequency = "daily" | "weekly";
type Occurrence = { localDate: string; at: number };
type Recurrence = { frequency: Frequency; localTime: string; timeZone: string; weekday: number };
type LocalTime = { hour: number; minute: number; text: string };

function localParts(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const v = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const [year, month, day, hour, minute, second] = [
    "year",
    "month",
    "day",
    "hour",
    "minute",
    "second",
  ].map(v);
  return {
    year: year!,
    month: month!,
    day: day!,
    hour: hour! % 24,
    minute: minute!,
    second: second!,
  };
}

function validTimeZone(timeZone: string): boolean {
  if (timeZone.trim() !== timeZone || timeZone.length === 0) return false;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
    return resolved === timeZone && !/^[+-]/.test(timeZone);
  } catch {
    return false;
  }
}

function parseTime(value: string): LocalTime | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  return { hour, minute: Number(match[2]), text: `${String(hour).padStart(2, "0")}:${match[2]}` };
}

const localDay = (instant: number, timeZone: string) => {
  const { year, month, day } = localParts(instant, timeZone);
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
};
const dateText = (y: number, m: number, d: number) =>
  `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

function offsetMs(timeZone: string, instant: number): number {
  const p = localParts(instant, timeZone);
  return (
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) -
    Math.floor(instant / 1000) * 1000
  );
}

function instantOf(
  timeZone: string,
  day: { year: number; month: number; day: number },
  hour: number,
  minute: number,
): number | null {
  const wall = Date.UTC(day.year, day.month - 1, day.day, hour, minute);
  const offsets = new Set(
    [-24, 0, 24].map((hours) => offsetMs(timeZone, wall + hours * 3_600_000)),
  );
  const matches: number[] = [];
  for (const offset of offsets) {
    const at = wall - offset;
    const p = localParts(at, timeZone);
    if (
      [p.year, p.month, p.day, p.hour, p.minute, p.second].join() ===
      [day.year, day.month, day.day, hour, minute, 0].join()
    )
      matches.push(at);
  }
  return matches.length === 0 ? null : Math.min(...matches);
}

function nextOccurrence(input: Recurrence & { after: number }): Occurrence | null {
  const time = parseTime(input.localTime);
  if (!time) return null;
  const start = localDay(input.after, input.timeZone);
  const startUtc = Date.UTC(start.year, start.month - 1, start.day);
  for (let offset = 0; offset <= 400; offset++) {
    const date = new Date(startUtc + offset * 86_400_000);
    if (input.frequency === "weekly" && date.getUTCDay() !== input.weekday) continue;
    const day = {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
    const at = instantOf(input.timeZone, day, time.hour, time.minute);
    if (at !== null && at > input.after)
      return { localDate: dateText(day.year, day.month, day.day), at };
  }
  return null;
}

function occurrenceOnDay(input: Recurrence, now: number): Occurrence | null {
  const time = parseTime(input.localTime);
  if (!time) return null;
  const day = localDay(now, input.timeZone);
  if (input.frequency === "weekly" && day.weekday !== input.weekday) return null;
  const at = instantOf(input.timeZone, day, time.hour, time.minute);
  return at === null ? null : { localDate: dateText(day.year, day.month, day.day), at };
}

const QUEUE = JOB_KIND.workSchedule;
const SCHEDULE_WITHOUT_CODE =
  "This schedule asked for a question, a plan or a file. Paws only makes code changes now, so the schedule ended.";
const refuse = (reason: StartRefusal["reason"], message: string) =>
  ({ ok: false, refusal: { reason, message } }) as const;
const recurrenceOf = (s: db.WorkScheduleRecord): Recurrence => ({
  frequency: s.frequency as Frequency,
  localTime: s.localTime,
  timeZone: s.timeZone,
  weekday: s.weekday,
});

function occurrenceJob(scheduleId: string, occurrence: Occurrence, now: number): db.NewJob {
  return {
    queue: QUEUE,
    jobKey: `${QUEUE}:${scheduleId}:${occurrence.localDate}`,
    payload: { scheduleId, localDate: occurrence.localDate },
    runAt: occurrence.at,
    now,
  };
}

export const scheduleView = (s: db.WorkScheduleRecord) => ({ ...s, itemId: s.sourceItemId });

export async function createWorkSchedule(
  store: db.Db,
  input: {
    actor: StartActor;
    itemId: string;
    version: number;
    frequency: string;
    localTime: string;
    timeZone: string;
    sessionIds?: readonly string[];
    now?: number;
  },
) {
  const result = await store.transaction(function* (q) {
    const frequency = (["daily", "weekly"] as const).find((known) => known === input.frequency);
    if (!frequency) return refuse("invalid", "Choose a daily or weekly schedule.");
    const time = parseTime(input.localTime);
    if (!time) return refuse("invalid", "Give the local time as HH:MM, such as 09:30.");
    if (!validTimeZone(input.timeZone))
      return refuse("invalid", "Choose a valid IANA time zone, such as Europe/Berlin.");
    const actor = yield* actorRefusalSteps(q, input.actor);
    if (actor) return { ok: false as const, refusal: actor };
    const start = yield* db.workStartSteps(q, input.itemId, true);
    const item = yield* db.getWorkItemSteps(q, input.itemId);
    if (
      start === null ||
      item === null ||
      start.workspaceId !== input.actor.workspaceId ||
      !(yield* db.proposalVisibleSteps(q, input.itemId, input.sessionIds ?? []))
    )
      return refuse("not_found", "Paws has no such work in this workspace.");
    if (item.state !== "proposed" || start.startedAt !== null)
      return refuse("not_proposed", "Only work that has not started can be scheduled.");
    if (start.version !== input.version)
      return refuse("changed", "The work changed after you looked at it. Check it again first.");
    if (start.withoutCode) return refuse("invalid", CODE_CHANGES_ONLY);
    if (
      item.issue != null ||
      (yield* db.filedIssueOriginsSteps(q, db.ITEM_DEPENDENCY, item.id)).length
    )
      return refuse("not_found", "Choose a standalone native saved proposal.");
    const brief = item.brief?.issue;
    if (!brief) return refuse("not_proposed", "Only a saved brief can be scheduled.");
    const now = input.now ?? Date.now();
    const recurrence = {
      frequency,
      localTime: time.text,
      timeZone: input.timeZone,
      weekday: localDay(now, input.timeZone).weekday,
    };
    const next = nextOccurrence({ ...recurrence, after: now });
    if (!next) return refuse("invalid", "Paws could not find a next occurrence for that schedule.");
    const id = ulid(now);
    const schedule = yield* db.insertWorkScheduleSteps(q, {
      ...recurrence,
      id,
      workspaceId: input.actor.workspaceId,
      userId: input.actor.userId,
      sourceItemId: input.itemId,
      title: item.title,
      brief: brief.description ?? "",
      acceptanceCriteria: brief.acceptanceCriteria ?? null,
      repository: start.repository,
      nextOccurrence: next.at,
    });
    yield* db.enqueueJobOnceSteps(q, occurrenceJob(id, next, now));
    return { ok: true as const, schedule };
  });
  if (result.ok) db.emitJobReady(store);
  return result;
}

export async function updateWorkSchedule(
  store: db.Db,
  input: { actor: StartActor; id: string; action: "pause" | "resume" | "end"; now?: number },
) {
  const result = await store.transaction(function* (q) {
    const actor = yield* actorRefusalSteps(q, input.actor);
    if (actor) return { ok: false as const, refusal: actor };
    const s = yield* db.workScheduleSteps(q, input.id, true);
    if (s === null || s.workspaceId !== input.actor.workspaceId || s.userId !== input.actor.userId)
      return refuse("not_found", "Paws has no such schedule.");
    if (s.state === "ended" && input.action !== "end")
      return refuse(
        "not_proposed",
        `This schedule has ended and cannot be ${input.action === "pause" ? "paused" : "resumed"}.`,
      );
    if (
      (input.action === "pause" && s.state === "paused") ||
      (input.action === "resume" && s.state === "active") ||
      (input.action === "end" && s.state === "ended")
    )
      return { ok: true as const, schedule: s };
    const now = input.now ?? Date.now();
    const next =
      input.action === "resume" ? nextOccurrence({ ...recurrenceOf(s), after: now }) : null;
    if (input.action === "resume" && !next)
      return refuse("invalid", "Paws could not find a next occurrence for that schedule.");
    const state = input.action === "pause" ? "paused" : input.action === "end" ? "ended" : "active";
    const updated = yield* db.updateWorkScheduleSteps(q, s.id, {
      state,
      nextOccurrence: next?.at ?? null,
    });
    if (next) yield* db.enqueueJobOnceSteps(q, occurrenceJob(s.id, next, now));
    return { ok: true as const, schedule: updated! };
  });
  if (result.ok) db.emitJobReady(store);
  return result;
}

export const listWorkSchedules = (
  store: db.Db,
  workspaceId: string,
  userId: string,
): Promise<db.WorkScheduleRecord[]> =>
  store.run((q) => db.workSchedulesForUserSteps(q, workspaceId, userId));

function* advance(
  q: db.Q,
  schedule: db.WorkScheduleRecord,
  next: Occurrence | null,
  now: number,
  failureReason?: string | null,
) {
  const updated = yield* db.updateWorkScheduleSteps(q, schedule.id, {
    ...(next ? { nextOccurrence: next.at } : { state: "ended" as const, nextOccurrence: null }),
    ...(failureReason !== undefined ? { failureReason } : {}),
  });
  if (next) yield* db.enqueueJobOnceSteps(q, occurrenceJob(schedule.id, next, now));
  return updated;
}

export async function runWorkScheduleOccurrence(
  store: db.Db,
  input: { scheduleId: string; localDate?: string; now?: number },
) {
  const result = await store.transaction(function* (q) {
    const schedule = yield* db.workScheduleSteps(q, input.scheduleId, true);
    if (schedule === null) return { status: "missing" as const, scheduleId: input.scheduleId };
    const now = input.now ?? Date.now();
    if (
      schedule.state !== "active" ||
      schedule.nextOccurrence === null ||
      schedule.nextOccurrence > now
    )
      return { status: "skipped" as const, scheduleId: schedule.id };
    if (schedule.withoutCode) {
      yield* advance(q, schedule, null, now, SCHEDULE_WITHOUT_CODE);
      return { status: "ended" as const, scheduleId: schedule.id };
    }
    const recurrence = recurrenceOf(schedule);
    const expectedDay = localDay(schedule.nextOccurrence, schedule.timeZone);
    if (
      input.localDate !== undefined &&
      input.localDate !== dateText(expectedDay.year, expectedDay.month, expectedDay.day)
    )
      return { status: "skipped" as const, scheduleId: schedule.id };
    const today = occurrenceOnDay(recurrence, now);
    const occurrence = today !== null && today.at <= now ? today : null;
    if (occurrence === null) {
      const updated = yield* advance(
        q,
        schedule,
        nextOccurrence({ ...recurrence, after: now }),
        now,
      );
      return {
        status: "skipped" as const,
        scheduleId: schedule.id,
        nextOccurrence: updated?.nextOccurrence ?? null,
      };
    }
    const saved = yield* saveWorkSteps(q, {
      actor: { workspaceId: schedule.workspaceId, userId: schedule.userId },
      title: schedule.title,
      brief: schedule.brief,
      acceptanceCriteria: schedule.acceptanceCriteria,
      repository: schedule.repository,
      idempotencyKey: `schedule:${schedule.id}:${occurrence.localDate}`,
      needsApproval: true,
      now,
    });
    const next = nextOccurrence({ ...recurrence, after: occurrence.at });
    const updated = yield* advance(q, schedule, next, now, saved.ok ? null : saved.refusal.message);
    const nextAt = updated?.nextOccurrence ?? null;
    if (!saved.ok)
      return {
        status: "refused" as const,
        scheduleId: schedule.id,
        refusal: saved.refusal,
        nextOccurrence: nextAt,
      };
    return {
      status: saved.created ? ("created" as const) : ("existing" as const),
      scheduleId: schedule.id,
      itemId: saved.item.id,
      nextOccurrence: nextAt,
    };
  });
  db.emitJobReady(store);
  return result;
}

export function workScheduleJobHandler(
  store: db.Db,
  now: () => number = Date.now,
): (job: db.Job) => Promise<void> {
  return async (job) => {
    const payload = job.payload as { scheduleId?: unknown; localDate?: unknown } | null;
    if (typeof payload?.scheduleId !== "string" || typeof payload.localDate !== "string") return;
    try {
      await runWorkScheduleOccurrence(store, {
        scheduleId: payload.scheduleId,
        localDate: payload.localDate,
        now: now(),
      });
    } catch (error) {
      if (job.attempts < job.maxAttempts) throw error;
      const at = now();
      const reason = "Paws could not save this occurrence after retrying.";
      await store.transaction(function* (q) {
        const s = yield* db.workScheduleSteps(q, payload.scheduleId as string, true);
        if (s?.state !== "active" || s.nextOccurrence === null || s.nextOccurrence > at) return;
        const day = localDay(s.nextOccurrence, s.timeZone);
        if (payload.localDate !== dateText(day.year, day.month, day.day)) return;
        const next = nextOccurrence({ ...recurrenceOf(s), after: Math.max(at, s.nextOccurrence) });
        yield* advance(q, s, next, at, reason);
      });
      db.emitJobReady(store);
      throw error;
    }
  };
}
