import { z } from "zod";
import { HIGH_RISK_GLOBS_MAX, highRiskGlobError } from "../core";
import { saveSettingsSection, type PawsConfigFile } from "./file";

export const DEFAULT_CI_FIX_ATTEMPTS = 3;
export const MAX_CI_FIX_ATTEMPTS = 10;
export const MAX_MERGE_PARALLEL = 5;
export const DEFAULT_CONFLICT_PRONE_AFTER = 2;
export const MAX_CONFLICT_PRONE_AFTER = 20;
export const DEFAULT_CONFLICT_PRONE_DAYS = 7;
export const MAX_CONFLICT_PRONE_DAYS = 30;

/**
 * How long Paws collects pull request comments and changes-requested reviews before it hands them
 * to the agent together: `quietSeconds` after the latest one, and never longer than
 * `maxWaitSeconds` after the first.
 */
export type CommentWait = {
  quietSeconds: number;
  maxWaitSeconds: number;
  reviewWaitMaxSeconds: number;
};
export type CommentWaitInput = Omit<CommentWait, "reviewWaitMaxSeconds"> & {
  reviewWaitMaxSeconds?: number;
};
export const DEFAULT_COMMENT_WAIT: CommentWait = {
  quietSeconds: 60,
  maxWaitSeconds: 300,
  reviewWaitMaxSeconds: 900,
};
export const MAX_COMMENT_WAIT_SECONDS = 3600;

/** `queue`: one pull request at a time per repository. `ci-green`: each merges on its own green CI. */
export const MERGE_ORDERS = ["queue", "ci-green", "github-queue"] as const;
/**
 * What happens when main moved before the merge. `ci` (default): rebase, and the new head merges
 * once its CI is green. `overlap`: merge without a rebase when main changed none of the pull
 * request's files or packages. `closeout`: rebase and run Closeout again on the new head.
 */
export const MAIN_MOVED = ["overlap", "green", "ci", "closeout"] as const;
export const SUGGESTED_FINDINGS = ["off", "next_turn", "own_turn"] as const;
export type SuggestedFindingsMode = (typeof SUGGESTED_FINDINGS)[number];

/**
 * Which merge-queue lane an item joins in its repository. `project` (default): one lane per Linear
 * project, and items without a project share the repository-wide lane. `repository`: one lane.
 */
export const MERGE_LANES = ["project", "repository"] as const;
/**
 * How `[merge] lanes` splits a repository's merge queue: by Linear project, by the item's owner, or
 * both (default).
 */
const MERGE_LANE_SPLITS = ["project", "person"] as const;
/** `[merge] no_project`: an item without a project merges in a lane of its own, or shares one. */
export const MERGE_NO_PROJECT = ["own", "lane"] as const;
export type MergeLaneSplit = (typeof MERGE_LANE_SPLITS)[number];
export type MergeNoProject = (typeof MERGE_NO_PROJECT)[number];

export type MergeOrder = (typeof MERGE_ORDERS)[number];
export type MergeLane = (typeof MERGE_LANES)[number];
export type MainMoved = (typeof MAIN_MOVED)[number];
export type MergeChoice = { order: MergeOrder; mainMoved: MainMoved };
export type MergePolicy = {
  default: MergeChoice;
  projects?: Record<string, { lane?: MergeLane }>;
};
export type MergeSettings = Pick<MergePolicy, "default"> & {
  lanes: MergeLaneSplit[];
  noProject: MergeNoProject;
  /** `[merge.projects."<Linear project id>"] lane`, kept apart from the Merging settings policy. */
  projectLanes: Record<string, MergeLane>;
  autoApproveHighRisk: boolean;
  overlapHold: boolean;
  ciFixAttempts: number;
  parallel: number;
  conflictProneAfter: number;
  conflictProneDays: number;
  commentWait: CommentWait;
};
/** The `[merge]` tables as written. Missing keys are not rendered. */
export type StoredMerge = Partial<MergeChoice> & {
  lanes?: MergeLaneSplit[];
  noProject?: MergeNoProject;
  projectLanes?: Record<string, MergeLane>;
  autoApproveHighRisk?: boolean;
  overlapHold?: boolean;
  ciFixAttempts?: number;
  parallel?: number;
  conflictProneAfter?: number;
  conflictProneDays?: number;
  commentQuietSeconds?: number;
  commentMaxWaitSeconds?: number;
  reviewWaitMaxSeconds?: number;
};

