import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

const TEST_FILE = /(^|\/)(test|fixtures|dist)\/|\.test(?:-support)?\.tsx?$/;
const PACKAGE = "@pmdroid/paws-plugin-";

/* Invariant: These names are also plain words, so only the full id of the plugin counts. */
const PLAIN_WORDS = new Set([
  "accessibility",
  "ci-main",
  "cost-export",
  "mcp",
  "page-speed",
  "screenshots",
  "security-scan",
]);

/* Invariant: `names` are what code calls a plugin ("opentelemetry"), `labels` what a person reads ("Honeycomb"). */
export type PluginNames = {
  readonly names: readonly string[];
  readonly labels: readonly string[];
};
export type NamedPlugin = { path: string; line: number; name: string; content: string };
export type AllowedName = { path: string; name: string; reason: string };

const CLIENT = "src/dashboard/src/client";
const GITHUB_APP =
  "The GitHub App form. Paws signs people in with it, also without the GitHub plugin.";
const SIGN_IN = "People sign in to Paws with GitHub, whichever code host they use.";

/* Invariant: An entry with nothing to allow fails the check, so this list only gets shorter. */
export const ALLOWED: readonly AllowedName[] = [
  {
    path: "src/dashboard/src/rulecheck-report.ts",
    name: "Rulecheck",
    reason: "The label of a recorded check stays readable after the package is removed.",
  },
  ...[
    "src/dashboard/src/rulecheck-report.ts",
    "src/dashboard/src/live/provider.ts",
    "src/dashboard/src/live/rulecheck.ts",
    "src/dashboard/src/repository-checks.ts",
    `${CLIENT}/repositories-page.tsx`,
  ].map((path) => ({
    path,
    name: "rulecheck",
    reason: "The persisted report ID, verdict field and repository policy key predate the package.",
  })),
  { path: `${CLIENT}/github-app-setup.ts`, name: "GitHub", reason: GITHUB_APP },
  { path: `${CLIENT}/github-url.ts`, name: "GitHub", reason: GITHUB_APP },
  { path: `${CLIENT}/workspace-github.ts`, name: "GitHub", reason: GITHUB_APP },
  { path: `${CLIENT}/account-settings.ts`, name: "GitHub", reason: SIGN_IN },
  { path: `${CLIENT}/settings-pages.ts`, name: "GitHub", reason: SIGN_IN },
  { path: `${CLIENT}/setup-checklist.ts`, name: "GitHub", reason: SIGN_IN },
  { path: `${CLIENT}/setup-screen.ts`, name: "GitHub", reason: SIGN_IN },
  { path: `${CLIENT}/workspace.ts`, name: "GitHub", reason: SIGN_IN },
  {
    path: `${CLIENT}/skills.ts`,
    name: "GitHub",
    reason: "A skill is read from a public GitHub address, without the plugin.",
  },
  {
    path: `${CLIENT}/mcp-connections-settings.ts`,
    name: "Claude",
    reason: "The example command of a client that connects to Paws.",
  },
];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const either = (words: readonly string[]) =>
  [...words]
    .sort((a, b) => b.length - a.length)
    .map(escaped)
    .join("|");

