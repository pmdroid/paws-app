import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, type RunAgentOptions } from "../src/acp";
import * as closeoutSpec from "../src/closeout-spec";
import { ulid } from "../src/core";
import type { RunnerJob } from "../src/runner-execution";
import { executeRunnerCommand } from "../src/runner-worker";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

const route = {
  name: "config-only",
  review: "security" as const,
  paths: ["config/**"],
  maxFiles: 2,
  maxLines: 10,
  highRiskGlobs: ["infra/**"],
};

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-closeout-route-"));
  roots.push(root);
  const source = join(root, "source");
  const home = join(root, "home");
  for (const dir of [source, home, join(root, "work"), join(root, "output")])
    mkdirSync(dir, { recursive: true });
  signInRunnerAccount(home, "claude");
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "original.txt"), "original");
  await git(["-C", source, "add", "."]);
  await git(
    ["-C", source, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "init"],
    {},
  );
  const baseSha = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
  const repositoryBundle = join(root, "source.bundle");
  await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
  const issuedAt = Date.now();
  const work = {
    id: "cmd",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "01J0000000000000000000RUN1",
    itemId: "item",
    generation: 1,
    issuedAt,
    expiresAt: issuedAt + 60_000,
    repository: {
      owner: "acme",
      repo: "repo",
      remoteUrl: "https://github.com/acme/repo.git",
      baseSha,
      mainSha: baseSha,
    },
  };
  const execute = (command: RunnerJob["command"], runAgent: () => never) =>
    executeRunnerCommand({
      job: { executionId: ulid(), command },
      repositoryBundle,
      outputDirectory: join(root, "output"),
      workRoot: join(root, "work"),
      home,
      resultsGid: process.getgid!(),
      runAgent,
    }).catch(() => undefined);
  const run = (extra: object): RunnerJob["command"] => ({
    ...work,
    type: "run",
    checkpoint: false,
    profile: { agent: "claude", model: "fixture-model" },
    account: RUNNER_ACCOUNT,
    prompt: "Implement the request",
    ...extra,
  });
  const checks = (extra: object): RunnerJob["command"] => ({
    ...work,
    type: "checks",
    closeoutRulesFirst: true,
    rulecheckMode: "shadow",
    ...extra,
  });
  return { execute, run, checks };
}

for (const sent of [route, undefined]) {
  test(`a run command ${sent ? "passes its" : "without a"} Closeout route to the agent options`, async () => {
    const { execute, run } = await fixture();
    const seen: RunAgentOptions[] = [];
    await execute(run(sent ? { closeoutRoute: sent } : {}), ((options: RunAgentOptions) => {
      seen.push(options);
      throw new Error("stop after options");
    }) as never);
    expect(seen).toHaveLength(1);
    if (sent) expect(seen[0]!.closeoutRoute).toEqual(sent);
    else expect("closeoutRoute" in seen[0]!).toBe(false);
  });

  test(`a checks command ${sent ? "passes its" : "without a"} Closeout route to the session`, async () => {
    const { execute, checks } = await fixture();
    const seen: closeoutSpec.CloseoutSessionOptions[] = [];
    const session = spyOn(closeoutSpec, "createCloseoutSession").mockImplementation(
      (_worktree, options) => {
        seen.push(options);
        throw new Error("stop after options");
      },
    );
    try {
      await execute(checks(sent ? { closeoutRoute: sent } : {}), () => {
        throw new Error("Checks started an agent");
      });
    } finally {
      session.mockRestore();
    }
    expect(seen).toHaveLength(1);
    if (sent) expect(seen[0]!.route).toEqual(sent);
    else expect("route" in seen[0]!).toBe(false);
  });
}
