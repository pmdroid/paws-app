import { existsSync, readFileSync } from "node:fs";
import { excludeCiOnly } from "./ci-only";
import { dirname, join, posix } from "node:path";
import { anyPathMatches, pathMatches } from "../evaluate/paths";
import {
  isPythonTest,
  namespaceProblems,
  PYTHON_READ,
  pythonAffected,
  pythonTestFiles,
  rootOf,
  under,
} from "./python";
import type { Snapshot, TestAdapter, TestContext, TestPlan } from "./types";

const PREFIXES = [
  ["pytest"],
  ["py.test"],
  ["python", "-m", "pytest"],
  ["python3", "-m", "pytest"],
  ["uv", "run", "pytest"],
  ["uv", "run", "python", "-m", "pytest"],
  ["poetry", "run", "pytest"],
  ["poetry", "run", "python", "-m", "pytest"],
];

const SHARED =
  /^(conftest\.py|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.py|setup\.cfg|pytest\.ini|tox\.ini)$/;
const CONFIG_FILES =
  "pytest.toml .pytest.toml pytest.ini .pytest.ini setup.cfg pyproject.toml tox.ini".split(" ");
const PYTEST_CONFIG = /(^|\/)(\.?pytest\.(?:ini|toml)|setup\.cfg|pyproject\.toml|tox\.ini)$/;
const REFUSED = /^--(keyword|junit-?xml)(=|$)/;
const SHORT_FLAGS = "qvxsl";
const SHORT_VALUED = "pWrocmn";

function optionAllowed(part: string): boolean {
  if (part.startsWith("--")) return !REFUSED.test(part);
  if (!part.startsWith("-") || part.length < 2) return false;
  for (const letter of part.slice(1)) {
    if (SHORT_FLAGS.includes(letter)) continue;
    return SHORT_VALUED.includes(letter);
  }
  return true;
}

function invocation(context: TestContext, raw: TestPlan["selection"], retry = false): TestPlan {
  const selection = raw.mode === "selected" && !retry ? excludeCiOnly(context, raw) : raw;
  if (selection.mode === "selected" && !selection.targets.length)
    return {
      selection,
      invocations: [{ cwd: context.dir, argv: ["true"] }],
      report: { kind: "none" },
    };
  const outfile = join(context.reportDir, "junit.xml");
  const dir = context.item.dir;
  const files = selection.mode === "selected" ? selection.targets : [];
  return {
    selection,
    invocations: [
      {
        cwd: context.dir,
        argv: [
          ...context.item.exec,
          "-o",
          "junit_family=xunit1",
          `--junitxml=${outfile}`,
          ...files.map(
            (file) => `${retry ? "./" : ""}${dir === undefined ? file : posix.relative(dir, file)}`,
          ),
        ],
      },
    ],
    report: { kind: "junit", paths: [outfile] },
  };
}

function fullPlan(
  context: TestContext,
  reasons = ["the pytest runner runs the full suite"],
): TestPlan {
  return invocation(context, { mode: "full", reasons });
}

function within(snapshot: Snapshot, dir: string): Snapshot {
  if (dir === "") return snapshot;
  const paths = new Set([...snapshot.paths].filter((path) => under(dir, path)));
  return { paths, read: (path) => snapshot.read(path) };
}

function customFiles(snapshot: Snapshot): string[] {
  return [...snapshot.paths]
    .filter(
      (path) => PYTEST_CONFIG.test(path) && /^\s*python_files\s*=/m.test(snapshot.read(path) ?? ""),
    )
    .map((path) => `${path} sets python_files`);
}

function outsideDir(context: TestContext, dir: string, always: string[]): TestPlan {
  if (always.length > 0) {
    const reasons = always.map((path) => `${path} is in select.always`);
    return invocation(context, { mode: "selected", targets: [...always].sort(), reasons });
  }
  return {
    selection: { mode: "selected", targets: [], reasons: [`no changed path is inside dir ${dir}`] },
    invocations: [{ cwd: context.dir, argv: ["true"] }],
    report: { kind: "none" },
  };
}

