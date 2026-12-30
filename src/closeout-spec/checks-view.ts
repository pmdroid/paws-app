import {
  HIGH_RISK_PATHS_FILE,
  HIGH_RISK_PATHS_FILE_MAX_BYTES,
  parseHighRiskPathsFile,
} from "../core";
import { REPOSITORY_CONFIG_PATH } from "../repository-config";
import { evaluate, ruleRequirement, type RuleRequirement } from "./evaluate/evaluate";
import { applyProfile, type CloseoutRoute } from "./evaluate/profile";
import { PolicyReadUnavailable } from "./policy/git";
import { filled, loadFileAt, type LoadPolicyInput, type PolicyLoadOutcome } from "./policy/load";
import type {
  PolicyProfiles,
  ResolvedPolicyPresent,
  ResolvedRequirement,
  ResolvedSetup,
  VerifyConfig,
} from "./types";

export type PolicyCheck = {
  id: string;
  kind: string;
  file: string;
  stage?: { id: string; config: VerifyConfig };
  paths?: string[];
  except?: string[];
  minChangedLines?: number;
  after?: string[];
  optional?: true;
  skippedBy: string[];
  addedBy: string[];
  timeoutSeconds?: number;
  executable?: string;
  command?: string;
  fast?: boolean;
  runInCi?: true;
  scope?: string;
  failOn?: string;
  independence?: { differentSession: boolean; differentModel: boolean };
  attempts?: number;
};

/* Why: `error` is what blocks this work before any check runs, and `note` says why a profile skipped nothing. */
export type ChecksPreview = {
  error?: string;
  note?: string;
  checks: { id: string; runs: boolean; reason?: string }[];
};

export type PolicyChecks = {
  digest: string | null;
  error?: string;
  checks: PolicyCheck[];
  preparation?: PolicyCheck[];
  retry?: { attempts: number; fixRounds: number; scope: string };
  profiles?: string[];
  preview?: ChecksPreview;
};

export type PreviewChange = { paths: readonly string[]; route?: CloseoutRoute };

export async function viewChecks(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  commit: string,
  loaded: PolicyLoadOutcome,
  change?: PreviewChange,
): Promise<PolicyChecks> {
  if (!loaded.ok && loaded.unread) throw new PolicyReadUnavailable(loaded.message);
  if (!loaded.ok) return { digest: null, error: loaded.message, checks: [] };
  const { policy } = loaded;
  if (policy.source === "none") return { digest: null, checks: [] };
  return {
    digest: policy.digest,
    profiles: Object.keys(policy.profiles ?? {}),
    preparation: policy.setup.map((item) => checkOf(policy, item, fileOf(policy, item.id))),
    retry: {
      attempts: policy.retry?.maxFailedAttemptsPerItem ?? 3,
      fixRounds: policy.retry?.fix_rounds_per_item ?? 3,
      scope: policy.retry?.scope ?? "task",
    },
    checks: [
      ...policy.items.map((item) => checkOf(policy, item, fileOf(policy, item.id))),
      ...(policy.rules ?? []).map((rule) =>
        checkOf(policy, ruleRequirement(rule), REPOSITORY_CONFIG_PATH),
      ),
    ],
    ...(change
      ? { preview: previewOf(policy, change, await highRiskGlobsOnMain(input, commit)) }
      : {}),
  };
}

/* Why: A check's ID starts with the names of the imports that lead to it. */
function fileOf(policy: ResolvedPolicyPresent, id: string): string {
  const prefix = id.slice(0, Math.max(0, id.lastIndexOf("/")));
  return policy.importFiles?.[prefix] ?? policy.entryPath;
}

function naming(profiles: PolicyProfiles | undefined, list: "skip" | "add", id: string): string[] {
  return Object.entries(profiles ?? {}).flatMap(([name, profile]) =>
    profile[list]?.includes(id) ? [name] : [],
  );
}

