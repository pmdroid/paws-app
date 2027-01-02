import type { policyChecks } from "../closeout-spec";
import {
  resolveRepositoryMergeSettings,
  REPOSITORY_CONFIG_PATH,
  type RepositoryConfig,
} from "../repository-config";

const file = REPOSITORY_CONFIG_PATH;
const closeout = ".agents/closeout.yaml";
function name(profile: NonNullable<NonNullable<RepositoryConfig["agents"]>["implementer"]>) {
  return [profile.agent, profile.provider, profile.model, profile.effort]
    .filter(Boolean)
    .join(" · ");
}
function fact(label: string, value: string | number, source = file) {
  return { label, value: String(value), source };
}

// Security: Only project known, non-secret fields. Never serialize run settings, arguments, or plugin configuration.
export function effectivePolicy(
  config: RepositoryConfig,
  policy: Awaited<ReturnType<typeof policyChecks>>,
  local: boolean,
) {
  const { agents, vm, merge, limits } = config;
  const merging = resolveRepositoryMergeSettings(config);
  const group = (title: string, facts: ReturnType<typeof fact>[]) => ({ title, facts });
  const retries = policy.retry;
  const groups = [
    group("Agents", [
      ...(agents?.implementer ? [fact("Implementer", name(agents.implementer))] : []),
      ...(agents?.reviewer ? [fact("Reviewer", name(agents.reviewer))] : []),
      ...Object.entries(agents?.presets ?? {}).map(([key, pair]) =>
        fact(key, name(pair.implementer) + " / " + name(pair.reviewer)),
      ),
      ...(agents?.routing ?? []).map((r) =>
        fact(
          r.name,
          r.paths.join(", ") +
            " · up to " +
            r.maxFiles +
            " files and " +
            r.maxLines +
            " lines · " +
            r.preset +
            (r.checks ? " · " + r.checks : ""),
        ),
      ),
    ]),
    group("Execution", [
      fact("Default command execution", "runner", "Default"),
      fact("VM providers", vm.providers?.join(", ") ?? "None named, so no new VM starts"),
      ...policy.checks
        .filter((check) => !local && check.runInCi)
        .map((check) => fact("Run in CI", check.id, check.file)),
      ...(config.closeout?.check_results
        ? [fact("Check results", config.closeout.check_results)]
        : []),
      ...(
        [
          ["Requested", vm.resources],
          ["Pinned", vm.pinned],
          ["Maximum", vm.max],
        ] as const
      ).flatMap(([label, size]) => [
        ...(size?.cpus !== undefined ? [fact(label + " CPUs", size.cpus)] : []),
        ...(size?.memory_gb !== undefined ? [fact(label + " memory", size.memory_gb + " GB")] : []),
      ]),
      ...(vm.resources?.disk_gb !== undefined ? [fact("Disk", vm.resources.disk_gb + " GB")] : []),
    ]),
    ...(!local
      ? [
          group("Merge", [
            fact(
              "Suggested findings",
              merging.suggestedFindings,
              merge?.suggestedFindings ? file : "Default",
            ),
            fact(
              "Quiet period",
              merging.commentWait.quietSeconds + " s",
              merge?.commentQuietSeconds === undefined ? "Default" : file,
            ),
            fact(
              "Maximum wait",
              merging.commentWait.maxWaitSeconds + " s",
              merge?.commentMaxWaitSeconds === undefined ? "Default" : file,
            ),
            ...(merging.highRiskPaths.length
              ? [fact("High risk paths", merging.highRiskPaths.join(", "))]
              : []),
            fact(
              "Rule files that need a person",
              merging.ruleFilesForPerson.join(", ") || "None",
              merge?.ruleFiles === undefined ? "Default" : file,
            ),
            ...(merging.parallelFiles.length
              ? [fact("Parallel files", merging.parallelFiles.join(", "))]
              : []),
            ...(merging.reviewApps.length
              ? [fact("Review apps", merging.reviewApps.join(", "))]
              : []),
          ]),
        ]
      : []),
    group("Retries & gates", [
      ...(retries
        ? [
            fact("Attempts per check", retries.attempts, closeout),
            fact("Fix rounds", retries.fixRounds, closeout),
            fact("Scope", retries.scope, closeout),
          ]
        : []),
      ...Object.entries(limits ?? {}).flatMap(([key, n]) =>
        typeof n === "number" ? [fact(key.replaceAll("_", " "), n)] : [],
      ),
      ...(config.rulecheck?.mode ? [fact("Rulecheck", config.rulecheck.mode)] : []),
    ]),
  ].filter((g) => g.facts.length);
  return {
    groups,
    probes: config.probes?.length ?? 0,
    preparation: policy.preparation ?? [],
    profiles: policy.profiles ?? [],
  };
}
