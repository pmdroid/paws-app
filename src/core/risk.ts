export type RiskTier = "high" | "normal";
export type RiskClassification = {
  tier: RiskTier;
  paths: string[];
};

/* Invariant: The folders with Paws' own rules. Routing, a skipped check and the short check after a conflict fix never apply to them, whoever has to approve them. */
export const BUILT_IN_HIGH_RISK_GLOBS = [".agents/**", ".paws/**", ".rulecheck/**"] as const;
export type RuleFileGlob = (typeof BUILT_IN_HIGH_RISK_GLOBS)[number];
/* Security: In a configuration repository these files say who may start an agent, so `merge.rule_files` can't leave them to the checks. */
export const WORKFLOW_FILES = ".paws/workflows/**";
/* Security: These folders count at every depth, because a policy can import `apps/web/.agents/checks.yaml`. */
export const ruleFolderPaths = (folders: readonly string[]) => folders.map((glob) => `**/${glob}`);
export const RULE_FILE_PATHS: readonly string[] = ruleFolderPaths(BUILT_IN_HIGH_RISK_GLOBS);
export const HIGH_RISK_GLOB_MAX = 300;
export const HIGH_RISK_GLOBS_MAX = 200;

/* Why: Why `glob` is not a high-risk glob, or null when it is one. A glob matches the whole
 * repository-relative path, so `src/auth/**` covers everything under `src/auth`. A negated glob
 * would match almost every path, so it is refused rather than read as an exclusion.
 */
export function highRiskGlobError(glob: string): string | null {
  if (glob.length === 0) return "is empty";
  if (glob.length > HIGH_RISK_GLOB_MAX) return `is longer than ${HIGH_RISK_GLOB_MAX} characters`;
  if (glob !== glob.trim()) return "has leading or trailing spaces";
  if ([...glob].some((char) => char.charCodeAt(0) < 32)) return "has a control character";
  if (glob.startsWith("!")) return "cannot be negated; the list only adds high-risk paths";
  if (glob.startsWith("/")) return "must be relative to the repository root";
  if (glob.includes("\\")) return "must use / between directories";
  if (glob.split("/").some((part) => part === "." || part === ".."))
    return "must stay in the repository";
  return null;
}

/* Security: What main's policy loads from outside the rule folders. A skill is its whole folder, so a file that a change adds there counts too. */
export function loadedRuleFiles(loaded: Iterable<string>): string[] {
  const outside = classifyRisk([...loaded], ["**"]).paths.filter(
    (path) => classifyRisk([path], RULE_FILE_PATHS).tier === "normal",
  );
  const skills = outside.filter((path) => path.endsWith("/SKILL.md"));
  return [...outside, ...skills.map((path) => path.replace(/SKILL\.md$/, "**"))];
}

/* Why: A listed path can hold characters that mean something else in a glob, such as `app/[id]/checks.yaml`. */
export function classifyRisk(
  changed: readonly string[],
  globs: readonly string[],
): RiskClassification {
  const matchers = globs
    .filter((glob) => highRiskGlobError(glob) === null)
    .map((glob) => new Bun.Glob(glob));
  const paths = [...new Set(changed)]
    .filter((path) => globs.includes(path) || matchers.some((matcher) => matcher.match(path)))
    .sort();
  return { tier: paths.length > 0 ? "high" : "normal", paths };
}

/* Why: An older Paws also saved "settings" and "file" for paths that no longer need a person before the merge. */
export type RiskList = "settings" | "file" | "built-in" | "rule-files";
export type RiskMatch = { path: string; lists: RiskList[] };

/* Security: Which of the changed files need a person before the merge: the rule folders that main
 * asks a person about, and the file with that choice when the change edits the choice itself. */
export function classifyRuleFiles(
  changed: readonly string[],
  person: readonly string[],
  choiceChangedIn: string | null,
): RiskClassification & { matches: RiskMatch[] } {
  const asked = classifyRisk(changed, person).paths;
  const paths = [...new Set([...asked, ...(choiceChangedIn === null ? [] : [choiceChangedIn])])];
  paths.sort();
  return {
    tier: paths.length > 0 ? "high" : "normal",
    paths,
    matches: paths.map((path) => ({
      path,
      lists: [
        ...(asked.includes(path) ? (["built-in"] as const) : []),
        ...(path === choiceChangedIn ? (["rule-files"] as const) : []),
      ],
    })),
  };
}

export const RULE_FILE_CHOICE_CHANGED = "changes who approves Paws' rule files";

const LISTED_PATHS = 20;

export function riskLine(risk: RiskClassification | null): string {
  if (risk === null) return "Risk: unknown — Paws could not read the paths this change touches";
  if (risk.tier === "normal") return "Risk: normal — no high-risk path changed";
  const listed = risk.paths.slice(0, LISTED_PATHS).map(codeSpan).join(", ");
  const more = risk.paths.length - LISTED_PATHS;
  return `Risk: high — ${listed}${more > 0 ? ` and ${more} more` : ""}`;
}

export function riskCarryOverReason(approvedHead: string, changed: readonly string[]): string {
  const files = changed.length
    ? ` (${riskLine({ tier: "high", paths: [...changed] }).replace(/^Risk: high — /, "")})`
    : "";
  return `The approval of ${approvedHead.slice(0, 7)} carried over: none of the files the fix changed since then is a high-risk path${files}.`;
}

function codeSpan(path: string): string {
  const longest = Math.max(0, ...(path.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = path.startsWith("`") || path.endsWith("`") ? " " : "";
  return `${fence}${pad}${path}${pad}${fence}`;
}
