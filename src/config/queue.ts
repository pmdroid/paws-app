import { DEFAULT_QUEUE_START_TIMEOUT_HOURS } from "../core";
import { saveSettingsSection, type PawsConfigFile } from "./file";

export { DEFAULT_QUEUE_START_TIMEOUT_HOURS };
export const MAX_QUEUE_START_TIMEOUT_HOURS = 720;
export const MAX_RUNNING_PER_OWNER = 1000;

export type QueueSettings = { startTimeoutHours: number; maxRunningPerOwner: number | null };

export function readQueueSettings(config: PawsConfigFile): QueueSettings {
  const hours = config.queueStartTimeoutHours ?? DEFAULT_QUEUE_START_TIMEOUT_HOURS;
  return {
    startTimeoutHours: Math.min(Math.max(hours, 1), MAX_QUEUE_START_TIMEOUT_HOURS),
    maxRunningPerOwner:
      config.queueMaxRunningPerOwner === undefined || config.queueMaxRunningPerOwner < 1
        ? null
        : Math.min(config.queueMaxRunningPerOwner, MAX_RUNNING_PER_OWNER),
  };
}

export function parseQueueSettings(value: unknown): Partial<QueueSettings> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("queue must be an object");
  if (Object.keys(value).some((key) => key !== "startTimeoutHours" && key !== "maxRunningPerOwner"))
    throw new Error("queue has an unknown key");
  const { startTimeoutHours, maxRunningPerOwner } = value as Record<string, unknown>;
  if (
    maxRunningPerOwner !== undefined &&
    maxRunningPerOwner !== null &&
    (typeof maxRunningPerOwner !== "number" ||
      !Number.isInteger(maxRunningPerOwner) ||
      maxRunningPerOwner < 1 ||
      maxRunningPerOwner > MAX_RUNNING_PER_OWNER)
  )
    throw new Error(
      `queue.maxRunningPerOwner must be empty or a whole number from 1 to ${MAX_RUNNING_PER_OWNER}`,
    );
  const cap =
    maxRunningPerOwner === undefined
      ? {}
      : { maxRunningPerOwner: maxRunningPerOwner as number | null };
  if (startTimeoutHours === undefined) return cap;
  if (
    typeof startTimeoutHours !== "number" ||
    !Number.isInteger(startTimeoutHours) ||
    startTimeoutHours < 1 ||
    startTimeoutHours > MAX_QUEUE_START_TIMEOUT_HOURS
  )
    throw new Error(
      `queue.startTimeoutHours must be a whole number of hours from 1 to ${MAX_QUEUE_START_TIMEOUT_HOURS}`,
    );
  return { startTimeoutHours, ...cap };
}

export function queueSection(settings: Partial<QueueSettings>): Record<string, number> | undefined {
  const section = {
    ...(settings.startTimeoutHours === undefined
      ? {}
      : { start_timeout_hours: settings.startTimeoutHours }),
    ...(settings.maxRunningPerOwner == null
      ? {}
      : { max_running_per_owner: settings.maxRunningPerOwner }),
  };
  return Object.keys(section).length ? section : undefined;
}

export function writeQueueSettings(home: string, settings: QueueSettings): Promise<void> {
  return saveSettingsSection(home, "queue", queueSection(settings));
}
