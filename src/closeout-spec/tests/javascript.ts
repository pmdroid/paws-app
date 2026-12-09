import { basename } from "node:path/posix";
import { anyPathMatches, pathMatches } from "../evaluate/paths";
import type { TestSelect } from "../types";
import { affectedTests, directTests, knownType, testFilesOf } from "./graph";
import type { Snapshot, TestAdapter, TestContext, TestPlan } from "./types";

const SHARED =
  /^(bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig[^/]*\.json)$/;

export type JavaScriptRunner = {
  name: TestSelect["runner"];
  commands: readonly (readonly string[])[];
  config: RegExp;
  preloads?: (snapshot: Snapshot) => string[];
  invocation(
    context: TestContext,
    files: readonly string[] | undefined,
  ): Pick<TestPlan, "invocations" | "report" | "problem">;
};

function fullPlan(
  runner: JavaScriptRunner,
  context: TestContext,
  reasons = [`the ${runner.name} runner runs the full suite`],
): TestPlan {
  return { selection: { mode: "full", reasons }, ...runner.invocation(context, undefined) };
}

async function plan(runner: JavaScriptRunner, context: TestContext): Promise<TestPlan> {
  const { item } = context;
  const required = item.select.always ?? [];
  const [changes, base, head] = await Promise.all([
    context.changes(),
    context.snapshot(context.base),
    context.snapshot(context.head),
  ]);
  const missing = required.filter((path) => !head.paths.has(path));
  if (missing.length > 0) {
    return {
      selection: { mode: "full", reasons: [] },
      invocations: [],
      report: { kind: "none" },
      problem: `select.always names ${missing.join(", ")}, which the head doesn't have`,
    };
  }
  const ciOnly = new Set(
    [...new Set([...testFilesOf(head), ...required])].filter((path) =>
      item.select.ci_only?.some((pattern) => pathMatches(pattern, path)),
    ),
  );
  const ciReasons = [...ciOnly].map((path) => `${path} matches select.ci_only and runs in CI`);
  const always = required.filter((path) => !ciOnly.has(path));
  const changed = new Set(changes.flatMap((change) => [change.path, change.oldPath ?? []].flat()));
  const preloads = new Set([base, head].flatMap((snapshot) => runner.preloads?.(snapshot) ?? []));
  const reasons: string[] = [];
  let sharesEverything = false;
  for (const path of [...changed].sort()) {
    const name = basename(path);
    if (
      SHARED.test(name) ||
      (name === "package.json" && !onlyPackageScriptsChanged(base.read(path), head.read(path))) ||
      runner.config.test(name) ||
      preloads.has(path)
    ) {
      reasons.push(`${path} changed`);
      sharesEverything = true;
    } else if (item.select.full_on?.some((pattern) => pathMatches(pattern, path))) {
      reasons.push(`${path} matches select.full_on`);
      sharesEverything = true;
    } else if (!knownType(path) && anyPathMatches(item.paths ?? ["**"], [path], item.except)) {
      reasons.push(`${path} changed, and the ${runner.name} runner doesn't know its file type`);
    }
  }
  const atBase = affectedTests(base, changed);
  const atHead = affectedTests(head, changed);
  reasons.push(...atBase.problems.map((problem) => `at base: ${problem}`));
  reasons.push(...atHead.problems.map((problem) => `at head: ${problem}`));
  const opaque = new Map([...atHead.opaque].filter(([path]) => !ciOnly.has(path)));
  const reaching = [...new Set([...atBase.affected, ...atHead.affected])].filter(
    (path) => head.paths.has(path) && !atHead.opaque.has(path) && !ciOnly.has(path),
  );
  const selected = [...reaching, ...opaque.keys()];
  const targets = [...new Set([...selected, ...always])].sort();
  if (
    required.length === 0 &&
    atHead.opaque.size === 0 &&
    ![...atBase.affected, ...atHead.affected].some((path) => head.paths.has(path))
  ) {
    reasons.push("no test file reaches a changed path, and select.always is empty");
  }
  const max = item.select.max_selected;
  if (max !== undefined && targets.length > max) {
    reasons.push(`${targets.length} test files are selected, more than max_selected ${max}`);
  }
  if (reasons.length > 0 && (sharesEverything || item.select.over_max !== "direct"))
    return fullPlan(runner, context, reasons);
  const affected = max !== undefined && targets.length > max ? targets.length : undefined;
  if (reasons.length > 0)
    return directPlan(runner, context, {
      changed,
      head,
      always,
      opaque,
      reasons,
      affected,
      ciOnly,
      ciReasons,
    });
  return selectedPlan(runner, context, {
    mode: "selected",
    targets,
    reasons: [
      ...ciReasons,
      ...reaching.sort().map((path) => `${path} reaches a changed path`),
      ...[...opaque].map(([path, source]) => opaqueReason(path, source)),
      ...always.map((path) => `${path} is in select.always`),
    ],
  });
}

