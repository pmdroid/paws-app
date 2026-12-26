export const AREAS: Record<string, readonly string[]> = {
  core: [
    "boundaries",
    "issue-intake",
    "item-order-native",
    "session-mirror",
    "source-events",
    "source-test-fixture",
    "work-start*",
  ],
  contract: [
    "agent-provider",
    "issue-provider-contract",
    "issue-provider-github",
    "issue-sources",
    "plugin-administration",
    "plugin-agent-member-run",
    "plugin-agent-sign-in",
    "plugin-packages",
    "plugin-package-install",
    "plugin-package-startup",
    "plugin-sdk",
    "plugin-startup",
    "source-wiring",
  ],
  linear: [
    "linear-parity",
    "linear-plugin-*",
    "linear-session-mirror",
    "linear-source",
    "linear-switch",
  ],
  jira: ["issue-source-jira"],
  vm: [
    "hetzner-*",
    "issue-vm-dispatch",
    "issue-vm-hetzner-runtime",
    "issue-vm-provider-*",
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
