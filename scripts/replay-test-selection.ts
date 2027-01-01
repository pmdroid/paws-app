import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { loadHomePolicy } from "../src/closeout-spec/policy/resolve";
import { adapterFor, type TestAdapter, type TestPlan } from "../src/closeout-spec/tests";
import { snapshotAt, testChanges } from "../src/closeout-spec/tests/git";
import { testFilesOf } from "../packages/plugin-language-javascript/src/graph";
import type { SelectedCommand, Snapshot, TestSelection } from "../src/closeout-spec/tests/types";

const GROWTH = 3;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function option(args: string[], name: string, fallback: string): string {
  const found = args.find((arg) => arg.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
}

function selectedCount(plan: TestPlan, head: Snapshot): number {
  return plan.selection.mode === "selected"
    ? plan.selection.targets.length
    : testFilesOf(head).length;
}

function grewTooMuch(current: number, main: number): boolean {
  return current > GROWTH * Math.max(main, 1);
}

function restoredGraphSelection(
  current: TestSelection,
  main: TestSelection,
  maxSelected: number | undefined,
): boolean {
  return (
    current.mode === "selected" &&
    !current.direct &&
    maxSelected !== undefined &&
    current.targets.length <= maxSelected &&
    main.mode === "selected" &&
    main.direct === true &&
    main.affected === undefined &&
    main.reasons.some((reason) =>
      /^at (base|head): .+ has a non-literal dynamic import or require$/.test(reason),
    )
  );
}

async function mainAdapter(
  root: string,
  ref: string,
): Promise<{ adapter: TestAdapter; done(): void }> {
  const dir = mkdtempSync(join(tmpdir(), "paws-replay-main-"));
  git(root, "worktree", "add", "--detach", dir, ref);
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const done = () => {
    git(root, "worktree", "remove", "--force", dir);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const module = (await import(join(dir, "src/closeout-spec/tests/index.ts"))) as {
      bunTestAdapter: TestAdapter;
      adapterFor?: typeof adapterFor;
    };
    return { adapter: module.adapterFor?.("bun") ?? module.bunTestAdapter, done };
  } catch (error) {
    done();
    throw error;
  }
}

/* Why: This repository keeps `setup` in closeout.yaml until the released Paws reads it from paws.yaml, and this
 * Paws refuses it there. The selector needs none of it.
 */
function policyWithoutSetup(root: string) {
  const dir = mkdtempSync(join(tmpdir(), "paws-replay-policy-"));
  try {
    cpSync(join(root, ".agents"), join(dir, ".agents"), { recursive: true });
    const file = join(dir, ".agents/closeout.yaml");
    const { setup: _setup, ...policy } = parse(readFileSync(file, "utf8"));
    writeFileSync(file, stringify(policy));
    const outcome = loadHomePolicy(dir);
    if (!outcome.ok) throw new Error(`cannot load the policy: ${outcome.message}`);
    if (outcome.absent) throw new Error("the repository has no policy");
    return outcome.policy;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function replay(args: string[]): Promise<number> {
  const root = process.cwd();
  const count = Number(option(args, "count", "20"));
  const mainRef = option(args, "main", "origin/main");
  const item = policyWithoutSetup(root).items.find(
    (entry): entry is SelectedCommand => entry.kind === "command" && "select" in entry,
  );
  if (!item) throw new Error("the policy has no command with select");
  const env = { PATH: process.env.PATH ?? "" };
  const snapshots = new Map<string, Promise<Snapshot>>();
  const snapshot = (commit: string) => {
    if (!snapshots.has(commit)) snapshots.set(commit, snapshotAt(root, commit, env));
    return snapshots.get(commit)!;
  };
  const plan = (adapter: TestAdapter, base: string, head: string) =>
    adapter.plan({
      item,
      cwd: root,
      base,
      head,
      reportDir: "/replay",
      env,
      deadline: Date.now() + 600_000,
      changes: () => testChanges(root, base, head, env),
      readAtBase: async () => undefined,
      readAtHead: async () => undefined,
      snapshot,
    });
  const commits = git(root, "log", "--first-parent", "--format=%H", "-n", String(count), mainRef)
    .split("\n")
    .filter(Boolean);
  const main = await mainAdapter(root, mainRef);
  const failures: string[] = [];
  try {
    for (const commit of commits) {
      const base = git(root, "rev-parse", `${commit}^`);
      const headSnapshot = await snapshot(commit);
      const current = await plan(adapterFor("bun"), base, commit);
      const before = await plan(main.adapter, base, commit);
      const [now, was] = [current, before].map((entry) => selectedCount(entry, headSnapshot));
      const subject = git(root, "log", "-1", "--format=%s", commit);
      console.log(`${commit.slice(0, 10)} ${subject}`);
      console.log(
        `  ${current.selection.mode}, ${now} test files (main's selector: ${before.selection.mode}, ${was})`,
      );
      for (const reason of current.selection.reasons.slice(0, 10)) console.log(`  - ${reason}`);
      if (current.selection.reasons.length > 10)
        console.log(`  - and ${current.selection.reasons.length - 10} more reasons`);
      if (grewTooMuch(now!, was!)) {
        if (restoredGraphSelection(current.selection, before.selection, item.select.max_selected)) {
          console.log(
            `  - graph selection restored within max_selected ${item.select.max_selected}`,
          );
        } else {
          failures.push(`${commit.slice(0, 10)}: ${now} test files, main's selector picks ${was}`);
        }
      }
    }
  } finally {
    main.done();
  }
  for (const failure of failures) console.error(`selection grew more than ${GROWTH}x: ${failure}`);
  return failures.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(await replay(process.argv.slice(2)));