async function plan(context: TestContext): Promise<TestPlan> {
  const { item } = context;
  if (item.select.package_roots === undefined) return fullPlan(context, ["package_roots not set"]);
  const roots = item.select.package_roots.map(rootOf);
  const always = item.select.always ?? [];
  const dir = item.dir ?? "";
  const [changes, fullBase, head] = await Promise.all([
    context.changes(),
    context.snapshot(context.base, PYTHON_READ),
    context.snapshot(context.head, PYTHON_READ),
  ]);
  const base = within(fullBase, dir);
  const inDir = within(head, dir);
  const missing = always.filter((path) => !head.paths.has(path));
  if (missing.length > 0) {
    return {
      selection: { mode: "full", reasons: [] },
      invocations: [],
      report: { kind: "none" },
      problem: `select.always names ${missing.join(", ")}, which the head doesn't have`,
    };
  }
  const changed = new Set(changes.flatMap((change) => [change.path, change.oldPath ?? []].flat()));
  const reasons: string[] = [];
  for (const path of [...changed].sort()) {
    if (SHARED.test(posix.basename(path)) && under(dir, path)) {
      reasons.push(`${path} changed`);
    } else if (item.select.full_on?.some((pattern) => pathMatches(pattern, path))) {
      reasons.push(`${path} matches select.full_on`);
    } else if (
      !path.endsWith(".py") &&
      roots.some((root) => under(root, path)) &&
      anyPathMatches(item.paths ?? ["**"], [path], item.except)
    ) {
      reasons.push(`${path} changed, and it is not a Python file under package_roots`);
    }
  }
  if (reasons.length === 0 && dir !== "" && ![...changed].some((path) => under(dir, path))) {
    return outsideDir(context, dir, always);
  }
  const full = [...customFiles(base), ...customFiles(inDir), ...reasons];
  for (const [at, snapshot] of [
    ["base", base],
    ["head", inDir],
  ] as const) {
    full.push(...namespaceProblems(snapshot, roots).map((problem) => `at ${at}: ${problem}`));
  }
  if (full.length > 0) return fullPlan(context, [...new Set(full)]);
  const atBase = await pythonAffected(context, base, roots, changed, "base");
  const atHead = await pythonAffected(context, inDir, roots, changed, "head");
  full.push(...atBase.problems.map((problem) => `at base: ${problem}`));
  full.push(...atHead.problems.map((problem) => `at head: ${problem}`));
  const selected = [...new Set([...atBase.affected, ...atHead.affected])]
    .filter((path) => head.paths.has(path) && isPythonTest(path))
    .sort();
  const targets = [...new Set([...selected, ...always])].sort();
  if (selected.length === 0 && always.length === 0) {
    full.push("no test file reaches a changed path, and select.always is empty");
  }
  const max = item.select.max_selected;
  if (max !== undefined && targets.length > max) {
    full.push(`${targets.length} test files are selected, more than max_selected ${max}`);
  }
  if (full.length > 0) return fullPlan(context, full);
  return invocation(context, {
    mode: "selected",
    targets,
    reasons: [
      ...selected.map((path) => `${path} reaches a changed path`),
      ...always.map((path) => `${path} is in select.always`),
    ],
  });
}

export const pytestTestAdapter: TestAdapter = {
  plan,
  full: (context) => fullPlan(context),
  files: (context, selection) => invocation(context, selection, true),
  fullFiles: async (context) => {
    const head = within(
      await context.snapshot(context.head, PYTEST_CONFIG),
      context.item.dir ?? "",
    );
    return customFiles(head).length === 0 ? pythonTestFiles(head).length : undefined;
  },
  plansInDir: true,
};

export function pytestExecError(exec: readonly string[]): string | undefined {
  const prefix = PREFIXES.find((start) => start.every((part, index) => exec[index] === part));
  const options = exec.slice(prefix?.length ?? 0);
  if (prefix && options.every(optionAllowed)) {
    return undefined;
  }
  return `select runner pytest needs exec to run pytest, as "pytest", "python -m pytest", "uv run pytest" or "poetry run pytest", and pass only options, as --option=value, without -k or --junitxml`;
}

export async function pytestMayStopEarly(context: TestContext): Promise<boolean> {
  const { exec } = context.item;
  const prefix = PREFIXES.find((parts) => parts.every((part, index) => exec[index] === part));
  if (!prefix || context.env.PYTEST_ADDOPTS) return true;
  if (
    exec
      .slice(prefix.length)
      .some(
        (arg) =>
          /^--(?:maxfail|exitfirst|override-ini|config-file|rootdir)(?:=|$)/.test(arg) ||
          /^-[qvsl]*[xoc]/.test(arg),
      )
  )
    return true;
  const head = await context.snapshot(context.head, null);
  const paths = new Set(
    [...head.paths]
      .filter((path) => PYTEST_CONFIG.test(path))
      .map((path) => join(context.cwd, path)),
  );
  for (let dir = context.dir; ; dir = dirname(dir)) {
    for (const file of CONFIG_FILES) paths.add(join(dir, file));
    if (dirname(dir) === dir) break;
  }
  return [...paths].some(
    (path) => existsSync(path) && /\baddopts\b/.test(readFileSync(path, "utf8")),
  );
}
