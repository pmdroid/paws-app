import {
  livePreviewFor,
  setupItems,
  type RepositorySetupItem,
  type RunConfiguration,
  type SetupEntry,
} from "./run";
import Ajv2020 from "ajv/dist/2020";
import type { ErrorObject } from "ajv/dist/2020";
import { parse } from "yaml";
import { z } from "zod";
import { agentPresetsSchema, agentProfileSchema, presetNamed, profilesProblem } from "../config";
import { highRiskGlobError } from "../core";
import { repositoryMergeSchema, repositorySplitsSchema, type SuggestedFindingsMode } from "./merge";
import schema from "./schema/paws.schema.json" with { type: "json" };

export const REPOSITORY_CONFIG_PATH = ".agents/paws.yaml";

type VmSize = { cpus?: number; memory_gb?: number };

export type RepositoryVmResources = VmSize & { disk_gb?: number };

export type RepositoryVm = {
  resources?: RepositoryVmResources;
  max?: VmSize;
  pinned?: VmSize;
  packages: string[];
  /* Invariant: New VMs come only from these, tried from left to right. Without the list, the repository gets none. */
  providers?: string[];
};

/* Why: With an error, nobody knows which providers the file allows. A file that is missing is no error. */
export type RepositoryVmRead = RepositoryVm & { error?: string; missing?: true };

export type RepositoryRulecheck = { mode?: "shadow" | "enforce" };
export type RepositoryProbe = Record<string, unknown>;

type RepositoryCloseout = {
  check_results?: "poll" | "notify";
};

type RepositoryCommits = { session_line?: boolean };

type RepositoryLimits = {
  ci_fix_attempts?: number;
  ci_reruns?: number;
  closeout_quiet_minutes?: number;
  turn_recoveries?: number;
  stop_hook_refusals?: number;
  closeout_unavailable?: number;
  item_spend_usd?: number;
  item_turns?: number;
};

export type RepositoryMerge = {
  readyForReview?: NonNullable<z.infer<typeof repositoryMergeSchema>["ready_for_review"]>;
  packages?: string[];
  parallelFiles?: string[];
  highRiskPaths?: string[];
  ruleFiles?: NonNullable<z.infer<typeof repositoryMergeSchema>["rule_files"]>;
  reviewApps?: string[];
  ignoreCommentBots?: string[];
  ignoreCommentMarkers?: string[];
  suggestedFindings?: SuggestedFindingsMode;
  commentQuietSeconds?: number;
  commentMaxWaitSeconds?: number;
};

export type RepositorySplits = z.infer<typeof repositorySplitsSchema>;

export type RepositoryConfig = import("../closeout-spec").PolicyReadError &
  RunConfiguration & {
    vm: RepositoryVm;
    description?: string;
    session_search?: boolean;
    commits?: RepositoryCommits;
    agents?: z.infer<typeof agentsSchema>;
    rulecheck?: RepositoryRulecheck;
    probes?: RepositoryProbe[];
    setup?: RepositorySetupItem[];
    closeout?: RepositoryCloseout;
    browser_check?: { command: string; port: number; install?: string };
    limits?: RepositoryLimits;
    merge?: RepositoryMerge;
    splits?: RepositorySplits;
    mainCommit?: string;
    missing?: true;
    /* Security: Main itself couldn't be read, and not for a moment only, such as after Paws lost its access. An older copy must not start work then. */
    mainRefused?: true;
    error?: string;
    // Why: The key that the schema refused, so that nobody has to look for it in `error`.
    setting?: string;
    /* Why: Paws tried to install the plugins that the file names, and this stopped it. */
    installProblem?: string;
  };

type ConfigDocument = RunConfiguration & {
  plugin_settings?: Record<string, unknown>;
  version: 1;
  description?: string;
  session_search?: boolean;
  commits?: RepositoryCommits;
  vm?: Partial<RepositoryVm>;
  agents?: unknown;
  rulecheck?: RepositoryRulecheck;
  probes?: RepositoryProbe[];
  setup?: SetupEntry[];
  closeout?: RepositoryCloseout;
  browser_check?: { command: string; port: number; install?: string };
  limits?: RepositoryLimits;
  merge?: unknown;
  splits?: unknown;
};

export type RepositoryRoute = {
  name: string;
  preset: string;
  paths: string[];
  maxFiles: number;
  maxLines: number;
  // Why: Names a profile in `.agents/closeout.yaml`. Closeout reads that file later and checks the name.
  checks?: string;
};

const routeSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[a-z0-9][a-z0-9-]*$/),
  preset: z.string().min(1).max(40),
  paths: z
    .array(
      z.string().superRefine((glob, context) => {
        const error = highRiskGlobError(glob);
        if (error !== null) context.addIssue({ code: "custom", message: error });
      }),
    )
    .min(1)
    .max(50),
  max_files: z.number().int().min(1).max(100),
  max_lines: z.number().int().min(1).max(2000),
  checks: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/)
    .optional(),
});

const routingSchema = z
  .array(routeSchema)
  .max(20)
  .superRefine((routes, context) => {
    routes.forEach((route, index) => {
      if (routes.findIndex((other) => other.name === route.name) !== index)
        context.addIssue({
          code: "custom",
          path: [index, "name"],
          message: `repeats the route name ${route.name}`,
        });
    });
  })
  .transform((routes): RepositoryRoute[] =>
    routes.map((route) => ({
      name: route.name,
      preset: route.preset,
      paths: route.paths,
      maxFiles: route.max_files,
      maxLines: route.max_lines,
      ...(route.checks === undefined ? {} : { checks: route.checks }),
    })),
  );

const agentsSchema = z
  .object({
    implementer: agentProfileSchema.optional(),
    reviewer: agentProfileSchema.optional(),
    presets: agentPresetsSchema.optional(),
    routing: routingSchema.optional(),
  })
  .superRefine(({ presets, routing, ...profiles }, context) => {
    const problem = profilesProblem(profiles);
    if (problem) context.addIssue({ code: "custom", message: problem });
    routing?.forEach((route, index) => {
      if (!presetNamed(presets, route.preset))
        context.addIssue({
          code: "custom",
          path: ["routing", index, "preset"],
          message: `names ${route.preset}, which /agents/presets does not define`,
        });
    });
  });

const validate = new Ajv2020({ allErrors: true, strict: true }).compile<ConfigDocument>(schema);

export function parseRepositoryConfig(
  text: string,
  scope: "all" | "checks" = "all",
  receivePlugins?: (value: Record<string, unknown>) => void,
): RepositoryConfig {
  let value: unknown;
  try {
    value = parse(text, { uniqueKeys: true, version: "1.2" });
  } catch (error) {
    return invalidRepositoryConfig(`invalid YAML: ${firstLine(error)}`);
  }
  if (value && typeof value === "object" && "rules" in value)
    return invalidRepositoryConfig("replace rules with rulecheck.mode.");
  // Security: Without this, a repository that still lists its plugin checks here would merge work that skipped them.
  if (value && typeof value === "object" && "pipeline" in value)
    return invalidRepositoryConfig(
      "replace pipeline with items in .agents/closeout.yaml, one for each plugin check.",
    );
  if (
    value &&
    typeof value === "object" &&
    "closeout" in value &&
    value.closeout &&
    typeof value.closeout === "object" &&
    "test" in value.closeout
  )
    return invalidRepositoryConfig(
      "Remove closeout.test. Set run_in: ci on the command in .agents/closeout.yaml to use pull request CI.",
    );
  if (scope === "checks") {
    if (!value || typeof value !== "object" || !("probes" in value || "setup" in value))
      return { vm: { packages: [] } };
    const { version, probes, setup } = value as Record<string, unknown>;
    value = { version, probes, setup };
  }
  if (
    value &&
    typeof value === "object" &&
    "description" in value &&
    typeof value.description === "string"
  )
    value.description = value.description.trim();
  if (!validate(value)) {
    const refused = validate.errors?.[0];
    return invalidRepositoryConfig(schemaMessage(refused), schemaKey(refused));
  }
  if (value.secrets?.default_for?.includes("agent"))
    return invalidRepositoryConfig("Choose the agent target explicitly for each secret.");
  if (value.preview && !livePreviewFor(value))
    return invalidRepositoryConfig(
      "invalid preview command, path or fixtures. Fixtures cannot contain credentials.",
    );
  if (value.preview?.secrets?.some((name) => !Object.hasOwn(value.secrets?.values ?? {}, name)))
    return invalidRepositoryConfig("preview.secrets names an undeclared secret.");
  const setup = setupItems(value.setup);
  if (typeof setup === "string") return invalidRepositoryConfig(setup);
  if (value.plugin_settings) receivePlugins?.(value.plugin_settings);
  const { max, pinned, packages = [] } = value.vm ?? {};
  for (const key of ["cpus", "memory_gb"] as const) {
    if ((pinned?.[key] ?? 0) > (max?.[key] ?? Infinity))
      return invalidRepositoryConfig(`/vm/pinned/${key} must not exceed /vm/max/${key}`);
  }
  const agents = agentsSchema.optional().safeParse(value.agents);
  if (!agents.success) {
    const issue = agents.error.issues[0]!;
    return invalidRepositoryConfig(`${["", "agents", ...issue.path].join("/")} ${issue.message}`);
  }
  const merge = repositoryMergeSchema.optional().safeParse(value.merge);
  if (!merge.success) {
    const issue = merge.error.issues[0]!;
    return invalidRepositoryConfig(`${["", "merge", ...issue.path].join("/")} ${issue.message}`);
  }
  const splits = repositorySplitsSchema.optional().safeParse(value.splits);
  if (!splits.success) {
    const issue = splits.error.issues[0]!;
    return invalidRepositoryConfig(`${["", "splits", ...issue.path].join("/")} ${issue.message}`);
  }
  return {
    ...(value.description === undefined ? {} : { description: value.description }),
    ...(value.session_search === undefined ? {} : { session_search: value.session_search }),
    ...(value.commits === undefined ? {} : { commits: value.commits }),
    ...(value.rulecheck === undefined ? {} : { rulecheck: value.rulecheck }),
    ...(value.probes === undefined ? {} : { probes: value.probes }),
    ...(setup === undefined ? {} : { setup }),
    ...(value.closeout === undefined ? {} : { closeout: value.closeout }),
    ...(value.preview
      ? {
          preview: value.preview,
          browser_check: {
            command: value.preview.command,
            port: value.preview.port,
            ...(value.preview.install ? { install: value.preview.install } : {}),
          },
        }
      : value.browser_check
        ? { browser_check: value.browser_check }
        : {}),
    ...(value.plugins ? { plugins: value.plugins } : {}),
    ...(value.secrets ? { secrets: value.secrets } : {}),
    ...(value.events ? { events: value.events } : {}),
    ...(value.limits === undefined ? {} : { limits: value.limits }),
    vm: { ...value.vm, packages },
    ...(agents.data === undefined ? {} : { agents: agents.data }),
    ...(merge.data === undefined ? {} : { merge: repositoryMerge(merge.data) }),
    ...(splits.data === undefined ? {} : { splits: splits.data }),
  };
}

