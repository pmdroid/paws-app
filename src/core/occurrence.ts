export type Frequency = "daily" | "weekly";
export type Occurrence = { localDate: string; at: number };
export type Recurrence = {
  frequency: Frequency;
  localTime: string;
  timeZone: string;
  weekday: number;
};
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

export function validTimeZone(timeZone: string): boolean {
  if (timeZone.trim() !== timeZone || timeZone.length === 0) return false;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
    return resolved === timeZone && !/^[+-]/.test(timeZone);
  } catch {
    return false;
  }
}

export function parseTime(value: string): LocalTime | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  return { hour, minute: Number(match[2]), text: `${String(hour).padStart(2, "0")}:${match[2]}` };
}

export const localDay = (instant: number, timeZone: string) => {
  const { year, month, day } = localParts(instant, timeZone);
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
};
export const dateText = (y: number, m: number, d: number) =>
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

export function nextOccurrence(input: Recurrence & { after: number }): Occurrence | null {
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

export function occurrenceOnDay(input: Recurrence, now: number): Occurrence | null {
  const time = parseTime(input.localTime);
  if (!time) return null;
  const day = localDay(now, input.timeZone);
  if (input.frequency === "weekly" && day.weekday !== input.weekday) return null;
  const at = instantOf(input.timeZone, day, time.hour, time.minute);
  return at === null ? null : { localDate: dateText(day.year, day.month, day.day), at };
}
