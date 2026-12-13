import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { snapshotAt } from "./git";
import { bunTestAdapter } from "./index";
import type { SelectedCommand, TestPlan } from "./types";

const source = resolve(import.meta.dir, "../../..");
const policy = Bun.YAML.parse(readFileSync(resolve(source, ".agents/closeout.yaml"), "utf8")) as {
  items: SelectedCommand[];
};
const item = policy.items.find((entry) => entry.id === "test")!;
const env = { PATH: process.env.PATH ?? "" };

async function plan(changed: string): Promise<TestPlan> {
  const snapshot = snapshotAt(source, "HEAD", env);
  return bunTestAdapter.plan({
    item,
    cwd: source,
    dir: source,
    base: "HEAD",
    head: "HEAD",
    reportDir: "/r",
    env,
    deadline: Date.now() + 60_000,
    changes: async () => [{ status: "M", path: changed }],
    readAtBase: async () => undefined,
    readAtHead: async () => undefined,
    snapshot: () => snapshot,
  });
}

// Tests with a non-literal import always run, whatever changed.
function graphSelected(selected: TestPlan): string[] {
  expect(selected.selection.mode).toBe("selected");
  if (selected.selection.mode !== "selected") return [];
  const { targets, reasons } = selected.selection;
  for (const always of item.select.always ?? []) expect(targets).toContain(always);
  const opaque = reasons.filter((reason) => reason.endsWith("so it always runs"));
  return targets.filter(
    (file) =>
      !item.select.always?.includes(file) &&
      !opaque.some((reason) => reason.startsWith(`${file} `)),
  );
}

const proofTests = [
  "test/bench-closeout.test.ts",
  "test/conflict-checks-gate.test.ts",
  "test/merge-repeated-failure.test.ts",
];

test("an unrelated browser script does not pull in the proof harness tests", async () => {
  const selected = await plan("scripts/verify-dashboard-ui.ts");
  expect(graphSelected(selected)).toEqual([]);
  // graphSelected filters out tests that reach dynamic imports. Check the actual targets too.
  if (selected.selection.mode === "selected") {
    for (const file of proofTests) expect(selected.selection.targets).not.toContain(file);
  }
});

test("editing the shared proof harness still runs its tests", async () => {
  const selected = await plan("test/proofs/harness.ts");
  expect(graphSelected(selected)).toEqual(expect.arrayContaining(proofTests));
});

test("this repository's policy selects a script's own test from the import graph", async () => {
  expect(graphSelected(await plan("scripts/test-watchdog.ts"))).toEqual([
    "scripts/test-watchdog.test.ts",
  ]);
});

test("this repository selects tests for a script-only package.json change and leaves slow tests to CI", async () => {
  const selected = await plan("package.json");
  graphSelected(selected);
  expect(selected.invocations[0]?.argv.join(" ")).not.toMatch(/loop\.e2e|runner-fault-matrix/);
  expect(item.select.full_on).toContain("bun.lock");
});