function onlyPackageScriptsChanged(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  const previous: unknown = JSON.parse(before);
  const current: unknown = JSON.parse(after);
  if (!isManifest(previous) || !isManifest(current)) return false;
  const { scripts: _before, ...base } = previous;
  const { scripts: _after, ...head } = current;
  return Bun.deepEquals(base, head);
}

function isManifest(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function selectedPlan(
  runner: JavaScriptRunner,
  context: TestContext,
  selection: Extract<TestPlan["selection"], { mode: "selected" }>,
): TestPlan {
  if (selection.targets.length === 0)
    return {
      selection,
      invocations: [{ cwd: context.dir, argv: ["true"] }],
      report: { kind: "none" },
    };
  return { selection, ...runner.invocation(context, selection.targets) };
}

function directPlan(
  runner: JavaScriptRunner,
  context: TestContext,
  input: {
    changed: ReadonlySet<string>;
    head: Snapshot;
    always: readonly string[];
    opaque: ReadonlyMap<string, string>;
    reasons: readonly string[];
    affected: number | undefined;
    ciOnly: ReadonlySet<string>;
    ciReasons: readonly string[];
  },
): TestPlan {
  const { changed, head, always, opaque, reasons, ciOnly, ciReasons } = input;
  const siblings = new Set([...changed].map(sourceStem));
  const importers = new Set(directTests(head, changed));
  const direct = testFilesOf(head).filter(
    (path) =>
      !ciOnly.has(path) &&
      !always.includes(path) &&
      (importers.has(path) || siblings.has(testStem(path))),
  );
  const opaqueOnly = [...opaque].filter(
    ([path]) => !direct.includes(path) && !always.includes(path),
  );
  if (direct.length === 0 && always.length === 0)
    return fullPlan(runner, context, [
      ...reasons,
      "the change has no direct test, and select.always is empty",
    ]);
  const targets = [...direct, ...always, ...opaqueOnly.map(([path]) => path)].sort();
  return selectedPlan(runner, context, {
    mode: "selected",
    direct: true,
    targets,
    ...(input.affected !== undefined ? { affected: input.affected } : {}),
    reasons: [
      ...ciReasons,
      ...reasons,
      "running the change's direct tests and leaving the rest to CI",
      ...direct.map((path) => `${path} is a direct test of the change`),
      ...always.map((path) => `${path} is in select.always`),
      ...opaqueOnly.map(([path, source]) => opaqueReason(path, source)),
    ],
  });
}

function opaqueReason(path: string, source: string): string {
  const prefix = path === source ? path : `${path} reaches ${source}, which`;
  return `${prefix} has a non-literal dynamic import or require, so it always runs`;
}

function sourceStem(path: string): string {
  return path.replace(/\.[^./]+$/, "");
}

function testStem(path: string): string {
  return path.replace(/(\.|_)(test|spec)\.[^./]+$/, "");
}

export function javascriptAdapter(runner: JavaScriptRunner): TestAdapter {
  return {
    plan: (context) => plan(runner, context),
    full: (context) => fullPlan(runner, context),
    files: (context, selection) => selectedPlan(runner, context, selection),
    fullFiles: async (context) => {
      const { item } = context;
      const head = await context.snapshot(context.head, null);
      return testFilesOf(head).filter((path) => !item.dir || path.startsWith(`${item.dir}/`))
        .length;
    },
  };
}

export function javascriptExecError(
  runner: JavaScriptRunner,
  exec: readonly string[],
): string | undefined {
  for (const command of runner.commands) {
    const rest = exec.slice(command.length);
    if (command.every((part, index) => exec[index] === part) && rest.every(isFlag)) {
      return undefined;
    }
  }
  const named = runner.commands.map((command) => `"${command.join(" ")}"`).join(", ");
  return `select runner ${runner.name} needs exec to start with ${named} and pass only flags, as --flag=value`;
}

function isFlag(part: string): boolean {
  return part.startsWith("-");
}
