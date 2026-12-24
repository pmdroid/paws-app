import { z } from "zod";
import { saveSettingsSection, type PawsConfigFile } from "./file";

export const DEFAULT_CI_FIX_ATTEMPTS = 3;
export const MAX_CI_FIX_ATTEMPTS = 10;
export const MAX_MERGE_PARALLEL = 5;
export const DEFAULT_CONFLICT_PRONE_AFTER = 2;
export const MAX_CONFLICT_PRONE_AFTER = 20;
export const DEFAULT_CONFLICT_PRONE_DAYS = 7;
export const MAX_CONFLICT_PRONE_DAYS = 30;

export const REVIEW_WAIT_MAX_SECONDS = 900;

export const MERGE_ORDERS = ["queue", "ci-green"] as const;
export const MAIN_MOVED = ["overlap", "green", "ci", "closeout"] as const;
export type MergeOrder = (typeof MERGE_ORDERS)[number];
export type MainMoved = (typeof MAIN_MOVED)[number];
export type MergeChoice = { order: MergeOrder; mainMoved: MainMoved };
export type MergePolicy = { default: MergeChoice };
export type MergeSettings = MergePolicy & {
  autoApproveHighRisk: boolean;
  overlapHold: boolean;
  ciFixAttempts: number;
  parallel: number;
  conflictProneAfter: number;
  conflictProneDays: number;
};
export type StoredMerge = Partial<MergeChoice> & {
  autoApproveHighRisk?: boolean;
  overlapHold?: boolean;
  parallel?: number;
  conflictProneAfter?: number;
  conflictProneDays?: number;
};

export const DEFAULT_MERGE_CHOICE: MergeChoice = { order: "queue", mainMoved: "ci" };
export const MERGE_OVERRIDES_IGNORED =
  "Saved settings merge choices under [merge.projects] and [[merge.rules]] are ignored; every item uses the [merge] default";

const tomlSchema = z.object({
  merge: z
    .object({ projects: z.unknown().optional(), rules: z.array(z.unknown()).optional() })
    .optional(),
});

const policySchema = z.strictObject({
  default: z.strictObject({ order: z.enum(MERGE_ORDERS), mainMoved: z.enum(MAIN_MOVED) }),
});

export function storedMerge(config: PawsConfigFile): StoredMerge {
  const mainMoved = config.mainMoved;
  return {
    ...(config.mergeOrder === undefined ? {} : { order: config.mergeOrder }),
    ...(mainMoved === undefined ? {} : { mainMoved }),
    ...(config.autoApproveHighRisk === undefined
      ? {}
      : { autoApproveHighRisk: config.autoApproveHighRisk }),
    ...(config.overlapHold === undefined ? {} : { overlapHold: config.overlapHold }),
    ...(config.mergeParallel === undefined ? {} : { parallel: config.mergeParallel }),
    ...(config.conflictProneAfter === undefined
      ? {}
      : { conflictProneAfter: config.conflictProneAfter }),
    ...(config.conflictProneDays === undefined
      ? {}
      : { conflictProneDays: config.conflictProneDays }),
  };
}

export function readMergeSettings(config: PawsConfigFile): MergeSettings {
  const stored = storedMerge(config);
  return {
    default: {
      order: stored.order ?? DEFAULT_MERGE_CHOICE.order,
      mainMoved: stored.mainMoved ?? DEFAULT_MERGE_CHOICE.mainMoved,
    },
    autoApproveHighRisk: stored.autoApproveHighRisk ?? false,
    overlapHold: stored.overlapHold ?? true,
    ciFixAttempts: config.deploymentDefaults.ciFixAttempts,
    parallel: stored.parallel ?? 1,
    conflictProneAfter: stored.conflictProneAfter ?? DEFAULT_CONFLICT_PRONE_AFTER,
    conflictProneDays: stored.conflictProneDays ?? DEFAULT_CONFLICT_PRONE_DAYS,
  };
}

export function mergeLaneKey(item: {
  id: string;
  project: string | null;
  owner: string | null;
}): string {
  return item.project === null ? item.id : `${item.project}:${item.owner ?? ""}`;
}

export function parseMergeTables(section: unknown): Pick<PawsConfigFile, "ignoredMergeOverrides"> {
  if (section === undefined) return {};
  const parsed = tomlSchema.safeParse({ merge: section });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Saved settings ${issue?.path.join(".") ?? "merge"} ${issue?.message ?? "is invalid"}`,
    );
  }
  const merge = parsed.data.merge;
  const projects = merge?.projects;
  return merge?.rules?.length ||
    (typeof projects === "object" && projects !== null && Object.keys(projects).length > 0)
    ? { ignoredMergeOverrides: true }
    : {};
}

export function parseMergePolicy(value: unknown): MergePolicy {
  const result = policySchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(
      `merge${issue?.path.length ? `.${issue.path.join(".")}` : ""} ${issue?.message ?? "is invalid"}`,
    );
  }
  return result.data;
}

export function mergeSection(settings: StoredMerge): Record<string, unknown> | undefined {
  const section = defined({
    order: settings.order,
    main_moved: settings.mainMoved,
    auto_approve_high_risk: settings.autoApproveHighRisk,
    overlap_hold: settings.overlapHold === false ? false : undefined,
    parallel: settings.parallel,
    conflict_prone_after:
      settings.conflictProneAfter === DEFAULT_CONFLICT_PRONE_AFTER
        ? undefined
        : settings.conflictProneAfter,
    conflict_prone_days:
      settings.conflictProneDays === DEFAULT_CONFLICT_PRONE_DAYS
        ? undefined
        : settings.conflictProneDays,
  });
  return Object.keys(section).length ? section : undefined;
}

function defined(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

export function writeMergePolicy(
  path: string,
  policy: MergePolicy,
  current: StoredMerge,
): Promise<void> {
  return saveSettingsSection(
    path,
    "merge",
    mergeSection({
      ...policy.default,
      ...(current.autoApproveHighRisk === undefined
        ? {}
        : { autoApproveHighRisk: current.autoApproveHighRisk }),
      ...(current.overlapHold === undefined ? {} : { overlapHold: current.overlapHold }),
      ...(current.parallel === undefined ? {} : { parallel: current.parallel }),
      ...(current.conflictProneAfter === undefined
        ? {}
        : { conflictProneAfter: current.conflictProneAfter }),
      ...(current.conflictProneDays === undefined
        ? {}
        : { conflictProneDays: current.conflictProneDays }),
    }),
  );
}