function checkOf(
  policy: ResolvedPolicyPresent,
  item: ResolvedRequirement | RuleRequirement | ResolvedSetup,
  file: string,
): PolicyCheck {
  const check: PolicyCheck = {
    id: item.id,
    kind: item.kind,
    file,
    skippedBy: naming(policy.profiles, "skip", item.id),
    addedBy: naming(policy.profiles, "add", item.id),
  };
  check.attempts = item.kind === "setup" ? 2 : (policy.retry?.maxFailedAttemptsPerItem ?? 3);
  if ("timeoutSeconds" in item) check.timeoutSeconds = item.timeoutSeconds;
  if ("scope" in item && item.scope) check.scope = item.scope;
  if ("failOn" in item) check.failOn = item.failOn;
  if ("independence" in item) check.independence = item.independence;
  // Security: Arguments can contain inline credentials or arbitrary scripts. Only identify known tools.
  if (
    "exec" in item &&
    item.exec[0] &&
    /^(?:bun|npm|pnpm|yarn|npx|go|cargo|make|just|deno|pytest|python3?|node|ruby|bash|sh|docker|uv|gradle|mvn|dotnet)$/.test(
      item.exec[0],
    )
  ) {
    check.executable = item.exec[0];
    // Security: Expose only a fixed vocabulary of non-sensitive subcommands and flags.
    check.command = item.exec.every(
      (arg, index) =>
        !index ||
        /^(?:run|test|install|lint|format|check|typecheck|build|verify|links|knip|fmt:check|build:dashboard|verify:proof|origin\/main|--(?:frozen-lockfile|no-orphans|changed|(?:parallel|timeout)=\d{1,6}))$/.test(
          arg,
        ),
    )
      ? item.exec.join(" ")
      : item.exec[0] + " …";
  }
  if (item.kind === "command" && "run_in" in item && item.run_in === "ci") check.runInCi = true;
  if (item.kind === "command" && "fast" in item && item.fast) check.fast = true;
  if ("stageId" in item) check.stage = { id: item.stageId, config: item.config };
  if (item.paths !== undefined) check.paths = item.paths;
  if (item.except !== undefined) check.except = item.except;
  if ("minChangedLines" in item && item.minChangedLines !== undefined)
    check.minChangedLines = item.minChangedLines;
  if ("after" in item && item.after !== undefined) check.after = item.after;
  if ("optional" in item && item.optional === true) check.optional = true;
  return check;
}

/* Invariant: Closeout's own code decides here, with no evidence. Nobody knows the line count yet, so it
   counts as fitting the route, and a review's `minChangedLines` isn't judged. */
function previewOf(
  policy: ResolvedPolicyPresent,
  { paths, route }: PreviewChange,
  baseHighRiskGlobs: readonly string[],
): ChecksPreview {
  const chosen = applyProfile(policy, route, { paths, lines: 0, baseHighRiskGlobs });
  if (!chosen.ok) return { error: chosen.message, checks: [] };
  const judged = evaluate(chosen.policy, [], {
    base: "",
    head: "",
    gate: "beforePR",
    task: "preview",
    candidate: { session: "", model: "", provider: "" },
    changedPaths: paths,
  });
  return {
    ...(chosen.note === undefined ? {} : { note: chosen.note }),
    checks: judged.items.map(({ id, state, message }) =>
      state === "skipped" ? { id, runs: false, reason: message } : { id, runs: true },
    ),
  };
}

async function highRiskGlobsOnMain(
  input: Pick<LoadPolicyInput, "repo" | "git">,
  commit: string,
): Promise<string[]> {
  const read = await filled(input, () => loadFileAt(input, commit, HIGH_RISK_PATHS_FILE));
  if (!read.ok) throw new PolicyReadUnavailable(read.message);
  if (read.bytes === null) return [];
  return parseHighRiskPathsFile(
    new TextDecoder().decode(read.bytes.subarray(0, HIGH_RISK_PATHS_FILE_MAX_BYTES)),
  );
}
