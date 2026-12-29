import { acceptedBundles, landBundle } from "./run-bundle-fake";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCandidateAttribution } from "../src/acp";
import { commitIdentityEnv, type GitCommitPolicy } from "../src/core";
import { runGitHubGit } from "../src/git";
import type { RunnerCommand, RunnerRepositoryCommand } from "../src/runner-protocol";
import { createRunnerRepositories, type RunnerHandOver } from "../src/runner-repositories";
import { openRunnerRuntime } from "../src/runner-runtime";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const env = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Author",
  GIT_AUTHOR_EMAIL: "author@example.invalid",
  GIT_COMMITTER_NAME: "Author",
  GIT_COMMITTER_EMAIL: "author@example.invalid",
};
const SESSION = "01KDEXAMPLE0000000000000";
const OLD_ADDRESS = "https://paws.example.com/dashboard/issues/01KDEXAMPLE0000000000000";
const bot = {
  login: "paws-test[bot]",
  name: "Paws",
  email: "88+paws-test[bot]@users.noreply.github.com",
};
const branch = "paws/item-1";
const relayed = "http://127.0.0.1:1/relayed.git";

function git(args: string[], cwd: string, stdin?: string, identity?: Record<string, string>) {
  const child = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...env, ...identity, HOME: cwd },
    ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}

const ADA = "Co-authored-by: Ada <ada@acme.dev>";
const GRACE = "Co-authored-by: Grace <grace@acme.dev>";
const TITLE = "Add the acme widgets";

