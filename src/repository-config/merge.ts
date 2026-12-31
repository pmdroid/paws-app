import { z } from "zod";
import { HIGH_RISK_GLOBS_MAX, highRiskGlobError, type RuleFileGlob } from "../core";

const SUGGESTED_FINDINGS = ["off", "next_turn", "own_turn"] as const;
export type SuggestedFindingsMode = (typeof SUGGESTED_FINDINGS)[number];

export const DEFAULT_IGNORED_COMMENT_BOTS = [
  "cloudflare-workers-and-pages[bot]",
  "linear[bot]",
  "linear-code[bot]",
  "codecov[bot]",
  "netlify[bot]",
  "vercel[bot]",
  "changeset-bot[bot]",
] as const;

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

const ruleFileApproval = z.enum(["person", "checks"]);

const parallelFilesSchema = z
  .array(z.string().regex(/^[^*?[\]\n\r]{1,1000}$/, "must be an exact path without globs"))
  .max(1000)
  .refine((list) => new Set(list).size === list.length, { message: "lists a path twice" });

export const MAX_COMMENT_WAIT_SECONDS = 3600;
const commentSeconds = z
  .number()
  .int()
  .min(0)
  .max(MAX_COMMENT_WAIT_SECONDS, `must be at most ${MAX_COMMENT_WAIT_SECONDS} seconds`);

export const repositoryMergeSchema = z.strictObject({
  ready_for_review: z
    .discriminatedUnion("mode", [
      z.strictObject({
        mode: z.literal("green_and_quiet"),
        quiet_minutes: z.number().int().min(1).max(120).optional(),
      }),
      z.strictObject({ mode: z.enum(["checks_passed", "never"]) }),
    ])
    .optional(),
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
  rule_files: z
    .strictObject({
      ".agents/**": ruleFileApproval.optional(),
      ".paws/**": ruleFileApproval.optional(),
      ".rulecheck/**": ruleFileApproval.optional(),
    } satisfies Record<RuleFileGlob, unknown>)
    .optional(),
  suggested_findings: z.enum(SUGGESTED_FINDINGS).optional(),
  parallel_files: parallelFilesSchema.optional(),
  comment_quiet_seconds: commentSeconds.optional(),
  comment_max_wait_seconds: commentSeconds.optional(),
});

export const repositorySplitsSchema = z.strictObject({
  enabled: z.boolean().optional(),
  max_sub_issues: z.number().int().min(1).max(5).optional(),
  approvals_before_auto: z.number().int().min(0).max(10).optional(),
});
