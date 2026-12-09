import { journalCaught } from "../../journal";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative } from "node:path";
import { readAt, snapshotAt, testChanges } from "./git";
import { MAX_GO_REPORT_BYTES, parseGoJson } from "./go-json";
import { MAX_REPORT_BYTES, parseJunit } from "./junit";
import { adapterFor } from "./select";
import { pytestMayStopEarly } from "./pytest";
import type {
  FailedTest,
  SelectedCommand,
  TestAdapter,
  TestContext,
  TestInvocation,
  TestPlan,
  TestRetry,
  TestSelection,
} from "./types";

export type TestExecuted = { code: number; timedOut: boolean; cancelled?: boolean };

export type TestCheckResult<R> = {
  ok: boolean;
  results: R[];
  selection: TestSelection;
  failures: FailedTest[];
  problem?: string;
  note?: string;
};

export async function runTestCheck<R extends TestExecuted>(input: {
  item: SelectedCommand;
  cwd: string;
  base: string;
  head: string;
  env: Record<string, string>;
  execute: (invocation: TestInvocation, timeoutSeconds: number) => Promise<R>;
  adapter?: TestAdapter;
  reportRoot?: string;
  retry?: TestRetry;
}): Promise<TestCheckResult<R>> {
  const { item, cwd, base, head, env } = input;
  const reportDir = mkdtempSync(join(input.reportRoot ?? tmpdir(), "paws-test-report-"));
  const deadline = Date.now() + item.timeoutSeconds * 1000;
  try {
    const context: TestContext = {
      item,
      cwd,
      dir: item.dir === undefined ? cwd : join(cwd, item.dir),
      base,
      head,
      reportDir,
      env,
      deadline,
      changes: () => testChanges(cwd, base, head, env),
      readAtBase: (path) => readAt(cwd, base, path, env),
      readAtHead: (path) => readAt(cwd, head, path, env),
      snapshot: (commit, read) => snapshotAt(cwd, commit, env, read),
    };
    const adapter = input.adapter ?? adapterFor(item.select.runner);
    const plan =
      item.dir === undefined || adapter.plansInDir
        ? await planOf(adapter, context, input.retry)
        : inDir(adapter, context);
    if (plan.problem !== undefined) {
      return {
        ok: false,
        results: [],
        selection: plan.selection,
        failures: [],
        problem: plan.problem,
      };
    }
    const results: R[] = [];
    let ran = true;
    for (const invocation of plan.invocations) {
      const left = (deadline - Date.now()) / 1000;
      const result = left > 0 ? await input.execute(invocation, left) : undefined;
      if (result) results.push(result);
      if (!result || result.timedOut || result.cancelled) {
        ran = false;
        break;
      }
    }
    const read = ran ? projectPaths(readReport(plan), plan, cwd, item.dir) : { failures: [] };
    if (read.failures.length && (await mayStopEarly(context)))
      read.failures.push({
        kind: "skipped-crash",
        message: "Fail-fast options may have left tests unrun",
      });
    const ok =
      ran &&
      results.every((result) => result.code === 0) &&
      read.problem === undefined &&
      read.failures.length === 0;
    return {
      ok,
      results,
      selection: await withFullFileCount(adapter, context, plan.selection),
      ...read,
      ...(plan.note ? { note: plan.note } : {}),
    };
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

async function withFullFileCount(
  adapter: TestAdapter,
  context: TestContext,
  selection: TestSelection,
): Promise<TestSelection> {
  if (selection.mode !== "full" || selection.files !== undefined || !adapter.fullFiles)
    return selection;
  try {
    const files = await adapter.fullFiles(context);
    return files === undefined ? selection : { ...selection, files };
  } catch (error) {
    journalCaught(error, "tests.withFullFileCount", context.item.id);
    return selection;
  }
}

export async function planTestSelection(
  input: Pick<TestContext, "item" | "cwd" | "base" | "head" | "env">,
): Promise<TestSelection | null> {
  const { cwd, base, head, env } = input;
  const { dir } = input.item;
  const adapter = adapterFor(input.item.select.runner);
  if (dir !== undefined && !adapter.plansInDir)
    return { mode: "full", reasons: [dirReason(input.item)] };
  try {
    const plan = await adapter.plan({
      ...input,
      dir: dir === undefined ? cwd : join(cwd, dir),
      reportDir: tmpdir(),
      deadline: Date.now() + input.item.timeoutSeconds * 1000,
      changes: () => testChanges(cwd, base, head, env),
      readAtBase: (path) => readAt(cwd, base, path, env),
      readAtHead: (path) => readAt(cwd, head, path, env),
      snapshot: (commit, read) => snapshotAt(cwd, commit, env, read),
    });
    return plan.problem === undefined ? plan.selection : null;
  } catch (error) {
    journalCaught(error, "tests.planTestSelection", input.item.id);
    return null;
  }
}

export function missingDir(checkout: string, dir: string | undefined, head: string) {
  if (dir === undefined || statSync(join(checkout, dir), { throwIfNoEntry: false })?.isDirectory())
    return undefined;
  return `dir ${dir} does not exist at ${head}`;
}

export function failedTestFiles(failures: readonly FailedTest[]): string[] | undefined {
  const files = failures.map((failure) => (failure?.kind === "failed" ? failure.file : undefined));
  if (
    !files.length ||
    !files.every((file): file is string => typeof file === "string" && file.length > 0)
  )
    return undefined;
  return [...new Set(files)].sort();
}

async function planOf(
  adapter: TestAdapter,
  context: TestContext,
  retry?: TestRetry,
): Promise<TestPlan> {
  try {
    if (adapter.files && retry && !(await mayStopEarly(context))) {
      const { paths } = await context.snapshot(context.head, null);
      const { dir } = context.item;
      const targets = [...retry.files];
      if (
        targets.length &&
        targets.every(
          (file) => paths.has(file) && (dir === undefined || file.startsWith(`${dir}/`)),
        )
      ) {
        const reason = `rerunning ${targets.length} failed files from attempt ${retry.attempt}`;
        return {
          ...adapter.files(context, { mode: "selected", targets, reasons: [reason] }),
          note: reason,
        };
      }
    }
    return await adapter.plan(context);
  } catch (error) {
    journalCaught(error, "tests.planOf.plan", context.item.id);
    const plan = adapter.full(context);
    const why = error instanceof Error ? error.message : String(error);
    return {
      ...plan,
      selection: { mode: "full", reasons: [...plan.selection.reasons, `planning failed: ${why}`] },
    };
  }
}

function mayStopEarly(context: TestContext): boolean | Promise<boolean> {
  return context.item.select.runner === "pytest"
    ? pytestMayStopEarly(context).catch((error: unknown) => {
        journalCaught(error, "tests.pytestMayStopEarly", context.item.id);
        return true;
      })
    : context.item.exec.some((arg) => /^--bail(?:=|$)/.test(arg));
}

function dirReason(item: SelectedCommand): string {
  return `select with dir runs the full suite for runner ${item.select.runner}`;
}

function inDir(adapter: TestAdapter, context: TestContext): TestPlan {
  return {
    ...adapter.full(context),
    selection: { mode: "full", reasons: [dirReason(context.item)] },
  };
}

function projectPaths(
  read: { failures: FailedTest[]; problem?: string },
  plan: TestPlan,
  cwd: string,
  dir: string | undefined,
): { failures: FailedTest[]; problem?: string } {
  if (plan.report.kind !== "junit") return read;
  const failures = read.failures.map((failure) => {
    if (failure.file === undefined) return failure;
    const file = isAbsolute(failure.file)
      ? relative(cwd, failure.file)
      : posix.join(dir ?? "", failure.file);
    return { ...failure, file };
  });
  return { ...read, failures };
}

function readReport(plan: TestPlan): { failures: FailedTest[]; problem?: string } {
  if (plan.report.kind === "none") return { failures: [] };
  if (plan.report.kind === "go-json") {
    const { path } = plan.report;
    let text: string;
    try {
      if (statSync(path).size > MAX_GO_REPORT_BYTES) {
        return { failures: [], problem: `test report ${path} is larger than 64 MB` };
      }
      text = readFileSync(path, "utf8");
    } catch (error) {
      journalCaught(error, "tests.readReport.goJson", null, "the report may be absent");
      return { failures: [], problem: `test report ${path} is missing` };
    }
    const parsed = parseGoJson(text);
    if (!parsed.ok) return { failures: [], problem: `test report ${path} ${parsed.message}` };
    if (parsed.cases === 0 && !plan.intentionallyEmpty) {
      return { failures: parsed.failures, problem: "the test report lists no tests" };
    }
    return { failures: parsed.failures };
  }
  const failures: FailedTest[] = [];
  let cases = 0;
  for (const path of plan.report.paths) {
    let text: string;
    try {
      if (statSync(path).size > MAX_REPORT_BYTES) {
        return { failures, problem: `test report ${path} is larger than 8 MB` };
      }
      text = readFileSync(path, "utf8");
    } catch (error) {
      journalCaught(error, "tests.readReport.readFileSync", null, "the report may be absent");
      const why = plan.report.missing ? `: ${plan.report.missing}` : "";
      return { failures, problem: `test report ${path} is missing${why}` };
    }
    const parsed = parseJunit(text, plan.report.classnameIsFile);
    if (!parsed.ok) return { failures, problem: `test report ${path} ${parsed.message}` };
    cases += parsed.cases;
    failures.push(...parsed.failures);
  }
  if (cases === 0 && !plan.intentionallyEmpty) {
    return { failures, problem: "the test report lists no tests" };
  }
  return { failures };
}
