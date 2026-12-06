import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = { shell?: string; name?: string; run?: string; env?: Record<string, string> };
const workflow = Bun.YAML.parse(
  readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8"),
) as { jobs: Record<string, { name: string; needs?: string[]; if?: string; steps: Step[] }> };
const aggregate = workflow.jobs.check!;
const gate = aggregate.steps.find((step) => step.name === "Require successful test results")!;

test("the existing required aggregate waits for stress even when dependencies fail or skip", () => {
  expect(aggregate.name).toBe("lint, format, types, test, dashboard build");
  expect(aggregate.needs).toEqual([
    "test",
    "test-postgres",
    "select-changed-tests",
    "changed-tests",
    "checks",
  ]);
  expect(aggregate.if).toBe("always()");
  expect(gate.env).toEqual({
    EVENT_NAME: "${{ github.event_name }}",
    TEST_RESULT: "${{ needs.test.result }}",
    POSTGRES_RESULT: "${{ needs.test-postgres.result }}",
    CHECKS_RESULT: "${{ needs.checks.result }}",
    SELECTION_RESULT: "${{ needs.select-changed-tests.result }}",
    STRESS_RESULT: "${{ needs.changed-tests.result }}",
  });
  expect(aggregate.steps.indexOf(gate)).toBe(0);
});

test("the tooling checks run in a parallel job instead of after every test shard", () => {
  const checks = workflow.jobs.checks!;
  expect(checks.needs).toBeUndefined();
  expect(checks.steps.map((step) => step.run).filter(Boolean)).toEqual([
    "bun install --frozen-lockfile",
    "rulecheck test --strict-fixtures",
    "rulecheck check --baseline .rulecheck/baseline.json --strict-baseline",
    "bun run lint",
    "bun run fmt:check",
    "bun run typecheck",
    "bun run build:dashboard",
    "bun run links",
    "bun run raw-sql",
    "bun run graphql",
    "bun run knip",
    "bun run knip:production",
    'python3 -I -B deploy/linux/package.py --source "$GITHUB_WORKSPACE" --bun "$(command -v bun)" --version 0.0.0 --platform linux-x64 --output "$RUNNER_TEMP/runner-archive"\n',
    "bun scripts/check-runner-versions.ts --since-latest-release",
  ]);
  expect(aggregate.steps.map((step) => step.run)).toEqual([gate.run!]);
});

for (const event of ["pull_request", "push"]) {
  for (const stress of ["success", "failure", "cancelled", "skipped"]) {
    test(`${event} aggregate with stress ${stress}`, () => {
      const result = Bun.spawnSync(["bash", "-e", "-c", gate.run!], {
        env: {
          ...process.env,
          EVENT_NAME: event,
          TEST_RESULT: "success",
          POSTGRES_RESULT: "success",
          CHECKS_RESULT: "success",
          SELECTION_RESULT: event === "push" ? "skipped" : "success",
          STRESS_RESULT: stress,
        },
      });
      expect(result.exitCode === 0).toBe(stress === (event === "push" ? "skipped" : "success"));
    });
  }
}

for (const job of ["TEST_RESULT", "POSTGRES_RESULT", "CHECKS_RESULT"]) {
  for (const status of ["failure", "cancelled", "skipped"]) {
    test(`push still rejects ${job} ${status}`, () => {
      const result = Bun.spawnSync(["bash", "-e", "-c", gate.run!], {
        env: {
          ...process.env,
          EVENT_NAME: "push",
          TEST_RESULT: "success",
          POSTGRES_RESULT: "success",
          CHECKS_RESULT: "success",
          SELECTION_RESULT: "skipped",
          STRESS_RESULT: "skipped",
          [job]: status,
        },
      });
      expect(result.exitCode).not.toBe(0);
    });
  }
}

test("stress is intentionally skipped only outside pull requests", () => {
  expect(workflow.jobs["changed-tests"]!.if).toBe("github.event_name == 'pull_request'");
});

for (const status of ["failure", "cancelled", "skipped"]) {
  test(`pull request rejects selection ${status} even if stress reports success`, () => {
    const result = Bun.spawnSync(["bash", "-e", "-c", gate.run!], {
      env: {
        ...process.env,
        EVENT_NAME: "pull_request",
        TEST_RESULT: "success",
        POSTGRES_RESULT: "success",
        SELECTION_RESULT: status,
        STRESS_RESULT: "success",
      },
    });
    expect(result.exitCode).not.toBe(0);
  });
}

const result = workflow.jobs["ci-result"]!;
const needs = Object.fromEntries(result.needs!.map((job) => [job, { result: "success" }]));
for (const failing of [undefined, "needs", "shard"] as const) {
  test(`ci-result gate ${failing ? `fails on a failing ${failing}` : "passes when every job succeeded"}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-result-"));
    const jobs = [{ name: "test (3/6)", conclusion: failing === "shard" ? "failure" : "success" }];
    writeFileSync(join(dir, "ci-result.json"), JSON.stringify({ sha: "abc", jobs }));
    const gateNeeds: Record<string, { result: string }> = {
      ...needs,
      "changed-tests": { result: "skipped" },
      "test-timing-snapshot": { result: "failure" },
    };
    if (failing === "needs") gateNeeds["test-postgres"] = { result: "failure" };
    const run = Bun.spawnSync(["bash", "-e", "-c", result.steps.at(-1)!.run!], {
      cwd: dir,
      env: { ...process.env, NEEDS: JSON.stringify(gateNeeds) },
    });
    rmSync(dir, { recursive: true, force: true });
    expect(run.exitCode === 0).toBe(failing === undefined);
  });
}

test("ci-result never writes a receipt without jobs", () => {
  const write = result.steps.find((step) => step.name === "Write ci-result.json")!.run!;
  expect(write).toContain("set -euo pipefail");
  expect(write).toContain("jq -e '.jobs | length > 0' ci-result.json");
  const dir = mkdtempSync(join(tmpdir(), "ci-result-"));
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const run = Bun.spawnSync(["bash", "-e", "-c", write], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_SHA: "abc",
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "1",
    },
  });
  rmSync(dir, { recursive: true, force: true });
  expect(run.exitCode).not.toBe(0);
});

test("ci-result needs every other job", () => {
  expect(result.needs!.toSorted()).toEqual(
    Object.keys(workflow.jobs)
      .filter((job) => job !== "ci-result")
      .toSorted(),
  );
});
