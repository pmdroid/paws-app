import type { RepositoryConfig, RepositoryRules } from "./parse";

type RuleMode = NonNullable<RepositoryRules["mode"]>;
type SettingSource = "paws.yaml" | "dashboard" | "default";

export function resolveRepositorySettings(
  file: RepositoryConfig | undefined,
  stored: { ruleMode?: RuleMode },
): { ruleMode: { value: RuleMode; source: SettingSource } } {
  const mode = file?.error === undefined ? file?.rules?.mode : undefined;
  if (mode !== undefined) return { ruleMode: { value: mode, source: "paws.yaml" } };
  if (stored.ruleMode !== undefined)
    return { ruleMode: { value: stored.ruleMode, source: "dashboard" } };
  return { ruleMode: { value: "shadow", source: "default" } };
}
