import type { PluginDefinition } from "./api";

export type LanguageDescriptor = Readonly<{
  id: string;
  version: string;
  api: 1;
  manifests: readonly string[];
  extensions: readonly string[];
  selectors: readonly {
    id: TestSelect["runner"];
    ciOnly?: boolean;
    direct?: boolean;
    packageRoots?: boolean;
  }[];
}>;
export interface LanguagePlugin {
  readonly definition: PluginDefinition & { kind: "language" };
  readonly language: LanguageDescriptor;
}
export type LanguageMatch = { id: string; version: string; roots: string[] };
export type ToolSuggestion = { binary: string; name: string; version: string; marker: string };
export type LanguageRoot = {
  has(file: string): boolean;
  read(file: string): string | undefined;
  inherited(file: string): boolean;
};
export type LanguageRunner = {
  language: LanguageDescriptor;
  tools(root: LanguageRoot): ToolSuggestion[];
  selectors(services: LanguageServices): Partial<Record<TestSelect["runner"], LanguageSelector>>;
};
export type LanguageSelector = {
  adapter: TestAdapter;
  validate(exec: readonly string[]): string | undefined;
};
/* Security: Only runner modules built with Paws receive these operations. Installed packages supply metadata only. */
export type LanguageServices = {
  pathMatches(pattern: string, path: string): boolean;
  pathsMatch(pattern: string, path: string): boolean;
  anyPathMatches(
    patterns: readonly string[],
    paths: readonly string[],
    except?: readonly string[],
  ): boolean;
  excludeCiOnly(
    context: TestContext,
    selection: Extract<TestSelection, { mode: "selected" }>,
  ): Extract<TestSelection, { mode: "selected" }>;
  git(cwd: string, args: string[], env: Record<string, string>): Promise<{ ok: boolean }>;
  spawnArgv(
    argv: string[],
    cwd: string,
    env: Record<string, string>,
    seconds: number,
    tap: undefined,
    limit: number,
  ): Promise<{
    started: boolean;
    timedOut: boolean;
    truncated: boolean;
    exitCode: number | null;
    stdout: string;
    stderr: string;
  }>;
};
export type TestSelect = {
  runner: "bun" | "vitest" | "jest" | "go" | "cargo" | "nextest" | "pytest";
  always?: string[];
  full_on?: string[];
  ci_only?: string[];
  max_selected?: number;
  over_max?: "full" | "direct";
  package_roots?: string[];
};

export type TestChange = { status: string; path: string; oldPath?: string };

export type TestSelection =
  | { mode: "full"; reasons: string[]; files?: number }
  | {
      mode: "selected";
      targets: string[];
      reasons: string[];
      direct?: true;
      exact?: true;
      affected?: number;
    };

export type TestInvocation = { cwd: string; argv: string[] };

export type TestReport =
  | { kind: "junit"; paths: string[]; missing?: string; classnameIsFile?: boolean }
  | {
      kind: "parsed";
      path: string;
      parse(
        text: string,
      ): { ok: true; cases: number; failures: FailedTest[] } | { ok: false; message: string };
    }
  | { kind: "none" };

export type TestPlan = {
  selection: TestSelection;
  invocations: TestInvocation[];
  report: TestReport;
  intentionallyEmpty?: boolean;
  problem?: string;
  note?: string;
};

export type Snapshot = { paths: ReadonlySet<string>; read(path: string): string | undefined };

export type TestContext = {
  item: {
    id: string;
    kind: "command";
    gate: "beforePR";
    exec: string[];
    timeoutSeconds: number;
    dir?: string;
    paths?: string[];
    except?: string[];
    select: TestSelect;
  };
  cwd: string;
  dir: string;
  base: string;
  head: string;
  reportDir: string;
  env: Record<string, string>;
  deadline: number;
  changes(): Promise<TestChange[]>;
  readAtBase(path: string): Promise<string | undefined>;
  readAtHead(path: string): Promise<string | undefined>;
  snapshot(commit: string, read?: RegExp | null): Promise<Snapshot>;
};

export type TestAdapter = {
  plan(context: TestContext): TestPlan | Promise<TestPlan>;
  full(context: TestContext): TestPlan;
  retryFiles?(
    context: TestContext,
    selection: Extract<TestSelection, { mode: "selected" }>,
  ): TestPlan | undefined;
  fullFiles?(context: TestContext): Promise<number | undefined>;
  plansInDir?: true;
};

export type FailedTest = {
  file?: string;
  name?: string;
  message: string;
  kind: "failed" | "error" | "skipped-crash";
};