function repositoryMerge(data: z.infer<typeof repositoryMergeSchema>): RepositoryMerge {
  const keys = {
    readyForReview: data.ready_for_review,
    packages: data.packages,
    parallelFiles: data.parallel_files,
    highRiskPaths: data.high_risk_paths,
    ruleFiles: data.rule_files,
    reviewApps: data.review_apps,
    ignoreCommentBots: data.ignore_comment_bots,
    ignoreCommentMarkers: data.ignore_comment_markers,
    suggestedFindings: data.suggested_findings,
    commentQuietSeconds: data.comment_quiet_seconds,
    commentMaxWaitSeconds: data.comment_max_wait_seconds,
  };
  return Object.fromEntries(Object.entries(keys).filter(([, value]) => value !== undefined));
}

/* Security: The choice of who approves Paws' own rule files, in a form that two versions of the file can be compared by. Null when the file doesn't load, so a broken file never reads as unchanged. */
export function ruleFileChoice(text: string): string | null {
  const file = parseRepositoryConfig(text);
  if (file.error !== undefined) return null;
  return JSON.stringify(Object.entries(file.merge?.ruleFiles ?? {}).sort());
}

export function invalidRepositoryConfig(reason: string, setting?: string): RepositoryConfig {
  return {
    vm: { packages: [] },
    error: `\`${REPOSITORY_CONFIG_PATH}\` is invalid: ${reason}`,
    ...(setting === undefined ? {} : { setting }),
  };
}

function schemaKey(error: ErrorObject | undefined): string | undefined {
  if (error?.keyword === "additionalProperties") return String(error.params.additionalProperty);
  if (error?.keyword === "required") return String(error.params.missingProperty);
  return error?.instancePath.split("/").findLast((part) => part !== "" && !/^\d+$/.test(part));
}

function schemaMessage(error: ErrorObject | undefined): string {
  if (error === undefined) return "does not match the schema";
  const at = error.instancePath === "" ? "the file" : error.instancePath;
  if (error.keyword === "additionalProperties")
    return `${at} has unknown key "${String(error.params.additionalProperty)}"`;
  if (error.keyword === "const") return `${at} must be 1`;
  return `${at} ${error.message ?? "does not match the schema"}`;
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}
