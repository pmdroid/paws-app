import { z } from "zod";
import type { StageLimits } from "../core";
import { saveSettingsSection, type PawsConfigFile } from "./file";

export const MAX_TIME_LIMIT_MINUTES = 7 * 24 * 60;

/** The one saved time limit: the implementation stage. Fix rounds and Closeout are not limited. */
export type StoredTimeLimits = { implementationMinutes?: number };
export type TimeLimitSettings = {
  configured: boolean;
  default: { implementationMinutes: number };
  /** What applies when nothing is saved: the deployment's `PAWS_MAX_AWAKE_MS`, or 3 hours. */
  unset: { implementationMinutes: number };
};

const minutes = z
  .number()
  .int()
  .min(0)
  .max(MAX_TIME_LIMIT_MINUTES, `must be at most ${MAX_TIME_LIMIT_MINUTES} minutes`);
const tomlSchema = z.object({
  time_limits: z
    .object({
      implementation_minutes: minutes.optional(),
      // Retired keys still load and are ignored; the startup settings upgrade drops them.
      fixes_minutes: z.unknown().optional(),
      closeout_minutes: z.unknown().optional(),
    })
    .strict()
    .optional(),
});
const settingsSchema = z.strictObject({
  default: z.strictObject({ implementationMinutes: minutes }),
});

export function parseTimeLimitTables(section: unknown): Pick<PawsConfigFile, "timeLimits"> {
  if (section === undefined) return {};
  const parsed = tomlSchema.safeParse({ time_limits: section });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Saved settings ${issue?.path.join(".") ?? "time_limits"} ${issue?.message ?? "is invalid"}`,
    );
  }
  const implementation = parsed.data.time_limits?.implementation_minutes;
  return {
    timeLimits: implementation === undefined ? {} : { implementationMinutes: implementation },
  };
}

export function resolveTimeLimits(
  config: Pick<PawsConfigFile, "timeLimits">,
  maxAwakeMs: number,
): StageLimits {
  const implementation = config.timeLimits?.implementationMinutes;
  return {
    implementation: implementation === undefined ? maxAwakeMs : implementation * 60_000,
    fixes: 0,
    closeout: 0,
  };
}

export function readTimeLimitSettings(
  config: Pick<PawsConfigFile, "timeLimits">,
  maxAwakeMs: number,
): TimeLimitSettings {
  const limits = resolveTimeLimits(config, maxAwakeMs);
  return {
    configured: config.timeLimits !== undefined,
    default: { implementationMinutes: Math.round(limits.implementation / 60_000) },
    unset: { implementationMinutes: Math.round(maxAwakeMs / 60_000) },
  };
}

export function parseTimeLimitSettings(value: unknown): StoredTimeLimits {
  const result = settingsSchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(
      `timeLimits${issue?.path.length ? `.${issue.path.join(".")}` : ""} ${issue?.message ?? "is invalid"}`,
    );
  }
  return result.data.default;
}

export function writeTimeLimits(path: string, settings: StoredTimeLimits): Promise<void> {
  return saveSettingsSection(
    path,
    "time_limits",
    settings.implementationMinutes === undefined
      ? {}
      : { implementation_minutes: settings.implementationMinutes },
  );
}