export const DEFAULT_MERGE_CHOICE: MergeChoice = { order: "queue", mainMoved: "ci" };
export const DEFAULT_MERGE_LANES: readonly MergeLaneSplit[] = MERGE_LANE_SPLITS;
export const DEFAULT_MERGE_NO_PROJECT: MergeNoProject = "own";
export const MERGE_OVERRIDES_IGNORED =
  "Saved settings merge choices under [merge.projects] and [[merge.rules]] are ignored; every item uses the [merge] default";

/**
 * Bots that comment on pull requests with status, not findings: deploy previews, coverage
 * summaries and tracker backlinks. Cloudflare Pages and Linear are the ones on pmdroid/paws-app.
 */
export const DEFAULT_IGNORED_COMMENT_BOTS = [
  "cloudflare-workers-and-pages[bot]",
  "linear[bot]",
  "linear-code[bot]",
  "codecov[bot]",
  "netlify[bot]",
  "vercel[bot]",
  "changeset-bot[bot]",
] as const;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;
const PACKAGE_ROOT = /^(?:[^/*\s\\]+|\*)(?:\/(?:[^/*\s\\]+|\*))*\/?$/;
const BOT_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/;
const APP_SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const IGNORED_COMMENTS_MAX = 100;
const MARKER_MAX = 200;
const ignoreCommentBots = z
  .array(z.string().regex(BOT_LOGIN, "must be a GitHub login such as codecov[bot]"))
  .max(IGNORED_COMMENTS_MAX, `lists more than ${IGNORED_COMMENTS_MAX} accounts`)
  .refine(
    (list) => new Set(list.map((login) => login.toLowerCase())).size === list.length,
    "lists an account twice",
  );
const ignoreCommentMarkers = z
  .array(
    z
      .string()
      .refine((marker) => marker.trim() !== "", "must not be empty")
      .refine((marker) => marker.length <= MARKER_MAX, `must be at most ${MARKER_MAX} characters`)
      .refine(
        (marker) => [...marker].every((char) => char.charCodeAt(0) > 31),
        "must be one line without control characters",
      ),
  )
  .max(IGNORED_COMMENTS_MAX, `lists more than ${IGNORED_COMMENTS_MAX} markers`)
  .refine((list) => new Set(list).size === list.length, "lists a marker twice");
const highRiskGlob = z.string().superRefine((glob, context) => {
  const error = highRiskGlobError(glob);
  if (error) context.addIssue({ code: "custom", message: error });
});
const highRiskGlobs = z
  .array(highRiskGlob)
  .max(HIGH_RISK_GLOBS_MAX)
  .refine((list) => new Set(list).size === list.length, { message: "lists a path twice" });

const parallelFilesSchema = z
  .array(z.string().regex(/^[^*?[\]\n\r]{1,1000}$/, "must be an exact path without globs"))
  .max(1000)
  .refine((list) => new Set(list).size === list.length, { message: "lists a path twice" });

const projectId = z.string().regex(PROJECT_ID, "must be a Linear project id");
const tomlSchema = z.object({
  merge: z
    .object({
      projects: z
        .record(projectId, z.object({ lane: z.enum(MERGE_LANES).optional() }).catchall(z.unknown()))
        .optional(),
      // Per-repository settings moved to `.agents/paws.yaml`; an old table loads and is ignored.
      repositories: z.unknown().optional(),
      rules: z.array(z.unknown()).optional(),
    })
    .optional(),
});

/** A repository's merge keys, for the `merge` section of `.agents/paws.yaml`. */
export const repositoryMergeSchema = z.strictObject({
  packages: z
    .array(
      z
        .string()
        .regex(PACKAGE_ROOT, "must be a package root such as apps/*")
        .refine((root) => !root.split("/").includes(".."), "must stay in the repository"),
    )
    .max(100)
    .optional(),
  ignore_comment_bots: ignoreCommentBots.optional(),
  ignore_comment_markers: ignoreCommentMarkers.optional(),
  review_apps: z
    .array(z.string().regex(APP_SLUG, "must be a GitHub App slug such as acme-review"))
    .max(100)
    .optional(),
  high_risk_paths: highRiskGlobs.optional(),
  suggested_findings: z.enum(SUGGESTED_FINDINGS).optional(),
  parallel_files: parallelFilesSchema.optional(),
});
const policySchema = z.strictObject({
  default: z.strictObject({ order: z.enum(MERGE_ORDERS), mainMoved: z.enum(MAIN_MOVED) }),
  projects: z
    .record(projectId, z.strictObject({ lane: z.enum(MERGE_LANES).optional() }))
    .optional(),
});

export function storedMerge(config: PawsConfigFile): StoredMerge {
  const mainMoved = config.mainMoved;
  return {
    ...(config.mergeOrder === undefined ? {} : { order: config.mergeOrder }),
    ...(mainMoved === undefined ? {} : { mainMoved }),
    ...(config.mergeLanes === undefined ? {} : { lanes: config.mergeLanes }),
    ...(config.mergeNoProject === undefined ? {} : { noProject: config.mergeNoProject }),
    ...(config.mergeProjectLanes === undefined ? {} : { projectLanes: config.mergeProjectLanes }),
    ...(config.autoApproveHighRisk === undefined
      ? {}
      : { autoApproveHighRisk: config.autoApproveHighRisk }),
    ...(config.overlapHold === undefined ? {} : { overlapHold: config.overlapHold }),
    ...(config.ciFixAttempts === undefined ? {} : { ciFixAttempts: config.ciFixAttempts }),
    ...(config.mergeParallel === undefined ? {} : { parallel: config.mergeParallel }),
    ...(config.conflictProneAfter === undefined
      ? {}
      : { conflictProneAfter: config.conflictProneAfter }),
    ...(config.conflictProneDays === undefined
      ? {}
      : { conflictProneDays: config.conflictProneDays }),
    ...(config.commentQuietSeconds === undefined
      ? {}
      : { commentQuietSeconds: config.commentQuietSeconds }),
    ...(config.commentMaxWaitSeconds === undefined
      ? {}
      : { commentMaxWaitSeconds: config.commentMaxWaitSeconds }),
    ...(config.reviewWaitMaxSeconds === undefined
      ? {}
      : { reviewWaitMaxSeconds: config.reviewWaitMaxSeconds }),
  };
}

export function readMergeSettings(config: PawsConfigFile): MergeSettings {
  const stored = storedMerge(config);
  return {
    default: {
      order: stored.order ?? DEFAULT_MERGE_CHOICE.order,
      mainMoved: stored.mainMoved ?? DEFAULT_MERGE_CHOICE.mainMoved,
    },
    lanes: [...(stored.lanes ?? DEFAULT_MERGE_LANES)],
    noProject: stored.noProject ?? DEFAULT_MERGE_NO_PROJECT,
    projectLanes: stored.projectLanes ?? {},
    autoApproveHighRisk: stored.autoApproveHighRisk ?? false,
    overlapHold: stored.overlapHold ?? true,
    ciFixAttempts: Math.min(stored.ciFixAttempts ?? DEFAULT_CI_FIX_ATTEMPTS, MAX_CI_FIX_ATTEMPTS),
    parallel: stored.parallel ?? 1,
    conflictProneAfter: stored.conflictProneAfter ?? DEFAULT_CONFLICT_PRONE_AFTER,
    conflictProneDays: stored.conflictProneDays ?? DEFAULT_CONFLICT_PRONE_DAYS,
    commentWait: commentWait(stored),
  };
}

/** The stored comment wait, within bounds, with the longest wait never below the quiet time. */
function commentWait(stored: StoredMerge): CommentWait {
  const bound = (value: number | undefined, fallback: number) =>
    Math.min(Math.max(value ?? fallback, 0), MAX_COMMENT_WAIT_SECONDS);
  const quietSeconds = bound(stored.commentQuietSeconds, DEFAULT_COMMENT_WAIT.quietSeconds);
  return {
    quietSeconds,
    maxWaitSeconds: Math.max(
      bound(stored.commentMaxWaitSeconds, DEFAULT_COMMENT_WAIT.maxWaitSeconds),
      quietSeconds,
    ),
    reviewWaitMaxSeconds: bound(
      stored.reviewWaitMaxSeconds,
      DEFAULT_COMMENT_WAIT.reviewWaitMaxSeconds,
    ),
  };
}

/** The Merging settings body's `commentWait`: whole seconds, the longest wait at least the quiet time. */
export function parseCommentWait(value: unknown): CommentWaitInput {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("commentWait must be an object");
  const { quietSeconds, maxWaitSeconds, reviewWaitMaxSeconds, ...rest } = value as Record<
    string,
    unknown
  >;
  if (Object.keys(rest).length > 0) throw new Error("commentWait has an unknown key");
  const seconds = (name: string, field: unknown) => {
    if (
      typeof field !== "number" ||
      !Number.isInteger(field) ||
      field < 0 ||
      field > MAX_COMMENT_WAIT_SECONDS
    )
      throw new Error(
        `commentWait.${name} must be a whole number of seconds from 0 to ${MAX_COMMENT_WAIT_SECONDS}`,
      );
    return field;
  };
  const wait = {
    quietSeconds: seconds("quietSeconds", quietSeconds),
    maxWaitSeconds: seconds("maxWaitSeconds", maxWaitSeconds),
    ...(reviewWaitMaxSeconds === undefined
      ? {}
      : { reviewWaitMaxSeconds: seconds("reviewWaitMaxSeconds", reviewWaitMaxSeconds) }),
  };
  if (wait.maxWaitSeconds < wait.quietSeconds)
    throw new Error("commentWait.maxWaitSeconds must be at least the quiet time");
  return wait;
}

/**
 * The item's merge-queue lane in its repository: `<project id>:<owner id>`, each part present only
 * when `[merge] lanes` splits by it, `""` for the repository-wide lane. A `[merge.projects.*] lane`
 * of `repository` turns the project split off for that project. An item without a project under
 * `no_project = "own"` gets its own id as its lane. Labels play no part.
 */
export function mergeLaneKey(
  item: { id: string; project: string | null; owner: string | null },
  settings: Pick<MergeSettings, "lanes" | "noProject" | "projectLanes">,
): string {
  if (item.project === null && settings.noProject === "own") return item.id;
  const byProject =
    item.project !== null &&
    (settings.projectLanes[item.project] ??
      (settings.lanes.includes("project") ? "project" : "repository")) === "project";
  const project = byProject ? item.project! : "";
  return settings.lanes.includes("person") ? `${project}:${item.owner ?? ""}` : project;
}

export function parseMergeLanes(value: unknown): MergeLaneSplit[] {
  const result = z
    .array(z.enum(MERGE_LANE_SPLITS))
    .refine((list) => new Set(list).size === list.length, "lists a split twice")
    .safeParse(value);
  if (!result.success) throw new Error(`lanes must list "project" and/or "person" once each`);
  return MERGE_LANE_SPLITS.filter((split) => result.data.includes(split));
}

/**
 * `[merge.projects."…"] lane`. A choice under `[merge.projects."…"]`, `[[merge.rules]]` and the old
 * `[merge.repositories."…"]` tables load and are ignored. The flat `[merge]` keys are read in
 * `file.ts`.
 */
export function parseMergeTables(
  section: unknown,
): Pick<PawsConfigFile, "mergeProjectLanes" | "ignoredMergeOverrides"> {
  if (section === undefined) return {};
  const parsed = tomlSchema.safeParse({ merge: section });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Saved settings ${issue?.path.join(".") ?? "merge"} ${issue?.message ?? "is invalid"}`,
    );
  }
  const merge = parsed.data.merge;
  const projects = Object.entries(merge?.projects ?? {});
  const lanes = projects.flatMap(([id, value]) =>
    value.lane === undefined ? [] : [[id, value.lane] as const],
  );
  return {
    ...(lanes.length ? { mergeProjectLanes: Object.fromEntries(lanes) } : {}),
    ...(merge?.rules?.length ||
    projects.some(([, value]) => Object.keys(value).some((key) => key !== "lane"))
      ? { ignoredMergeOverrides: true }
      : {}),
  };
}

/** The Merging settings body: `{ default }`. */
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

/** Agent settings carry only `ciFixAttempts`. A missing key keeps the stored value. */
export function parseMergeSettings(value: unknown): { ciFixAttempts?: number } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("merge must be an object");
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "ciFixAttempts")) throw new Error("merge has an unknown key");
  const { ciFixAttempts } = value as Record<string, unknown>;
  if (
    ciFixAttempts !== undefined &&
    (typeof ciFixAttempts !== "number" ||
      !Number.isInteger(ciFixAttempts) ||
      ciFixAttempts < 0 ||
      ciFixAttempts > MAX_CI_FIX_ATTEMPTS)
  )
    throw new Error(`merge.ciFixAttempts must be a whole number from 0 to ${MAX_CI_FIX_ATTEMPTS}`);
  return ciFixAttempts === undefined ? {} : { ciFixAttempts };
}

export function mergeSection(settings: StoredMerge): Record<string, unknown> | undefined {
  const projects = Object.entries(settings.projectLanes ?? {});
  const section = {
    ...defined({
      order: settings.order,
      main_moved: settings.mainMoved,
      lanes: settings.lanes,
      no_project: settings.noProject,
      auto_approve_high_risk: settings.autoApproveHighRisk,
      overlap_hold: settings.overlapHold === false ? false : undefined,
      ci_fix_attempts: settings.ciFixAttempts,
      parallel: settings.parallel,
      conflict_prone_after:
        settings.conflictProneAfter === DEFAULT_CONFLICT_PRONE_AFTER
          ? undefined
          : settings.conflictProneAfter,
      conflict_prone_days:
        settings.conflictProneDays === DEFAULT_CONFLICT_PRONE_DAYS
          ? undefined
          : settings.conflictProneDays,
      comment_quiet_seconds: settings.commentQuietSeconds,
      comment_max_wait_seconds: settings.commentMaxWaitSeconds,
      review_wait_max_seconds: settings.reviewWaitMaxSeconds,
    }),
    ...(projects.length
      ? { projects: Object.fromEntries(projects.map(([id, lane]) => [id, { lane }])) }
      : {}),
  };
  return Object.keys(section).length ? section : undefined;
}

function defined(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

/**
 * Write the Merging settings, keeping `ci_fix_attempts` and every other table. `wait`, when given,
 * replaces the comment wait.
 */
export function writeMergePolicy(
  path: string,
  policy: MergePolicy,
  current: StoredMerge,
  wait?: CommentWaitInput,
): Promise<void> {
  if (policy.projects !== undefined) {
    current = {
      ...current,
      projectLanes: Object.fromEntries(
        Object.entries(policy.projects).flatMap(([id, value]) =>
          value.lane === undefined ? [] : [[id, value.lane]],
        ),
      ),
    };
  }
  return saveSettingsSection(
    path,
    "merge",
    mergeSection({
      ...policy.default,
      ...(current.lanes === undefined ? {} : { lanes: current.lanes }),
      ...(current.noProject === undefined ? {} : { noProject: current.noProject }),
      ...(current.projectLanes === undefined ? {} : { projectLanes: current.projectLanes }),
      ...(current.autoApproveHighRisk === undefined
        ? {}
        : { autoApproveHighRisk: current.autoApproveHighRisk }),
      ...(current.overlapHold === undefined ? {} : { overlapHold: current.overlapHold }),
      ...(current.ciFixAttempts === undefined ? {} : { ciFixAttempts: current.ciFixAttempts }),
      ...(current.parallel === undefined ? {} : { parallel: current.parallel }),
      ...(current.conflictProneAfter === undefined
        ? {}
        : { conflictProneAfter: current.conflictProneAfter }),
      ...(current.conflictProneDays === undefined
        ? {}
        : { conflictProneDays: current.conflictProneDays }),
      ...(wait?.reviewWaitMaxSeconds !== undefined
        ? { reviewWaitMaxSeconds: wait.reviewWaitMaxSeconds }
        : current.reviewWaitMaxSeconds === undefined
          ? {}
          : { reviewWaitMaxSeconds: current.reviewWaitMaxSeconds }),
      ...(wait
        ? { commentQuietSeconds: wait.quietSeconds, commentMaxWaitSeconds: wait.maxWaitSeconds }
        : {
            ...(current.commentQuietSeconds === undefined
              ? {}
              : { commentQuietSeconds: current.commentQuietSeconds }),
            ...(current.commentMaxWaitSeconds === undefined
              ? {}
              : { commentMaxWaitSeconds: current.commentMaxWaitSeconds }),
          }),
    }),
  );
}
