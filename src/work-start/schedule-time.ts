import type { WorkScheduleFrequency } from "../db";

export type LocalTime = { hour: number; minute: number; text: string };
export type LocalDay = { year: number; month: number; day: number; weekday: number };
export type WorkScheduleOccurrence = { localDate: string; at: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Whether the string names a time zone the runtime knows. */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.trim() !== timeZone || timeZone.length === 0) return false;
  try {
    zonedFormatter(timeZone).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/** Parse `HH:MM` in 24-hour time, returning its normalized text. */
export function parseLocalTime(value: string): LocalTime | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return { hour, minute, text: `${String(hour).padStart(2, "0")}:${match[2]}` };
}

export function localDayInZone(instant: number, timeZone: string): LocalDay {
  const parts = zonedFormatter(timeZone).formatToParts(new Date(instant));
  const values: Record<string, number> = {};
  for (const part of parts) {
    if (part.type === "year" || part.type === "month" || part.type === "day") {
      values[part.type] = Number(part.value);
    }
  }
  const year = values["year"]!;
  const month = values["month"]!;
  const day = values["day"]!;
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

function localPartsInZone(
  instant: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = zonedFormatter(timeZone).formatToParts(new Date(instant));
  const values: Record<string, number> = {};
  for (const part of parts) {
    if (
      part.type === "year" ||
      part.type === "month" ||
      part.type === "day" ||
      part.type === "hour" ||
      part.type === "minute" ||
      part.type === "second"
    ) {
      values[part.type] = Number(part.value);
    }
  }
  return {
    year: values["year"]!,
    month: values["month"]!,
    day: values["day"]!,
    hour: values["hour"]! % 24,
    minute: values["minute"]!,
    second: values["second"]!,
  };
}

function offsetMs(timeZone: string, instant: number): number {
  const parts = localPartsInZone(instant, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

function localDateText(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * The UTC instant of a local wall-clock time in `timeZone`, or null when that local time does
 * not exist because the clocks jump forward. When clocks repeat an hour, the first (earlier)
 * instant is returned.
 */
export function localDateTimeToInstant(
  timeZone: string,
  day: Pick<LocalDay, "year" | "month" | "day">,
  hour: number,
  minute: number,
): number | null {
  const wallAsUtc = Date.UTC(day.year, day.month - 1, day.day, hour, minute, 0);
  const offsets = new Set<number>();
  for (const delta of [-48, -24, -12, 0, 12, 24, 48]) {
    offsets.add(offsetMs(timeZone, wallAsUtc + delta * 3_600_000));
  }
  const matches: number[] = [];
  for (const offset of offsets) {
    const at = wallAsUtc - offset;
    const local = localPartsInZone(at, timeZone);
    if (
      local.year === day.year &&
      local.month === day.month &&
      local.day === day.day &&
      local.hour === hour &&
      local.minute === minute &&
      local.second === 0
    )
      matches.push(at);
  }
  if (matches.length === 0) return null;
  matches.sort((left, right) => left - right);
  return matches[0]!;
}

/** The local weekday for `weekly` schedules, observed where the person is when they schedule. */
export function localWeekday(instant: number, timeZone: string): number {
  return localDayInZone(instant, timeZone).weekday;
}

/**
 * The next occurrence strictly after `after`. A weekly schedule repeats on `weekday`. A local
 * time skipped by a daylight-saving jump is skipped that day, and a repeated local time uses its
 * first instant.
 */
export function nextWorkScheduleOccurrence(input: {
  frequency: WorkScheduleFrequency;
  localTime: string;
  timeZone: string;
  weekday: number;
  after: number;
}): WorkScheduleOccurrence | null {
  const time = parseLocalTime(input.localTime);
  if (!time) return null;
  const start = localDayInZone(input.after, input.timeZone);
  const startUtc = Date.UTC(start.year, start.month - 1, start.day);
  for (let offset = 0; offset <= 400; offset++) {
    const dayDate = new Date(startUtc + offset * 86_400_000);
    const day = {
      year: dayDate.getUTCFullYear(),
      month: dayDate.getUTCMonth() + 1,
      day: dayDate.getUTCDate(),
    };
    if (input.frequency === "weekly" && dayDate.getUTCDay() !== input.weekday) continue;
    const at = localDateTimeToInstant(input.timeZone, day, time.hour, time.minute);
    if (at === null) continue;
    if (at > input.after) return { localDate: localDateText(day.year, day.month, day.day), at };
  }
  return null;
}

/** Today's local occurrence in `timeZone`, when today is a scheduled day and its time exists. */
export function workScheduleOccurrenceOnLocalDay(
  input: {
    frequency: WorkScheduleFrequency;
    localTime: string;
    timeZone: string;
    weekday: number;
  },
  now: number,
): WorkScheduleOccurrence | null {
  const time = parseLocalTime(input.localTime);
  if (!time) return null;
  const day = localDayInZone(now, input.timeZone);
  if (input.frequency === "weekly" && day.weekday !== input.weekday) return null;
  const at = localDateTimeToInstant(input.timeZone, day, time.hour, time.minute);
  if (at === null) return null;
  return { localDate: localDateText(day.year, day.month, day.day), at };
}
