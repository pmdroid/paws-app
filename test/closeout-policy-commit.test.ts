import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  createCloseoutGate,
  loggedSessionCloseout,
  readSessionCloseout,
  writeSessionCloseout,
} from "../src/closeout";
import {
  checkoutPolicyFiles,
  createCloseoutSession,
  type LoggedCommandRequest,
} from "../src/closeout-spec";

function policy(ids: readonly string[]): string {
  return JSON.stringify({
    specVersion: "0.1",
    items: ids.map((id) => ({
      id,
      kind: "command",
      gate: "beforePR",
      exec: [process.execPath, "-e", "0"],
      timeoutSeconds: 30,
    })),
  });
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function commit(dir: string, ids: readonly string[], file: string): string {
  writeFileSync(join(dir, ".agents/closeout.yaml"), policy(ids));
  writeFileSync(join(dir, "file.txt"), `${file}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-m", file);
  return git(dir, "rev-parse", "HEAD");
}

let root: string;
let source: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "paws-policy-commit-"));
  source = join(root, "source");
  git(root, "init", "-b", "main", source);
  mkdirSync(join(source, ".agents"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function publish(base: string, mainIds: readonly string[]): void {
  const origin = join(root, "origin.git");
  const upstream = join(root, "upstream");
  git(root, "clone", "--bare", source, origin);
  git(source, "remote", "add", "origin", origin);
  git(root, "clone", origin, upstream);
  git(upstream, "checkout", base);
  git(upstream, "checkout", "-B", "main");
  commit(upstream, mainIds, "main moved");
  git(upstream, "push", "--force", "origin", "main");
}

async function runnerReport(head: string, policyCommit: string): Promise<string> {
  git(source, "checkout", "-q", head);
  git(source, "update-ref", "refs/remotes/origin/main", policyCommit);
  const session = createCloseoutSession(source, {
    policy: () => checkoutPolicyFiles(source, policyCommit),
  });
  const report = await session.runRemaining();
  const path = join(root, `session-${head}-${policyCommit}.json`);
  writeSessionCloseout(path, head, report);
  return path;
}

function evaluate(name: string, sessionPath: string, base: string, head: string, atBase = true) {
  return createCloseoutGate({
    candidate: { session: "candidate", model: "candidate-model", provider: "fixture" },
    reviewer: {
      async review() {
        throw new Error("Unexpected review");
      },
    },
    pawsHome: join(root, name),
    commandRunner: {
      async runLogged(request: LoggedCommandRequest) {
        return loggedSessionCloseout(readSessionCloseout(sessionPath)?.report, request);
      },
    },
    ...(atBase ? { policyAtBase: true } : {}),
  }).run({ taskId: name, worktree: source, baseSha: base, headSha: head });
}

test("a check main added after the branch base does not block a report from the base policy", async () => {
  const base = commit(source, ["lint"], "base");
  const head = commit(source, ["lint"], "candidate");
  publish(base, ["lint", "pr-title"]);
  const sessionPath = await runnerReport(head, base);

  const accepted = await evaluate("at-base", sessionPath, base, head);
  expect(accepted.decision, accepted.summary).toBe("accepted");
  expect(accepted.result?.decision?.items.map((item) => item.id)).toEqual(["lint"]);

  const blocked = await evaluate("at-main", sessionPath, base, head, false);
  expect(blocked.decision).toBe("blocked");
  expect(blocked.summary).toContain("no result for pr-title (the checks run did not list it)");
});

test("a check in the base policy the report does not list is still missing", async () => {
  const older = commit(source, ["lint"], "older");
  const base = commit(source, ["lint", "pr-title"], "base");
  const head = commit(source, ["lint", "pr-title"], "candidate");
  publish(base, ["lint", "pr-title"]);
  const sessionPath = await runnerReport(head, older);

  const verdict = await evaluate("missing", sessionPath, base, head);
  expect(verdict.decision).toBe("blocked");
  expect(verdict.summary).toContain("no result for pr-title (the checks run did not list it)");
});

test("the head's own closeout.yaml is not a policy source", async () => {
  const base = commit(source, ["lint"], "base");
  const head = commit(source, ["lint", "branch-only"], "candidate");
  publish(base, ["lint"]);
  const sessionPath = await runnerReport(head, base);

  const verdict = await evaluate("head-policy", sessionPath, base, head);
  expect(verdict.decision, verdict.summary).toBe("accepted");
  expect(verdict.result?.decision?.items.map((item) => item.id)).toEqual(["lint"]);
});

test("two runs on the same base record the runner's policy digest", async () => {
  const base = commit(source, ["lint"], "base");
  const first = commit(source, ["lint"], "first");
  const second = commit(source, ["lint"], "second");
  publish(base, ["lint", "pr-title"]);
  const runner = await checkoutPolicyFiles(source, base);
  if (!runner.ok || runner.absent) throw new Error("base policy did not load");

  const one = await evaluate("one", await runnerReport(first, base), base, first);
  const two = await evaluate("two", await runnerReport(second, base), base, second);
  expect(one.decision, one.summary).toBe("accepted");
  expect(two.decision, two.summary).toBe("accepted");
  expect(one.result?.decision?.policy.digest).toBe(runner.digest);
  expect(two.result?.decision?.policy.digest).toBe(runner.digest);
});

test("a policy that cannot be read at the base commit blocks", async () => {
  const base = commit(source, ["lint"], "base");
  const head = commit(source, ["lint"], "candidate");
  publish(base, ["lint"]);
  git(source, "checkout", "-q", base);
  writeFileSync(join(source, ".agents/closeout.yaml"), "items: [");
  git(source, "commit", "-qam", "broken policy");
  const broken = git(source, "rev-parse", "HEAD");
  const sessionPath = await runnerReport(head, base);

  const verdict = await evaluate("broken", sessionPath, broken, head);
  expect(verdict.decision).toBe("blocked");
  expect(verdict.result?.decision?.message).toContain("invalid YAML");
});