export function namedPlugins(path: string, source: string, plugins: PluginNames): NamedPlugin[] {
  if (TEST_FILE.test(path)) return [];
  const { program, errors } = parseSync(path, source);
  if (errors.length > 0) throw new Error(`${path}: ${errors[0]!.message}`);
  const lines = source.split("\n");
  const found = new Map<string, NamedPlugin>();
  const names = new Set(plugins.names.filter((name) => !PLAIN_WORDS.has(name)));
  const id = new RegExp(`(?<![\\w-])[a-z][a-z-]*:(${either(plugins.names)})(?![\\w-])`, "g");
  const member = new RegExp(`^(${either([...names])})\\.[a-z]`);
  const label = new RegExp(`(?<!\\w)(${either(plugins.labels)})(?!\\w)`, "g");
  const add = (offset: number, name: string) => {
    const line = source.slice(0, offset).split("\n").length;
    found.set(`${line}:${name}`, { path, line, name, content: lines[line - 1]!.trim() });
  };
  const text = (value: string, start: number, raw = value) => {
    // Why: An escape makes the value shorter than the source, so the line is found in the source.
    const at = (word: string) => start + Math.max(0, raw.indexOf(word));
    if (names.has(value)) return add(start, value);
    const first = member.exec(value)?.[1];
    if (first) add(start, first);
    for (const match of value.matchAll(id)) add(at(match[0]), match[1]!);
    for (const match of value.matchAll(label)) add(at(match[0]), match[1]!);
  };
  const identifier = ({ name, start }: { name: string; start: number }) => {
    if (names.has(name)) add(start, name);
  };
  new Visitor({
    Literal(node) {
      if (typeof node.value === "string") text(node.value, node.start, node.raw ?? node.value);
      else if ("regex" in node) text(node.regex.pattern, node.start);
    },
    TemplateElement(node) {
      text(node.value.cooked ?? node.value.raw, node.start, node.value.raw);
    },
    JSXText(node) {
      text(node.value, node.start);
    },
    Identifier: identifier,
    JSXIdentifier: identifier,
  }).visit(program);
  return [...found.values()].sort((a, b) => a.line - b.line);
}

async function pluginNames(root: string): Promise<PluginNames> {
  const names: string[] = [];
  const labels = new Set<string>();
  for (const file of new Bun.Glob("packages/*/package.json").scanSync({ cwd: root })) {
    const manifest = JSON.parse(readFileSync(join(root, file), "utf8")) as {
      name: string;
      paws?: { label: string };
    };
    if (!manifest.name.startsWith(PACKAGE) || !manifest.paws) continue;
    const name = manifest.name.slice(PACKAGE.length);
    names.push(name);
    if (PLAIN_WORDS.has(name)) continue;
    labels.add(manifest.paws.label);
    const settings = join(root, file, "../src/settings.ts");
    if (!existsSync(settings)) continue;
    const declared = (await import(settings)) as {
      settings?: { presets?: readonly { label: string }[] };
    };
    for (const preset of declared.settings?.presets ?? []) labels.add(preset.label);
  }
  return { names: names.sort(), labels: [...labels].sort() };
}

export function refusedNames(
  found: readonly NamedPlugin[],
  allowed: readonly AllowedName[] = ALLOWED,
): { refused: NamedPlugin[]; unused: AllowedName[] } {
  const matches = (entry: AllowedName, { path, name }: NamedPlugin) =>
    entry.path === path && entry.name === name;
  return {
    refused: found.filter((one) => !allowed.some((entry) => matches(entry, one))),
    unused: allowed.filter((entry) => !found.some((one) => matches(entry, one))),
  };
}

async function main(root: string): Promise<number> {
  const plugins = await pluginNames(root);
  const files = [...new Bun.Glob("src/{dashboard,settings}/**/*.{ts,tsx}").scanSync({ cwd: root })];
  const found = files
    .sort()
    .flatMap((file) => namedPlugins(file, readFileSync(join(root, file), "utf8"), plugins));
  const { refused, unused } = refusedNames(found);
  for (const { path, line, name, content } of refused)
    console.error(
      `${path}:${line}: names the plugin ${name}. Declare it in the plugin. See docs/plugins.md. ${content}`,
    );
  for (const { path, name } of unused)
    console.error(`${path}: no longer names ${name}. Remove its entry from ALLOWED.`);
  if (refused.length + unused.length === 0) return 0;
  console.error(`\n${refused.length} name(s) refused, ${unused.length} unused entry(s).`);
  return 1;
}

if (import.meta.main) {
  const rootIndex = process.argv.indexOf("--root");
  const root = rootIndex === -1 ? join(import.meta.dir, "..") : process.argv[rootIndex + 1]!;
  process.exit(await main(root));
}
