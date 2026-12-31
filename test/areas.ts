export const AREAS: Record<string, readonly string[]> = {
  core: [
    "boundaries",
    "issue-intake",
    "item-order-native",
    "session-mirror",
    "source-events",
    "work-start*",
  ],
  contract: [
    "agent-provider",
    "code-host*",
    "github-code-host",
    "github-issue-repositories",
    "issue-provider-contract",
    "issue-provider-github",
    "issue-sources",
    "plugin-1password-package",
    "plugin-administration",
    "plugin-agent-member-run",
    "plugin-agent-update",
    "plugin-agent-usage-limits",
    "plugin-agent-sign-in",
    "plugin-agent-packages",
    "runner-own-agents",
    "plugin-cost-export-package",
    "plugin-declared-parts",
    "code-host-missing-jobs",
    "github-missing",
    "plugin-guard*",
    "plugin-github-package",
    "plugin-opentelemetry-package",
    "plugin-packages",
    "plugin-package-install",
    "plugin-file-install",
    "plugin-clone-install",
    "plugin-package-startup",
    "plugin-release",
    "plugin-rule-suggestions",
    "plugin-rulecheck",
    "removed-plugins",
    "plugin-scoped-settings",
    "plugin-sdk",
    "plugin-settings-forms",
    "plugin-startup",
    "source-wiring",
  ],
  linear: [
    "linear-missing",
    "linear-session-mirror",
    "linear-source",
    "linear-switch",
    "new-paws-linear",
    "plugin-linear-package",
  ],
  jira: ["issue-source-jira"],
  vm: [
    "hetzner-*",
    "issue-vm-base-disk",
    "issue-vm-dispatch",
    "issue-vm-hetzner-runtime",
    "issue-vm-provider-*",
    "plugin-boat-package",
    "plugin-exe-dev-package",
    "vm-provider*",
  ],
  standalone: ["item-order-native", "standalone-*", "work-start*", "workspace-github-sign-in"],
  "standalone-slow": ["native-work-*"],
};

const PLUGIN_TEST =
  /^(agent-provider|issue-(provider|source)|linear-plugin|plugin-|vm-provider).*\.test\.ts$/;

const matches = (pattern: string, file: string) => new Bun.Glob(`${pattern}.test.ts`).match(file);

export const filesOf = (patterns: readonly string[], files: readonly string[]) =>
  files.filter((file) => patterns.some((pattern) => matches(pattern, file)));

export function areaProblems(
  areas: Readonly<Record<string, readonly string[]>>,
  files: readonly string[],
): string[] {
  const patterns = Object.values(areas).flat();
  return [
    ...files
      .filter((file) => PLUGIN_TEST.test(file) && !patterns.some((p) => matches(p, file)))
      .map((file) => `${file} belongs to no area`),
    ...patterns
      .filter((pattern) => !files.some((file) => matches(pattern, file)))
      .map((pattern) => `${pattern} matches no test file`),
  ];
}
