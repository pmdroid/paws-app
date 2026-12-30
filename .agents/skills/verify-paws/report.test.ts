import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { report } from "./report";
import { checksFor, families, core } from "./matrix";

test("all workflows include the new journeys and every proof", () => {
  const ids = families.map(([id]) => id!);
  expect(ids).toContain("F66");
  const selected = checksFor(ids);
  expect(selected.proofs).toContain("standalone-local-folder");
  expect(checksFor(["F59"]).tests).toContain("test/loop.reviewer-park.test.ts");
  expect(checksFor(["F63"]).proofs).toHaveLength(6);
});

test("results preserve failed and skipped suites and require matching proof and browser receipts", () => {
  const directory = mkdtempSync(join(tmpdir(), "paws-report-"));
  const put = (file: string, text: string) => writeFileSync(join(directory, file), text);
  const rows = () =>
    JSON.parse(readFileSync(join(directory, "matrix-results.json"), "utf8")).results;
  const groups = [{ id: "F66", tests: ["check.ts"], proofs: ["local"] }];
  try {
    for (const [counts, status] of [
      ['failures="1"', "Fail"],
      ['skipped="1"', "Skipped"],
      ['failures="0"', "Pass"],
    ] as const) {
      put(
        "tests.xml",
        `<testsuites><testsuite file="check.ts" tests="1" ${counts}/><testsuite file="check.ts" tests="1" failures="0"/></testsuites>`,
      );
      expect(report(directory, groups, "abc")).toBe(false);
      expect(rows()[0]).toMatchObject({
        automated: status,
        scripted: "Missing",
        realKvm: "Not run",
        realAgents: "Not run",
      });
    }
    put("proof-local.md", "receipt");
    const proof = (name: string, passed = true) =>
      put("proof-local.json", JSON.stringify({ name, passed: true, assertions: [{ passed }] }));
    put("proof-local.json", "{");
    expect(report(directory, groups, "abc")).toBe(false);
    expect(rows()[0].scripted).toBe("Fail");
    proof("wrong");
    expect(report(directory, groups, "abc")).toBe(false);
    proof("local", false);
    expect(report(directory, groups, "abc")).toBe(false);
    proof("local");
    expect(report(directory, groups, "abc", "Pass")).toBe(false);
    expect(rows()[0].browser).toBe("Fail");
    expect(report(directory, groups, "abc")).toBe(true);
    expect(rows()[0]).toMatchObject({ automated: "Pass", scripted: "Pass", browser: "Not run" });
    expect(
      report(directory, [{ id: "F57", tests: [], proofs: ["local"] }], "abc", "Not run", "Pass"),
    ).toBe(false);
    expect(rows()[0]).toMatchObject({ automated: "Unlinked", realKvm: "Fail" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("F57 requires a matching checked and reviewed head plus VM cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "paws-guest-report-"));
  try {
    const folder = join(root, "browser");
    mkdirSync(folder);
    for (const file of ["diff.png", "accepted.png"]) writeFileSync(join(folder, file), "test");
    const receipt = {
      clients: "scripted",
      accepted: "head",
      review: { head: "head", sawFix: true },
      kvm: {
        boot: "guest",
        diskRemoved: true,
        stopped: true,
        runnerRevoked: true,
        commands: [
          { type: "run" },
          { type: "checks", repository: { baseSha: "head" } },
          { type: "review", repository: { baseSha: "head" } },
        ],
      },
    };
    const run = (value: unknown) => {
      writeFileSync(join(folder, "accepted.json"), JSON.stringify(value));
      return report(root, [{ id: "F57", tests: [], proofs: [] }], "abc", "Pass", "Workflow");
    };
    expect(run({ clients: "scripted" })).toBe(false);
    expect(run(receipt)).toBe(true);
    expect(readFileSync(join(root, "matrix-results.md"), "utf8")).toContain(
      "[Workflow](browser/accepted.json)",
    );
    for (const field of ["diskRemoved", "stopped", "runnerRevoked"] as const) {
      expect(run({ ...receipt, kvm: { ...receipt.kvm, [field]: false } })).toBe(false);
    }
    receipt.kvm.commands[2]!.repository!.baseSha = "different";
    expect(run(receipt)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("core selection uses only focused Paws checks and deduplicates shared suites", () => {
  const vm = checksFor(["F57"], "core");
  expect(vm.proofs).toEqual([]);
  expect(vm.tests).toContain(".agents/skills/verify-paws/recovery.test.ts");
  expect(vm.tests).toContain("test/issue-vm-start-wait.test.ts");
  expect(vm.tests).toContain("test/issue-vm-enrollment.test.ts");
  expect(vm.tests).not.toContain("test/issue-vm-dispatch.test.ts");
  const recovery = checksFor(["F30", "F57", "F30"], "core");
  expect(recovery.tests).toContain("src/db/defer.test.ts");
  expect(recovery.tests).toContain("test/loop.closeout-stall.test.ts");
  expect(recovery.tests.length).toBe(new Set(recovery.tests).size);
  expect(() => checksFor(["F57", "F66"], "core")).toThrow("No core checks for F66");
  expect(checksFor(["F57"]).proofs).toContain("bound-issue-vm");
});

test("the core wait checks run independently of the tracker, GitHub and local VM workflows", () => {
  const ids = ["F73", "F81", "F83", "F84"];
  const selected = checksFor(ids, "core");
  expect(selected.proofs).toEqual([]);
  expect(selected.tests).toContain("test/stopped-blockers.test.ts");
  expect(selected.tests).toContain("test/repository-read-limit.test.ts");
  expect(selected.tests).toContain("test/queue-wait.test.ts");
  expect(selected.tests).toContain("src/liveness/drivers.test.ts");
  expect(selected.tests).toContain("test/stuck-work-http.test.ts");
  expect(selected.tests).not.toContain("test/auth-app.test.ts");
  expect(selected.tests).not.toContain("test/external-blocker-policy.test.ts");
  expect(() => checksFor(["F80"], "core")).toThrow("No core checks for F80");
  const workflows = checksFor(ids);
  expect(workflows.tests).toContain("test/auth-app.test.ts");
  expect(workflows.tests).toContain("src/liveness/drivers.test.ts");
  expect(workflows.tests).toContain("test/stuck-work-http.test.ts");
  expect(workflows.tests).toContain("test/external-blocker-policy.test.ts");
  expect(workflows.proofs).toContain("standalone-dependencies");
});

test("wait decisions have focused checks and keep workflow fixtures out of core", () => {
  const ids = ["F85", "F86", "F87", "F88", "F89", "F90"];
  const focused = checksFor(ids, "core");
  const workflows = checksFor(ids);
  expect(focused.proofs).toEqual([]);
  expect(workflows.proofs).toEqual([]);
  for (const file of [
    "src/db/wait-record.test.ts",
    "src/db/drive-item.test.ts",
    "src/liveness/sweep.test.ts",
    "test/scheduler-fairness.test.ts",
    "test/scheduler-parked-overflow.test.ts",
    "test/mcp-work-writer.test.ts",
    "src/loop/risk-approval.test.ts",
    "src/liveness/verification.test.ts",
    "src/merge/wait-clock.test.ts",
    "src/db/runless-recovery.test.ts",
    "test/scheduler-orphan-tick.test.ts",
    "test/clock-gap-parked-waits.test.ts",
    "test/publication-recovery-sweeps.test.ts",
    "test/usage-pause-pglite.test.ts",
    "src/loop/push-outage.test.ts",
  ]) {
    expect(focused.tests).toContain(file);
    expect(workflows.tests).toContain(file);
  }
  for (const file of [
    "src/dashboard/src/live/doing.test.ts",
    "src/dashboard/src/client/session-section.test.ts",
    "test/work-start.test.ts",
    "test/loop.visual-review.test.ts",
    "test/loop.reviewer-park.test.ts",
    "test/merge-deadlines.test.ts",
    "test/workflow-recovery-matrix.test.ts",
  ]) {
    expect(focused.tests).not.toContain(file);
    expect(workflows.tests).toContain(file);
  }
});

test("the merge wait row tracks CI, queue and blocker work together", () => {
  const directory = mkdtempSync(join(tmpdir(), "paws-wait-report-"));
  try {
    report(directory, [{ id: "F89", ...checksFor(["F89"]) }], "abc");
    const md = readFileSync(join(directory, "matrix-results.md"), "utf8");
    for (const issue of ["PAS-4357", "PAS-4358", "PAS-3651"])
      expect(md).toContain(`[${issue}](https://linear.app/kyku/issue/${issue})`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("core results require every selected suite and show the decision under test", () => {
  const directory = mkdtempSync(join(tmpdir(), "paws-core-report-"));
  try {
    const groups = [
      { id: "F57", tests: ["vm.test.ts"], proofs: [], decision: "Wait for readiness" },
    ];
    const run = () => report(directory, groups, "a".repeat(40), "Not run", "Not run", "core");
    expect(run()).toBe(false);
    for (const attrs of [
      'tests="0"',
      'tests="1" skipped="1"',
      'tests="1" failures="1"',
      'tests="1" errors="1"',
    ]) {
      writeFileSync(
        join(directory, "tests.xml"),
        '<testsuites><testsuite file="vm.test.ts" ' + attrs + "/></testsuites>",
      );
      expect(run()).toBe(false);
    }
    writeFileSync(
      join(directory, "tests.xml"),
      '<testsuites><testsuite file="vm.test.ts" tests="2"/></testsuites>',
    );
    expect(run()).toBe(true);
    const md = readFileSync(join(directory, "matrix-results.md"), "utf8");
    expect(md).toContain("Wait for readiness");
    expect(md).toContain("blob/" + "a".repeat(40) + "/vm.test.ts");
    expect(md).not.toContain("Real KVM");
    expect(JSON.parse(readFileSync(join(directory, "matrix-results.json"), "utf8"))).toMatchObject({
      scope: "core",
      results: [{ id: "F57", automated: "Pass", decision: "Wait for readiness" }],
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("every core row names a unique workflow and runnable tests", () => {
  const ids = core.map(([id]) => id!);
  expect(new Set(ids).size).toBe(ids.length);
  for (const row of core) {
    expect(row).toHaveLength(3);
    expect(families.some(([key]) => key === row[0])).toBe(true);
    expect(checksFor([row[0]!], "core").tests.length).toBeGreaterThan(0);
  }
});
