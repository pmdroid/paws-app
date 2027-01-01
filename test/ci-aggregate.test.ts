import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ciPattern } from "../src/closeout-spec";
import { CI_TEST_SHARDS } from "./ci-shards";

type Step = { shell?: string; name?: string; run?: string; env?: Record<string, string> };
const workflow = Bun.YAML.parse(
  readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8"),
) as {
  jobs: Record<
    string,
    {
      name: string;
      needs?: string | string[];
      if?: string;
      outputs?: Record<string, string>;
      strategy?: { matrix: Record<string, unknown[]> };
      steps: Step[];
    }
  >;
};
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
    "proofs",
  ]);
  expect(aggregate.if).toBe("always()");
  expect(gate.env).toEqual({
    EVENT_NAME: "${{ github.event_name }}",
    TEST_RESULT: "${{ needs.test.result }}",
    POSTGRES_RESULT: "${{ needs.test-postgres.result }}",
    CHECKS_RESULT: "${{ needs.checks.result }}",
    PROOFS_RESULT: "${{ needs.proofs.result }}",
    SELECTION_RESULT: "${{ needs.select-changed-tests.result }}",
    STRESS_RESULT: "${{ needs.changed-tests.result }}",
    SERVER_CHANGED: "${{ needs.select-changed-tests.outputs.server }}",
  });
  expect(aggregate.steps.indexOf(gate)).toBe(0);
});

test("the tooling checks run in a parallel job instead of after every test shard", () => {
  const checks = workflow.jobs.checks!;
  expect(checks.needs).toBeUndefined();
  expect(checks.steps.map((step) => step.run).filter(Boolean)).toEqual([
    "bun install --frozen-lockfile",
    "bun run lint",
    "bun run fmt:check",
    "bun run typecheck",
    "bun run build:dashboard",
    "bun run links",
    "bun run raw-sql",
    "bun run plugin-names",
    "bun run graphql",
    "bun run knip",
    "bun run knip:production",
    "bun run openapi",
    'python3 -I -B deploy/linux/package.py --source "$GITHUB_WORKSPACE" --bun "$(command -v bun)" --version 0.0.0 --platform linux-x64 --output "$RUNNER_TEMP/runner-archive"\n',
    'python3 -I -B scripts/agent-pins.py check --bun "$(command -v bun)" --base HEAD^1',
    'python3 -I -B - "$RUNNER_TEMP/rulecheck" <<\'PY\'\nimport importlib.util, pathlib, sys\nspec = importlib.util.spec_from_file_location("paws_release", "deploy/linux/release.py")\nrelease = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(release)\nrelease.check_rulecheck_pin(pathlib.Path("mise.toml").read_text())\nout = pathlib.Path(sys.argv[1])\nout.mkdir(parents=True)\nfor name, content in release.download_rulecheck("linux-x64").items():\n    (out / name).write_bytes(content)\n    (out / name).chmod(0o755)\nPY\necho "$RUNNER_TEMP/rulecheck" >> "$GITHUB_PATH"\n',
    "rulecheck test --strict-fixtures",
    "rulecheck check --baseline .rulecheck/baseline.json",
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
          PROOFS_RESULT: "success",
          SELECTION_RESULT: event === "push" ? "skipped" : "success",
          STRESS_RESULT: stress,
        },
      });
      expect(result.exitCode === 0).toBe(stress === (event === "push" ? "skipped" : "success"));
    });
  }
}