function fixture(options: { conflict?: boolean; shape?: "three" | "single" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paws-repository-rebase-"));
  roots.push(root);
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  const agentHome = join(root, "agent");
  mkdirSync(source);
  mkdirSync(agentHome);
  const commit = (file: string, content: string, message: string, author?: string) => {
    writeFileSync(join(source, file), content);
    git(["add", "."], source);
    git(["commit", "-q", ...(author ? [`--author=${author}`] : []), "-m", message], source);
    return git(["rev-parse", "HEAD"], source);
  };
  git(["init", "-q", "-b", "main"], source);
  commit("main.txt", "base\n", "base");
  const base = commit("shared.txt", "base\n", "shared");
  git(["checkout", "-q", "-b", branch], source);
  let head: string;
  if (options.shape === "single") {
    head = commit("shared.txt", "only\n", `only commit\n\nWhy it exists.\n\n${ADA}`);
  } else if (options.shape === "three") {
    commit("shared.txt", "one\n", `first change\n\n${ADA}`, "First <first@acme.dev>");
    commit("branch.txt", "two\n", `second change\n\n${ADA}`);
    head = commit(
      options.conflict ? "main.txt" : "other.txt",
      "three\n",
      `third change\n\n${GRACE}`,
    );
  } else {
    commit(options.conflict ? "main.txt" : "shared.txt", "branch one\n", "branch one");
    head = commit("branch.txt", "branch two\n", "branch two");
  }
  git(["checkout", "-q", "main"], source);
  const main = commit("main.txt", "main moved\n", "main moved");
  git(["clone", "-q", "--bare", source, origin], root);
  const command: RunnerRepositoryCommand = {
    id: "01J00000000000000000REBASE",
    type: "rebase",
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 600_000,
    itemId: "item",
    repository: "acme/widgets",
    branch,
    head,
    main,
    bot,
    session: SESSION,
    title: TITLE,
  };
  const calls: string[] = [];
  const networkGit = async (input: Parameters<typeof runGitHubGit>[0]) => {
    expect(input).toMatchObject({ remoteUrl: relayed, token: null });
    calls.push(input.operation);
    if (input.operation === "clone") git(["clone", "-q", "--bare", origin, input.dest!], root);
    else await runGitHubGit({ ...input, remoteUrl: origin });
  };
  const tip = () => git(["rev-parse", `refs/heads/${branch}`], origin);
  // Why: Paws replaces the branch only while it is where the command found it.
  const publish = async ({ bundle, sha }: RunnerHandOver, expected: string) => {
    if (tip() !== expected) return { state: "moved" as const, head: tip() };
    await landBundle(origin, bundle, sha, `refs/heads/${branch}`);
    return { state: "published" as const, head: sha };
  };
  const cache = join(root, "cache");
  const repositories = createRunnerRepositories({
    root: cache,
    home: root,
    agentHome,
    readUrl: async () => {
      throw new Error("A rebase reads through its own address");
    },
    networkGit,
  });
  return {
    root,
    source,
    origin,
    cache,
    agentHome,
    base,
    command,
    calls,
    networkGit,
    publish,
    rebase: (input = command) =>
      repositories.rebase(input, relayed, (rebased) => publish(rebased, input.head)),
    tip,
    clean() {
      expect(readdirSync(cache).filter((name) => !name.endsWith(".git"))).toEqual([]);
      const mirror = join(
        cache,
        readdirSync(cache).find((name) => name.endsWith(".git"))!,
      );
      expect(git(["--git-dir", mirror, "worktree", "list", "--porcelain"], root)).toBe(
        `worktree ${mirror}\nbare`,
      );
      expect(readdirSync(agentHome)).toEqual([]);
    },
  };
}

test("a clean rebase hands over a head on main with the branch's own patches", async () => {
  const f = fixture();
  const result = await f.rebase();
  if (result.outcome !== "rebased") throw new Error(JSON.stringify(result));
  expect(f.tip()).toBe(result.head);
  git(["merge-base", "--is-ancestor", f.command.main, result.head], f.origin);
  expect(git(["diff", f.command.main, result.head], f.origin)).toBe(
    git(["diff", f.base, f.command.head], f.origin),
  );
  expect(git(["rev-list", "--count", `${f.command.main}..${result.head}`], f.origin)).toBe("1");
  expect(git(["log", "-1", "--format=%an <%ae>|%ce", result.head], f.origin)).toBe(
    "Author <author@example.invalid>|88+paws-test[bot]@users.noreply.github.com",
  );
  expect(f.calls).toEqual(["clone"]);
  f.clean();
  const again = await f.rebase({ ...f.command, head: result.head });
  expect(again).toEqual({ outcome: "rebased", head: result.head });
  expect(f.calls.slice(1)).toEqual(["fetch"]);
  f.clean();
});

test("a conflict returns the files, hands over nothing and leaves no worktree", async () => {
  const f = fixture({ conflict: true });
  expect(await f.rebase()).toEqual({ outcome: "conflict", files: ["main.txt"] });
  expect(f.tip()).toBe(f.command.head);
  expect(f.calls).toEqual(["clone"]);
  f.clean();
});

test("a 3-commit branch on a moved main becomes one commit titled for the pull request", async () => {
  const f = fixture({ shape: "three" });
  const result = await f.rebase();
  if (result.outcome !== "rebased") throw new Error(JSON.stringify(result));
  expect(f.tip()).toBe(result.head);
  expect(git(["rev-parse", `${result.head}^`], f.origin)).toBe(f.command.main);
  expect(git(["diff", "--name-only", f.command.main, result.head], f.origin).split("\n")).toEqual([
    "branch.txt",
    "other.txt",
    "shared.txt",
  ]);
  expect(git(["show", `${result.head}:main.txt`], f.origin)).toBe("main moved");
  expect(git(["log", "-1", "--format=%B", result.head], f.origin)).toBe(
    `${TITLE}\n\nfirst change\nsecond change\nthird change\n\n${ADA}\n${GRACE}\nPaws-Session: ${SESSION}`,
  );
  expect(git(["log", "-1", "--format=%an <%ae>|%ce", result.head], f.origin)).toBe(
    "First <first@acme.dev>|88+paws-test[bot]@users.noreply.github.com",
  );
  f.clean();
});

test("a 3-commit branch that conflicts reports the conflicting files", async () => {
  const f = fixture({ shape: "three", conflict: true });
  expect(await f.rebase()).toEqual({ outcome: "conflict", files: ["main.txt"] });
  expect(f.tip()).toBe(f.command.head);
  expect(f.calls).toEqual(["clone"]);
  f.clean();
});

test("a single-commit branch keeps its message and names the work item", async () => {
  const f = fixture({ shape: "single" });
  const result = await f.rebase();
  if (result.outcome !== "rebased") throw new Error(JSON.stringify(result));
  expect(git(["rev-parse", `${result.head}^`], f.origin)).toBe(f.command.main);
  expect(git(["log", "-1", "--format=%B", result.head], f.origin)).toBe(
    `only commit\n\nWhy it exists.\n\n${ADA}\nPaws-Session: ${SESSION}`,
  );
  f.clean();
});

test("a rebase without a session line leaves none", async () => {
  const f = fixture({ shape: "single" });
  const result = await f.rebase({ ...f.command, session: null });
  if (result.outcome !== "rebased") throw new Error(JSON.stringify(result));
  expect(git(["log", "-1", "--format=%B", result.head], f.origin)).not.toContain("Paws-Session");
});

test("a candidate for a moved branch lands on its tip as one commit with the policy's session line, not an older one", async () => {
  const f = fixture();
  const human = { login: "ada", name: "Ada", email: "ada@acme.dev" };
  const policy: GitCommitPolicy = { bot, credit: human, session: SESSION };
  const identity = commitIdentityEnv(bot) as Record<string, string>;
  const repositories = createRunnerRepositories({
    root: join(f.root, "publish-cache"),
    home: f.root,
    agentHome: f.agentHome,
    readUrl: async () => relayed,
    networkGit: f.networkGit,
  });
  const run = {
    id: "01J00000000000000000PUBLISH",
    type: "run",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "01J000000000000000000RUN01",
    itemId: "item",
    generation: 1,
    issuedAt: 1,
    expiresAt: Date.now() + 60_000,
    profile: { agent: "claude", model: "fixture-model" },
    repository: { id: "acme/widgets", baseSha: f.base },
    prompt: "Implement the request",
    pullRequestDraft: { title: TITLE, body: "Body" },
    commitPolicy: policy,
  } as Extract<RunnerCommand, { type: "run" }>;
  await repositories.prepare(run);
  git(["checkout", "-q", "-b", "candidate", f.base], f.source);
  for (const name of ["c1", "c2"]) {
    writeFileSync(join(f.source, `${name}.txt`), `${name}\n`);
    git(["add", "."], f.source);
    git(
      ["commit", "-q", "-m", `candidate ${name}\n\n${ADA}\nPaws-Session: ${OLD_ADDRESS}`],
      f.source,
      undefined,
      identity,
    );
  }
  const sha = git(["rev-parse", "HEAD"], f.source);
  const path = join(f.root, "candidate.bundle");
  git(["bundle", "create", "-q", path, "HEAD"], f.source);
  const rebased = await repositories.rebaseCandidate(run, {
    bundle: readFileSync(path),
    sha,
    onto: f.command.head,
  });
  const published = rebased.sha;
  expect(await f.publish(rebased, f.command.head)).toMatchObject({ state: "published" });
  expect(git(["rev-parse", `${published}^`], f.origin)).toBe(f.command.head);
  expect(git(["log", "-1", "--format=%B", published], f.origin)).toBe(
    `${TITLE}\n\ncandidate c1\ncandidate c2\n\n${ADA}\nPaws-Session: ${SESSION}`,
  );
  expect(git(["show", `${published}:c2.txt`], f.origin)).toBe("c2");
  await validateCandidateAttribution(f.origin, f.command.head, published, policy, {
    ...env,
    HOME: f.root,
  });
});

test("a rebase of a branch that moved fails and keeps what is on GitHub", async () => {
  const f = fixture();
  git(["checkout", "-q", branch], f.source);
  writeFileSync(join(f.source, "late.txt"), "late\n");
  git(["add", "."], f.source);
  git(["commit", "-q", "-m", "late"], f.source);
  git(["push", "-q", f.origin, branch], f.source);
  const moved = f.tip();
  const result = await f.rebase();
  expect(result).toEqual({
    outcome: "failed",
    reason: `The branch ${branch} moved from ${f.command.head}.`,
  });
  expect(f.tip()).toBe(moved);
  f.clean();
});

test("a head or main GitHub does not have fails without a worktree", async () => {
  const f = fixture();
  const missing = "0".repeat(40);
  expect(await f.rebase({ ...f.command, main: missing })).toEqual({
    outcome: "failed",
    reason: `The main commit ${missing} is not in the repository.`,
  });
  expect(f.tip()).toBe(f.command.head);
  f.clean();
});

test("a rebase refuses a repository cache under the agent's home", async () => {
  const f = fixture();
  const repositories = createRunnerRepositories({
    root: join(f.agentHome, "cache"),
    home: f.root,
    agentHome: f.agentHome,
    readUrl: async () => "unused",
    networkGit: f.networkGit,
  });
  await expect(
    repositories.rebase(f.command, "unused", async () => ({ state: "moved", head: null })),
  ).rejects.toThrow("under the agent's home");
  expect(f.calls).toEqual([]);
});

test("the runtime runs a delivered rebase command with its grant, posts the result and acknowledges it", async () => {
  const f = fixture();
  const spool = {
    root: join(f.root, "spool"),
    runnerUid: process.getuid!(),
  };
  const results = {
    root: join(f.root, "results"),
    runnerUid: process.getuid!(),
  };
  for (const directory of [spool.root, results.root]) {
    mkdirSync(directory);
    chmodSync(directory, 0o700);
  }
  const paired = {
    phase: "paired" as const,
    runnerId: "runner",
    workspaceId: "workspace",
    fingerprint: "acme",
    expiresAt: Date.now() + 3_600_000,
  };
  let pending: RunnerCommand[] = [f.command];
  const requests: string[] = [];
  const bundles = acceptedBundles(async ({ candidateSha }, bundle) => {
    requests.push("hand over");
    return f.publish({ bundle, sha: candidateSha }, f.command.head);
  });
  bundles.gitRelay = {
    async open(target) {
      requests.push(`open ${target.kind}`);
      return { url: relayed, close: async () => void requests.push("close") };
    },
  };
  const posted: unknown[] = [];
  const runtime = await openRunnerRuntime({
    root: mkdirSync(join(f.root, "runtime"), { recursive: true, mode: 0o700 })!,
    spool,
    results,
    repositoryRoot: join(f.root, "repositories"),
    home: f.root,
    onError: () => {},
    networkGit: f.networkGit,
    broker: {
      async start() {
        throw new Error("A rebase starts no worker");
      },
      async stop() {},
      alive: () => false,
    },
    daemon: {
      ...bundles,
      status: () => paired,
      heartbeat: async () => ({ leases: [], fenced: [] }),
      pollCommands: async () => ({ commands: pending, rejected: [], deniedRepositories: [] }),
      pendingCommands: () => pending,
      async acknowledgeCommand(id) {
        requests.push(`ack ${id}`);
        pending = pending.filter((command) => command.id !== id);
      },
      async issueRunGrant() {
        throw new Error("A rebase takes no run grant");
      },
      sendEvent: async () => ({ duplicate: false }),
      answers: async () => ({ answers: [] }),
      postResult: async () => ({ duplicate: false }),
      uploadArtifact: async () => ({ ok: true }),
      uploadTranscript: async (_runId, chunk) => ({ offset: chunk.offset, duplicate: false }),
      finishTranscript: async () => ({ uri: "transcript" }),
      async repositoryCommandGrant(id) {
        requests.push(`grant ${id}`);
        return { token: "g".repeat(43), expiresAt: Date.now() + 60_000 };
      },
      async postRepositoryCommandResult(id, result) {
        requests.push(`result ${id}`);
        posted.push(result);
        return { duplicate: false };
      },
    },
  });
  try {
    const deadline = Date.now() + 15_000;
    while (pending.length && Date.now() < deadline) {
      await runtime.tick().catch(() => {});
      await Bun.sleep(5);
    }
  } finally {
    await runtime.stop();
  }
  const id = f.command.id;
  expect(requests).toEqual([
    ...["open repository_command", `grant ${id}`, "hand over", "close"],
    ...[`result ${id}`, `ack ${id}`],
  ]);
  expect(posted).toEqual([{ outcome: "rebased", head: f.tip() }]);
  git(["merge-base", "--is-ancestor", f.command.main, f.tip()], f.origin);
}, 30_000);

test("a candidate that went on from a newer main lands on the moved branch without main's commits", async () => {
  const f = fixture();
  const repositories = createRunnerRepositories({
    root: join(f.root, "publish-cache"),
    home: f.root,
    agentHome: f.agentHome,
    readUrl: async () => relayed,
    networkGit: f.networkGit,
  });
  const run = {
    id: "01J00000000000000000PUBLISH",
    type: "run",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "01J000000000000000000RUN01",
    itemId: "item",
    generation: 1,
    issuedAt: 1,
    expiresAt: Date.now() + 60_000,
    profile: { agent: "claude", model: "fixture-model" },
    repository: { id: "acme/widgets", baseSha: f.base },
    prompt: "Implement the request",
    commitPolicy: { bot, credit: null, session: null },
  } as Extract<RunnerCommand, { type: "run" }>;
  git(["checkout", "-q", "-b", "candidate", f.command.main], f.source);
  writeFileSync(join(f.source, "work.txt"), "work\n");
  git(["add", "."], f.source);
  const identity = commitIdentityEnv(bot) as Record<string, string>;
  git(["commit", "-q", "-m", "Agent work"], f.source, undefined, identity);
  const sha = git(["rev-parse", "HEAD"], f.source);
  const path = join(f.root, "candidate.bundle");
  git(["bundle", "create", "-q", path, "HEAD"], f.source);
  const onto = f.command.head;
  const rebased = await repositories.rebaseCandidate(run, {
    ...{ bundle: readFileSync(path), sha, onto },
  });
  await f.publish(rebased, onto);
  expect(git(["rev-parse", `${rebased.sha}^`], f.origin)).toBe(onto);
  expect(git(["show", `${rebased.sha}:main.txt`], f.origin)).toBe("base");
  expect(git(["show", `${rebased.sha}:work.txt`], f.origin)).toBe("work");
});
