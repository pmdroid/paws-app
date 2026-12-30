import type { ResolvedCommand, TestSelect } from "../types";
import type { FailedTest } from "../../plugins";
export type {
  FailedTest,
  TestChange,
  TestSelection,
  TestPlan,
  TestReport,
  TestInvocation,
  Snapshot,
  TestContext,
  TestAdapter,
} from "../../plugins";
export type SelectedCommand = ResolvedCommand & { select: TestSelect };
export type TestRetry = { attempt: number; files: readonly string[] };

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