for (const job of ["TEST_RESULT", "POSTGRES_RESULT", "CHECKS_RESULT", "PROOFS_RESULT"]) {
  for (const status of ["failure", "cancelled", "skipped"]) {
    test(`push still rejects ${job} ${status}`, () => {
      const result = Bun.spawnSync(["bash", "-e", "-c", gate.run!], {
        env: {
          ...process.env,
          EVENT_NAME: "push",
          TEST_RESULT: "success",
          POSTGRES_RESULT: "success",
          CHECKS_RESULT: "success",
          PROOFS_RESULT: "success",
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

test("every proof scenario runs in one of the shards, on pull requests and on main", () => {
  const proofs = workflow.jobs.proofs!;
  const shards = proofs.strategy!.matrix.shard!;
  expect(proofs.if).toBeUndefined();
  expect(shards).toEqual(shards.map((_, index) => index + 1));
  expect(proofs.steps.map((step) => step.run).filter(Boolean)).toEqual([
    "bun install --frozen-lockfile",
    `bun --no-env-file scripts/verify-proof.ts --shard \${{ matrix.shard }}/${shards.length}`,
  ]);
});

for (const status of ["failure", "cancelled", "skipped"]) {
  test(`pull request rejects selection ${status} even if stress reports success`, () => {
    const result = Bun.spawnSync(["bash", "-e", "-c", gate.run!], {
      env: {
        ...process.env,
        EVENT_NAME: "pull_request",
        TEST_RESULT: "success",
        POSTGRES_RESULT: "success",
        CHECKS_RESULT: "success",
        PROOFS_RESULT: "success",
        SELECTION_RESULT: status,
        STRESS_RESULT: "success",
      },
    });
    expect(result.exitCode).not.toBe(0);
  });
}

for (const event of ["pull_request", "push"]) {
  for (const proof of ["success", "failure", "cancelled", "skipped", ""]) {
    test(`${event} aggregate with proof scenarios ${proof || "missing"}`, () => {
      const selection = event === "push" ? "skipped" : "success";
      const result = Bun.spawnSync(["bash", "-e", "-c", gate.run!], {
        env: {
          ...process.env,
          EVENT_NAME: event,
          TEST_RESULT: "success",
          POSTGRES_RESULT: "success",
          CHECKS_RESULT: "success",
          PROOFS_RESULT: proof,
          SELECTION_RESULT: selection,
          STRESS_RESULT: selection,
        },
      });
      expect(result.exitCode === 0).toBe(proof === "success");
    });
  }
}

const result = workflow.jobs["ci-result"]!;
const resultNeeds = [result.needs!].flat();
const needs = Object.fromEntries(resultNeeds.map((job) => [job, { result: "success" }]));
for (const failing of [
  undefined,
  "needs",
  "shard",
  "proof-failed",
  "proof-cancelled",
  "proof-skipped",
] as const) {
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
    if (failing === "proof-failed") gateNeeds.proofs = { result: "failure" };
    if (failing === "proof-cancelled") gateNeeds.proofs = { result: "cancelled" };
    if (failing === "proof-skipped") gateNeeds.proofs = { result: "skipped" };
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
  expect(resultNeeds.toSorted()).toEqual(
    Object.keys(workflow.jobs)
      .filter((job) => job !== "ci-result")
      .toSorted(),
  );
});

const SERVER_JOBS = [
  "test-postgres",
  "binary",
  "page-check-sandbox",
  "apt-repository",
  "control-plane-rpm",
];

test("only the Postgres, sandbox and packaging jobs follow the changed-path decision", () => {
  const selection = workflow.jobs["select-changed-tests"]!;
  expect(selection.if).toBe("github.event_name == 'pull_request'");
  expect(selection.outputs!["server"]).toBe("${{ steps.changed.outputs.server }}");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (SERVER_JOBS.includes(name)) {
      expect(job.needs).toContain("select-changed-tests");
      expect(job.if).toBe(
        "${{ !cancelled() && needs.select-changed-tests.outputs.server != 'false' }}",
      );
    } else expect(job.if ?? "").not.toContain("outputs.server");
  }
});

function serverChanged(change: (root: string) => void, base = "base") {
  const root = mkdtempSync(join(tmpdir(), "ci-changed-"));
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", ...args], { cwd: root });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  };
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    writeFile(root, "src/loop/moved.ts", "export const moved = 1;\n");
    writeFile(root, "src/dashboard/src/client/render.ts", "export const page = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("tag", "base");
    change(root);
    git("add", ".");
    git("commit", "--allow-empty", "-qm", "change");
    const output = join(root, "output");
    const step = workflow.jobs["select-changed-tests"]!.steps.find(
      (entry) => entry.name === "Check for changes beyond the dashboard client and docs",
    )!;
    expect(step.env).toEqual({ BASE: "origin/${{ github.base_ref }}" });
    const run = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
      cwd: root,
      env: { ...process.env, BASE: base, GITHUB_OUTPUT: output },
    });
    expect(run.exitCode).toBe(0);
    return readFileSync(output, "utf8").trim();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeFile(root: string, path: string, text = "changed\n") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

for (const [change, paths] of Object.entries({
  "dashboard client": ["src/dashboard/src/client/render.ts", "src/dashboard/src/client/ui/a.css"],
  docs: ["docs/closeout.md", "docs/images/queue.png", "README.md"],
  "dashboard screenshot": [
    "src/dashboard/src/client/render.ts",
    "test/dashboard-screens/issues.ts",
    "scripts/dashboard-screenshots.ts",
    "scripts/verify-overview-ui.ts",
  ],
})) {
  test(`a ${change} change skips the Postgres and packaging jobs`, () => {
    expect(serverChanged((root) => paths.forEach((path) => writeFile(root, path)))).toBe(
      "server=false",
    );
  });
}

for (const path of [
  "src/loop/orchestrator.ts",
  "src/db/schema-pg/items.ts",
  "src/db/drizzle-pg/0001_items.sql",
  "src/dashboard/src/server/handler.ts",
  "src/dashboard/build.ts",
  "test/postgres-known-failures.txt",
  "test/loop.test.ts",
  "test/fixtures/README.md",
  "scripts/build-binary.ts",
  "scripts/verify-capacity.ts",
  "deploy/linux/release.py",
  "landing/public/fonts/inter.woff2",
  "package.json",
  "bun.lock",
  "mise.toml",
  ".github/workflows/ci.yml",
  "some-new-folder/file.ts",
]) {
  test(`a change to ${path} beside client and docs changes runs every job`, () => {
    const paths = [path, "src/dashboard/src/client/render.ts", "docs/closeout.md"];
    expect(serverChanged((root) => paths.forEach((file) => writeFile(root, file)))).toBe(
      "server=true",
    );
  });
}

test("moving a server file into the client folder runs every job", () => {
  expect(
    serverChanged((root) =>
      renameSync(join(root, "src/loop/moved.ts"), join(root, "src/dashboard/src/client/moved.ts")),
    ),
  ).toBe("server=true");
});

test("an unreadable base runs every job", () => {
  expect(serverChanged((root) => writeFile(root, "README.md"), "missing")).toBe("server=true");
});

for (const [event, server, postgres, passes] of [
  ["pull_request", "false", "skipped", true],
  ["pull_request", "false", "failure", false],
  ["pull_request", "false", "cancelled", false],
  ["pull_request", "true", "success", true],
  ["pull_request", "true", "skipped", false],
  ["pull_request", "true", "failure", false],
  ["pull_request", "", "skipped", false],
  ["push", "", "success", true],
  ["push", "", "skipped", false],
] as const) {
  test(`${event} with server=${server || "unset"} and Postgres ${postgres} ${passes ? "passes" : "fails"}`, () => {
    const selection = event === "push" ? "skipped" : "success";
    const required = Bun.spawnSync(["bash", "-e", "-c", gate.run!], {
      env: {
        ...process.env,
        EVENT_NAME: event,
        TEST_RESULT: "success",
        POSTGRES_RESULT: postgres,
        CHECKS_RESULT: "success",
        PROOFS_RESULT: "success",
        SELECTION_RESULT: selection,
        STRESS_RESULT: selection,
        SERVER_CHANGED: server,
      },
    });
    expect(required.exitCode === 0).toBe(passes);

    const dir = mkdtempSync(join(tmpdir(), "ci-result-"));
    const jobs = [{ name: "test (postgres)", conclusion: postgres }];
    writeFileSync(join(dir, "ci-result.json"), JSON.stringify({ sha: "abc", jobs }));
    const packaging = { result: postgres === "skipped" ? "skipped" : "success" };
    const run = Bun.spawnSync(["bash", "-e", "-c", result.steps.at(-1)!.run!], {
      cwd: dir,
      env: {
        ...process.env,
        NEEDS: JSON.stringify({
          ...needs,
          "select-changed-tests": { result: selection, outputs: server ? { server } : {} },
          "test-postgres": { result: postgres },
          binary: packaging,
          "apt-repository": packaging,
          "control-plane-rpm": packaging,
        }),
      },
    });
    rmSync(dir, { recursive: true, force: true });
    expect(run.exitCode === 0).toBe(passes);
  });
}

test("Closeout takes the test result from CI when the Postgres shards are skipped", () => {
  const policy = Bun.YAML.parse(
    readFileSync(join(import.meta.dir, "../.agents/closeout.yaml"), "utf8"),
  ) as { items: { id: string; ci?: string }[] };
  const pattern = ciPattern(policy.items.find((item) => item.id === "test")!.ci!);
  const skipped = workflow.jobs["test-postgres"]!.name;
  expect(skipped).toBe("${{ format('test (postgres {0}/3)', matrix.shard) }}");
  expect(pattern.test(skipped)).toBe(false);
  for (const name of CI_TEST_SHARDS) expect(pattern.test(name)).toBe(true);
});
