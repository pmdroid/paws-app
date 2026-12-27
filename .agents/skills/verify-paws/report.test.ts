import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { report } from "./report";
import { checksFor, families } from "./matrix";

test("all workflows include the new journeys and every proof", () => {
  const ids = families.map(([id]) => id!);
  expect(ids).toContain("F66");
  const selected = checksFor(ids);
  expect(selected.proofs).toContain("standalone-local-folder");
  expect(checksFor(["F59"]).proofs).toContain("reviewer-fallback");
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
