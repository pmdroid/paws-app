import type { ResolvedCommand, TestSelect } from "../types";

export type SelectedCommand = ResolvedCommand & { select: TestSelect };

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
  | { kind: "go-json"; path: string }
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
  item: SelectedCommand;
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

export type TestRetry = { attempt: number; files: readonly string[] };

export type FailedTest = {
  file?: string;
  name?: string;
  message: string;
  kind: "failed" | "error" | "skipped-crash";
};

export type StoredFailedTests = { total: number; shown: FailedTest[] };

export type StoredTestSelection = {
  mode: "full" | "selected";
  reasons: string[];
  selected: number;
  files?: number;
  total?: number;
  base: string;
  head?: string;
  selectedBy?: "graph" | "direct";
  exact?: true;
  targets?: string[];
};
