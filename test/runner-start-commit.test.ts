import {
  boundPlacementAccounts,
  boundHeartbeat,
  boundResultSubmissions,
} from "./bound-runner-account";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { CURRENT_RUNNER_RELEASE } from "./pglite-fixtures";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import type { AcpEvent, RunAgentOptions } from "../src/acp";
import type { CloseoutFocus } from "../src/closeout-spec";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  getWorkItem,
  insertQueuedItem,
  getItemCandidate,
  putWorkspaceUser,
  recordItemCandidate,
  recordItemPullRequest,
  recordLinearInstallation,
  saveCheckpoint,
} from "../src/db";
import { isTransient, setJournalSink } from "../src/core";
import {
  createRemoteAgentRunner,
  ensureStartOnRemote,
  RemoteStartUnverified,
  type GitHubCommits,
  type StoredCheckpoint,
} from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement } from "../src/runner-placement";
import type { RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerInputStore } from "../src/runner-inputs";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";

const GITHUB_URL = "https://github.com/acme/fixture.git";
const BRANCH = "paws/item";
const REF = "refs/paws/candidates/item";

test("a head already on GitHub starts on its bound account with no push and no login command", async () => {
  const result = await startScenario({ local: [], push: "works" });
  expect(result.pushes, result.detail).toBe(0);
  expect(result.baseSha, result.detail).toBe(result.prHead);
  expect(result.prompt, result.detail).toBe("Write output");
  expect(result.thoughts, result.detail).toEqual([]);
  expect(result.account?.bindingId, result.detail).toBeString();
  expect(result.received, result.detail).not.toContain("login");
});

test("the run command carries the Closeout focus, route and skip lists", async () => {
  const focus = {
    scope: "failed",
    head: "c".repeat(40),
    policyDigest: "d",
    passed: ["lint"],
  } as const;
  const result = await startScenario({
    local: [],
    push: "works",
    closeoutFocus: { ...focus, since: ["test"] },
    closeoutRoute: ROUTE,
    skips: { fromCi: ["test"], carried: ["lint"] },
  });
  expect(result.closeoutRoute, result.detail).toEqual(ROUTE);
  expect(result.closeoutFocus, result.detail).toEqual({
    ...focus,
    passed: ["lint"],
    since: ["test"],
  });
  expect(result.fromCi, result.detail).toEqual(["test"]);
  expect(result.carried, result.detail).toEqual(["lint"]);
});

test("a run without a route carries none", async () => {
  const result = await startScenario({ local: [], push: "works" });
  expect(result.offersRoute, result.detail).toBe(false);
});

test("a turn's skills from plugins travel as one file, and too large ones are left out", async () => {
  const skill = (text: string) => [{ name: "notes-keep", files: { "SKILL.md": text } }];
  const sent = await startScenario({ local: [], push: "works", pluginSkills: skill("Keep notes") });
  expect(sent.skillsInputId, sent.detail).toBe(1);
  expect(sent.staged.map(({ mimeType }) => mimeType)).toEqual([
    "text/plain",
    "application/vnd.paws.skills+json",
  ]);
  expect(JSON.parse(Buffer.from(sent.staged[1]!.bytes).toString())).toEqual([
    {
      ...{ path: "notes-keep/SKILL.md", executable: false },
      data: Buffer.from("Keep notes").toString("base64"),
    },
  ]);
  expect(sent.thoughts).toEqual([]);
  const large = await startScenario({
    ...{ local: [], push: "works" },
    pluginSkills: skill("x".repeat(1024 * 1024 + 1)),
  });
  expect(large.skillsInputId, large.detail).toBeUndefined();
  expect(large.staged).toHaveLength(1);
  expect(large.thoughts).toEqual(["Skipped plugin skills: they are too large together.\n"]);
});

const ROUTE = {
  name: "docs",
  profile: "light",
  paths: ["docs/**"],
  maxFiles: 3,
  maxLines: 80,
  highRiskGlobs: ["infra/**"],
};

test("a head missing on GitHub is pushed before the run when the push works", async () => {
  const result = await startScenario({ local: ["Lost one"], push: "works" });
  expect(result.pushes, result.detail).toBe(1);
  expect(result.baseSha, result.detail).toBe(result.localHead);
  expect(result.remoteBranch, result.detail).toBe(result.localHead);
  expect(result.prompt, result.detail).toBe("Write output");
  expect(result.thoughts, result.detail).toEqual([]);
});

test("a head whose push keeps failing starts from the PR branch head and names the lost commits", async () => {
  const result = await startScenario({ local: ["Lost one", "Lost two"], push: "fails" });
  expect(result.pushes, result.detail).toBe(2);
  expect(result.baseSha, result.detail).toBe(result.prHead);
  expect(result.remoteBranch, result.detail).toBe(result.prHead);
  expect(result.prompt, result.detail).toBe(
    `Your commits after ${result.prHead.slice(0, 8)} didn't reach GitHub: Lost two; Lost one. Redo them.\n\nWrite output`,
  );
  expect(result.thoughts, result.detail).toHaveLength(1);
  expect(result.thoughts[0], result.detail).toContain(result.localHead.slice(0, 8));
  expect(result.state, result.detail).not.toBe("cancelled");
  expect(result.wipCommit, result.detail).toBe(result.prHead);
  expect(result.pendingAfter, result.detail).toBeUndefined();
});

test("an item branch never pushed to a repository whose default branch is master is still pushed", async () => {
  const result = await startScenario({
    local: ["Lost one"],
    push: "works",
    defaultBranch: "master",
    prBranch: false,
  });
  expect(result.pushes, result.detail).toBe(1);
  expect(result.baseSha, result.detail).toBe(result.localHead);
  expect(result.remoteBranch, result.detail).toBe(result.localHead);
});

test("without a PR branch a failed push falls back to the base on the default branch", async () => {
  const result = await startScenario({
    local: ["Lost one"],
    push: "fails",
    defaultBranch: "master",
    prBranch: false,
  });
  expect(result.baseSha, result.detail).toBe(result.base);
  expect(result.prompt, result.detail).toStartWith(
    `Your commits after ${result.base.slice(0, 8)} didn't reach GitHub: Lost one; On the PR branch. Redo them.`,
  );
});

test("a start Paws cannot establish on GitHub dispatches nothing and retries later", async () => {
  const result = await startScenario({ local: ["Lost one"], push: "fails", fetch: "fails" });
  expect(result.error, result.detail).toBeInstanceOf(RemoteStartUnverified);
  expect(isTransient(result.error), result.detail).toBe(true);
  expect(result.pushes, result.detail).toBe(2);
  expect(result.baseSha, result.detail).toBeUndefined();
  expect(result.head, result.detail).toBe(result.localHead);
});

test("a fallback whose dispatch fails still hands the lost commits to the next attempt", async () => {
  const result = await startScenario({
    local: ["Lost one", "Lost two"],
    push: "fails",
    failFirstDispatch: true,
  });
  const note = `Your commits after ${result.prHead.slice(0, 8)} didn't reach GitHub: Lost two; Lost one. Redo them.`;
  expect(result.pendingBetween, result.detail).toBe(note);
  expect(result.error, result.detail).toBeUndefined();
  expect(result.baseSha, result.detail).toBe(result.prHead);
  expect(result.prompt, result.detail).toBe(`${note}\n\nWrite output`);
  expect(result.pendingAfter, result.detail).toBeUndefined();
  expect(result.thoughts, result.detail).toHaveLength(1);
});

test("a fallback saved before a stop is repeated once, with its handoff and no second thought", async () => {
  const result = await startScenario({
    local: ["Lost one", "Lost two"],
    push: "fails",
    stoppedBeforeReset: true,
  });
  const note = `Your commits after ${result.prHead.slice(0, 8)} didn't reach GitHub: Lost two; Lost one. Redo them.`;
  expect(result.baseSha, result.detail).toBe(result.prHead);
  expect(result.prompt, result.detail).toBe(`${note}\n\nWrite output`);
  expect(result.thoughts, result.detail).toEqual([]);
  expect(result.pendingAfter, result.detail).toBeUndefined();
});

test("the fallback and its handoff are saved before the candidate ref moves", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-start-order-"));
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = async (args: string[]) => {
    const child = Bun.spawn(["/usr/bin/git", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return out.trim();
  };
  const origin = join(root, "origin.git");
  const worktree = join(root, "worktree");
  try {
    await git(["init", "--bare", "-b", "main", origin]);
    await git(["init", "-b", "main", worktree]);
    writeFileSync(join(worktree, "a.txt"), "a\n");
    await git(["-C", worktree, "add", "."]);
    await git(["-C", worktree, "commit", "-m", "Base"]);
    await git(["-C", worktree, "push", origin, "HEAD:refs/heads/main"]);
    const base = await git(["-C", worktree, "rev-parse", "HEAD"]);
    writeFileSync(join(worktree, "b.txt"), "b\n");
    await git(["-C", worktree, "add", "."]);
    await git(["-C", worktree, "commit", "-m", "Lost one"]);
    const head = await git(["-C", worktree, "rev-parse", "HEAD"]);
    const mirror = join(worktree, ".git");
    await git(["--git-dir", mirror, "update-ref", REF, head]);
    const saved: unknown[] = [];
    const pending = ensureStartOnRemote({
      mirror,
      ref: REF,
      branch: BRANCH,
      remoteUrl: GITHUB_URL,
      async networkGit(args) {
        if (args.includes("push")) throw new Error("remote: Permission denied (403)");
        return git(args.map((arg) => (arg === GITHUB_URL ? origin : arg)));
      },
      baseSha: base,
      async persistFallback(fallback) {
        saved.push(fallback);
        throw new Error("Paws stopped");
      },
      signal: new AbortController().signal,
    });
    await expect(pending).rejects.toThrow("Paws stopped");
    expect(saved).toEqual([{ head, start: base, lost: ["Lost one"] }]);
    expect(await git(["--git-dir", mirror, "rev-parse", REF])).toBe(head);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const pushError of [
  "fatal: The requested URL returned error: 502",
  "fatal: connection reset by peer",
  "TimeoutError: request timed out",
  "GitHub token refresh failed",
  "fatal: The requested URL returned error: 401",
  "remote: secondary rate limit (403)",
])
  test(`a transient push error preserves local work: ${pushError}`, async () => {
    const result = await startScenario({ local: ["Lost one"], push: "fails", pushError });
    expect(result.error, result.detail).toBeInstanceOf(RemoteStartUnverified);
    expect(result.head).toBe(result.localHead);
    expect(result.wipCommit).toBe(result.localHead);
    expect(result.baseSha).toBeUndefined();
    expect(result.thoughts).toEqual([]);
    expect(result.pendingAfter).toBeUndefined();
  });

test("fallback reports only commits absent from all fetched GitHub tips", async () => {
  const result = await startScenario({
    local: ["Lost one"],
    push: "fails",
    mergeMain: true,
    pushError: "! [rejected] head -> paws/item (non-fast-forward)",
  });
  expect(result.baseSha, result.detail).toBe(result.prHead);
  expect(result.prompt).toContain("Lost one");
  expect(result.prompt).not.toContain("Already on GitHub");
  expect(result.pushes).toBe(1);
});

test("fallback preserves a candidate ref that moved during the push", async () => {
  const result = await startScenario({ local: ["Lost one"], push: "fails", moveDuringPush: true });
  expect(result.error, result.detail).toBeInstanceOf(RemoteStartUnverified);
  expect(result.baseSha).toBeUndefined();
  expect(result.head).not.toBe(result.prHead);
  expect(result.head).not.toBe(result.localHead);
  expect(result.pendingAfter).toBeUndefined();
});

test("fallback replaces an unpublished intermediate WIP checkpoint", async () => {
  const result = await startScenario({
    local: ["Lost one", "Lost two"],
    push: "fails",
    earlierWip: true,
  });
  expect(result.wipCommit, result.detail).toBe(result.prHead);
});

test("a refused push continues with the lost commits note while the previous runner is online", async () => {
  const result = await startScenario({
    local: ["Lost one"],
    push: "fails",
    cancelFirstRun: true,
    localAfterCancel: true,
  });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.pushes).toBe(2);
  expect(result.baseSha).toBe(result.prHead);
  expect(result.prompt).toContain("didn't reach GitHub: Lost one. Redo them.");
  expect(result.pendingAfter).toBeUndefined();
});

test("a cancelled assignment keeps the handoff for the next command", async () => {
  const result = await startScenario({ local: ["Lost one"], push: "fails", cancelFirstRun: true });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.pendingBetween).toContain("Lost one");
  expect(result.pendingAtAssignment).toBe(result.pendingBetween);
  expect(result.prompt).toContain(result.pendingBetween!);
  expect(result.pendingAfter).toBeUndefined();
  expect(result.thoughts).toHaveLength(1);
});

test("a hidden-ref checkpoint goes to a current runner to restore, leaving the PR branch alone", async () => {
  const result = await startScenario({
    local: [],
    push: "fails",
    hiddenCheckpoint: {},
  });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.restoreCheckpoint).toEqual({ sha: result.hiddenWip!, branch: "paws/item" });
  expect(result.baseSha).toBe(result.prHead);
  expect(result.head).toBe(result.prHead);
  expect(result.remoteBranch).toBe(result.prHead);
  expect(result.pushes).toBe(0);
});

test("a checkpoint rebased onto an earlier main restores against that main after main moved", async () => {
  const result = await startScenario({
    local: [],
    push: "fails",
    hiddenCheckpoint: { rebasedOnEarlierMain: true },
  });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.restoreCheckpoint).toEqual({ sha: result.hiddenWip!, branch: "paws/item" });
  expect(result.mainSha).toBe(result.earlierMain!);
  expect(result.mainSha).not.toBe(result.movedMain!);
  expect(result.baseSha).toBe(result.prHead);
  expect(result.remoteBranch).toBe(result.prHead);
  expect(result.pushes).toBe(0);
});

test("a checkpoint on neither the PR branch nor main starts from the branch head instead of failing", async () => {
  const result = await startScenario({
    local: [],
    push: "fails",
    hiddenCheckpoint: { offBranch: true },
  });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.offersRestore, result.detail).toBe(false);
  expect(result.baseSha).toBe(result.prHead);
  expect(result.remoteBranch).toBe(result.prHead);
  expect(result.pushes).toBe(0);
  expect(result.thoughts).toEqual([
    `The saved work at ${result.hiddenWip!.slice(0, 8)} is on neither paws/item at ${result.prHead.slice(0, 8)} nor main, so this run continues from ${result.prHead.slice(0, 8)} and the agent redoes the rest.\n`,
  ]);
});

test("with mirrors off a failed ancestry read retries preparation and keeps the hidden checkpoint", async () => {
  const result = await startScenario({
    local: [],
    push: "works",
    hiddenCheckpoint: { stored: { ancestry: "fails-once" } },
  });
  expect(result.ancestryFailures).toBe(1);
  expect((result.firstError as Error | undefined)?.name, result.detail).toBe(
    "CheckpointLookupFailed",
  );
  expect(isTransient(result.firstError)).toBe(true);
  expect(result.error, result.detail).toBeUndefined();
  expect(result.restoreCheckpoint).toEqual({ sha: result.hiddenWip!, branch: "paws/item" });
  expect(result.thoughts).toEqual([]);
  expect(result.wipCommit).toBe(result.hiddenWip!);
});

test("with mirrors off a hidden checkpoint whose ancestry reads invalid is dropped", async () => {
  const result = await startScenario({
    local: [],
    push: "works",
    hiddenCheckpoint: { offBranch: true, stored: {} },
  });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.offersRestore, result.detail).toBe(false);
  expect(result.baseSha).toBe(result.prHead);
  expect(result.thoughts).toEqual([
    `The saved work at ${result.hiddenWip!.slice(0, 8)} is on neither paws/item at ${result.prHead.slice(0, 8)} nor main, so this run continues from ${result.prHead.slice(0, 8)} and the agent redoes the rest.\n`,
  ]);
});

test("a hidden checkpoint lookup that fails retries instead of starting without the saved work", async () => {
  const result = await startScenario({
    local: [],
    push: "works",
    hiddenCheckpoint: { lookup: "fails" },
  });
  expect((result.error as Error | undefined)?.name, result.detail).toBe("CheckpointLookupFailed");
  expect(isTransient(result.error)).toBe(true);
  expect(result.baseSha).toBeUndefined();
  expect(result.head).toBe(result.prHead);
  expect(result.pushes).toBe(0);
});

for (const lost of ["ahead", "missing"] as const)
  test(`a hidden ref ${lost === "ahead" ? "moved past" : "missing"} the recorded checkpoint is restored from its stored bundle`, async () => {
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    const result = await startScenario({
      local: [],
      push: "works",
      hiddenCheckpoint: { stored: { lost } },
    }).finally(restore);
    expect(result.error, result.detail).toBeUndefined();
    expect(result.restoreCheckpoint).toEqual({ sha: result.hiddenWip!, branch: "paws/item" });
    expect(result.hiddenRef).toBe(result.hiddenWip!);
    expect(result.published).toHaveLength(1);
    expect(result.published[0]?.ref).toBe("refs/paws/checkpoints/paws/item");
    if (lost === "missing") expect(result.published[0]?.expected).toBeNull();
    else expect(result.published[0]?.expected).not.toBe(result.hiddenWip!);
    expect(result.wipCommit).toBe(result.hiddenWip!);
    expect(lines.filter((line) => line.includes("from its stored bundle"))).toHaveLength(1);
    expect(lines.find((line) => line.includes("from its stored bundle"))).toContain(
      "later changes may be lost",
    );
  });

test("a stored checkpoint on another base is not restored over the hidden ref", async () => {
  const result = await startScenario({
    local: [],
    push: "works",
    hiddenCheckpoint: { stored: { lost: "ahead", receiptBase: "main" } },
  });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.published).toEqual([]);
  expect(result.offersRestore).toBe(false);
  expect(result.hiddenRef).not.toBe(result.hiddenWip!);
});

test("a stored checkpoint whose bytes fail verification falls back to the existing restart path", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const result = await startScenario({
    local: [],
    push: "works",
    hiddenCheckpoint: { stored: { lost: "ahead", corrupt: true } },
  }).finally(restore);
  expect(result.error, result.detail).toBeUndefined();
  expect(result.published).toHaveLength(1);
  expect(result.offersRestore).toBe(false);
  expect(result.hiddenRef).not.toBe(result.hiddenWip!);
  expect(lines.some((line) => line.includes("failed verification; it is not restored"))).toBe(true);
  expect(lines.some((line) => line.includes("from its stored bundle over"))).toBe(false);
});

test("a stored checkpoint on the old tip is not restored over a branch that moved on", async () => {
  const result = await startScenario({
    local: [],
    push: "works",
    hiddenCheckpoint: { stored: { lost: "ahead", branchAdvanced: true } },
  });
  expect(result.published).toEqual([]);
  expect(result.restoreCheckpoint).toBeUndefined();
  expect((result.error as Error | undefined)?.name, result.detail).toBe("SavedWorkNotOnBranch");
});

for (const tip of ["candidate", "published"] as const)
  test(`saved work replaced by Paws's own push of the ${tip} is dropped and the run starts from the tip`, async () => {
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    const result = await startScenario({ local: [], push: "works", replaced: tip }).finally(
      restore,
    );
    expect(result.error, result.detail).toBeUndefined();
    expect(result.head).toBe(result.prHead);
    expect(result.baseSha).toBe(result.prHead);
    expect(result.offersRestore).toBe(false);
    expect(result.wipCommit).toBeUndefined();
    expect(lines.filter((line) => line.includes("was replaced by"))).toEqual([
      `item item: saved work ${result.replacedWip!.slice(0, 7)} was replaced by Paws's push of ${result.prHead.slice(0, 7)}; continuing from ${result.prHead.slice(0, 7)}`,
    ]);
  });

test("saved work missing from a tip Paws didn't push stops with a typed error instead of retrying", async () => {
  const result = await startScenario({ local: [], push: "works", replaced: "foreign" });
  expect((result.error as Error | undefined)?.name, result.detail).toBe("SavedWorkNotOnBranch");
  expect(isTransient(result.error)).toBe(false);
  expect(result.baseSha).toBeUndefined();
  expect(result.wipCommit).toBe(result.replacedWip!);
});

test("after the answer to continue from the branch tip the run starts there without the saved work", async () => {
  const result = await startScenario({ local: [], push: "works", replaced: "chosen" });
  expect(result.error, result.detail).toBeUndefined();
  expect(result.head).toBe(result.prHead);
  expect(result.baseSha).toBe(result.prHead);
  expect(result.wipCommit).toBeUndefined();
  expect(result.restartFrom).toBeUndefined();
});

async function startScenario(input: {
  local: string[];
  push: "works" | "fails";
  pushError?: string;
  mergeMain?: true;
  moveDuringPush?: true;
  earlierWip?: true;
  cancelFirstRun?: true;
  localAfterCancel?: true;
  fetch?: "fails";
  defaultBranch?: string;
  prBranch?: false;
  failFirstDispatch?: true;
  stoppedBeforeReset?: true;
  closeoutFocus?: CloseoutFocus;
  closeoutRoute?: typeof ROUTE;
  pluginSkills?: RunAgentOptions["pluginSkills"];
  skips?: Pick<Extract<RunnerCommand, { type: "run" }>, "fromCi" | "carried">;
  hiddenCheckpoint?: {
    rebasedOnEarlierMain?: true;
    lookup?: "fails";
    offBranch?: true;
    stored?: {
      ancestry?: "fails-once";
      lost?: "ahead" | "missing";
      receiptBase?: "main";
      corrupt?: true;
      branchAdvanced?: true;
    };
  };
  replaced?: "candidate" | "published" | "foreign" | "chosen";
}) {
  const root = mkdtempSync(join(tmpdir(), "paws-start-commit-"));
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  const worktree = join(root, "worktree");
  const mirror = join(root, "repos", "acme", "fixture.git");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  async function git(args: string[]) {
    const child = Bun.spawn(["/usr/bin/git", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return out.trim();
  }
  async function commit(directory: string, message: string) {
    writeFileSync(join(directory, `${message.replaceAll(" ", "-")}.txt`), `${message}\n`);
    await git(["-C", directory, "add", "."]);
    await git(["-C", directory, "commit", "-m", message]);
  }
  await git(["init", "-b", input.defaultBranch ?? "main", source]);
  await commit(source, "Fixture");
  await git(["clone", "--bare", source, origin]);
  const base = await git(["-C", source, "rev-parse", "HEAD"]);
  await git(["clone", origin, worktree]);
  await git(["-C", worktree, "checkout", "-b", BRANCH]);
  await commit(worktree, "On the PR branch");
  if (input.prBranch !== false)
    await git(["-C", worktree, "push", origin, `HEAD:refs/heads/${BRANCH}`]);
  const prHead = await git(["-C", worktree, "rev-parse", "HEAD"]);
  for (const message of input.local) await commit(worktree, message);
  const earlierWip = await git(["-C", worktree, "rev-parse", "HEAD~1"]);
  if (input.mergeMain) {
    await commit(source, "Already on GitHub");
    await git(["-C", source, "push", origin, "HEAD:refs/heads/main"]);
    await git(["-C", worktree, "fetch", origin, "main"]);
    await git(["-C", worktree, "merge", "--no-edit", "FETCH_HEAD"]);
  }
  const localHead = await git(["-C", worktree, "rev-parse", "HEAD"]);
  await git(["clone", "--bare", origin, mirror]);
  const adopt = () => git(["--git-dir", mirror, "fetch", worktree, `+HEAD:${REF}`]);
  await adopt();
  let hiddenWip: string | undefined;
  let earlierMain: string | undefined;
  let movedMain: string | undefined;
  if (input.hiddenCheckpoint) {
    const other = join(root, "other");
    await git(["clone", origin, other]);
    if (input.hiddenCheckpoint.rebasedOnEarlierMain) {
      await git(["-C", other, "checkout", "--detach", base]);
      await commit(other, "Earlier main");
      earlierMain = await git(["-C", other, "rev-parse", "HEAD"]);
      await git(["-C", other, "push", origin, "HEAD:refs/heads/main"]);
      await commit(other, "Rebased branch work");
    } else if (input.hiddenCheckpoint.offBranch) {
      await git(["-C", other, "checkout", "--orphan", "rewritten"]);
      await commit(other, "Branch work before the rebase");
    } else await git(["-C", other, "checkout", "--detach", prHead]);
    await commit(other, "Save work in progress so far");
    hiddenWip = await git(["-C", other, "rev-parse", "HEAD"]);
    await git(["-C", other, "push", origin, `HEAD:refs/paws/checkpoints/${BRANCH}`]);
    if (input.hiddenCheckpoint.stored?.lost === "ahead") {
      await commit(other, "Unrecorded work");
      await git(["-C", other, "push", "-f", origin, `HEAD:refs/paws/checkpoints/${BRANCH}`]);
    } else if (input.hiddenCheckpoint.stored?.lost === "missing")
      await git(["--git-dir", origin, "update-ref", "-d", `refs/paws/checkpoints/${BRANCH}`]);
    if (input.hiddenCheckpoint.stored?.branchAdvanced) {
      await git(["-C", other, "checkout", "--detach", prHead]);
      await commit(other, "Pushed while the runner was gone");
      await git(["-C", other, "push", origin, `HEAD:refs/heads/${BRANCH}`]);
    }
    if (earlierMain) {
      await git(["-C", other, "checkout", "--detach", earlierMain]);
      await commit(other, "Moved main");
      movedMain = await git(["-C", other, "rev-parse", "HEAD"]);
      await git(["-C", other, "push", origin, "HEAD:refs/heads/main"]);
      await git(["--git-dir", mirror, "fetch", origin, "+refs/heads/main:refs/heads/main"]);
      await git(["--git-dir", mirror, "update-ref", "refs/paws/upstream-main", movedMain]);
    }
  }
  let replacedWip: string | undefined;
  if (input.replaced) {
    const other = join(root, "replaced");
    await git(["clone", origin, other]);
    await git(["-C", other, "checkout", "--detach", base]);
    await commit(other, "Saved work before the rewrite");
    replacedWip = await git(["-C", other, "rev-parse", "HEAD"]);
  }

  let pushes = 0;
  const networkGit = async (args: string[]) => {
    if (
      input.hiddenCheckpoint?.lookup === "fails" &&
      args.some((arg) => arg.includes("refs/paws/checkpoints/"))
    )
      throw new Error("fatal: unable to access GitHub: The requested URL returned error: 502");
    if (input.fetch === "fails" && args.includes("fetch"))
      throw new Error("fatal: unable to access GitHub: The requested URL returned error: 502");
    if (args.includes("push")) {
      pushes++;
      if (pushes === 1 && input.moveDuringPush) {
        await commit(worktree, "Concurrent commit");
        await adopt();
      }
      if (input.push === "fails")
        throw new Error(input.pushError ?? "remote: Permission denied (403)");
    }
    return git(args.map((arg) => (arg === GITHUB_URL ? origin : arg)));
  };

  let ancestryArmed = false;
  let ancestryFailures = 0;
  const storedMode = input.hiddenCheckpoint?.stored ?? (input.replaced ? {} : undefined);
  const githubCommits: GitHubCommits = {
    ref: (name) =>
      git(["--git-dir", origin, "rev-parse", "--verify", "--quiet", `${name}^{commit}`]).then(
        (sha) => sha || null,
        () => null,
      ),
    async contains(tip, sha) {
      if (ancestryArmed && storedMode?.ancestry === "fails-once" && ancestryFailures === 0) {
        ancestryFailures++;
        throw new Error("GitHub GET compare failed with status 502");
      }
      return (
        tip === sha ||
        git(["--git-dir", origin, "merge-base", "--is-ancestor", sha, tip]).then(
          () => true,
          () => false,
        )
      );
    },
    async commit(sha) {
      ancestryArmed = true;
      const [subject = "", parents = ""] = (
        await git(["--git-dir", origin, "log", "-1", "--format=%s%n%P", sha])
      ).split("\n");
      return { subject, parents: parents.split(" ").filter(Boolean) };
    },
  };

  const published: { ref: string; expected: string | null }[] = [];
  const bundle = input.hiddenCheckpoint?.stored;
  const storedCheckpoint: StoredCheckpoint | null =
    bundle?.lost && hiddenWip
      ? {
          repository: "acme/fixture",
          candidateSha: hiddenWip,
          baseSha: bundle.receiptBase === "main" ? base : prHead,
          async publish(ref, expected) {
            published.push({ ref, expected });
            if (bundle.corrupt) return false;
            await git(["--git-dir", origin, "update-ref", ref, hiddenWip!, expected ?? ""]);
            return true;
          },
        }
      : null;

  const { db, close } = await tempStore();
  const exec = (query: SQL) => db.run((q) => q.exec(q.orm.execute(query)));
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  await exec(sql`INSERT INTO workspace_repository VALUES(${workspace.id},'acme/fixture','team')`);
  const control = createRunnerControl({
    store: db,
    disconnect() {},
  });
  const enrollment = { name: "fixture" };
  const { runnerId } = await control.enroll({
    ...enrollment,
    token: (
      await control.createEnrollment(
        { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: now, teamIds: [] },
        enrollment,
      )
    ).token,
  });
  await exec(sql`UPDATE runner SET status='active' WHERE id=${runnerId}`);
  await exec(
    sql`INSERT INTO runner_host_status(runner_id,runner_version,reported_at) VALUES(${runnerId},${CURRENT_RUNNER_RELEASE},${now})`,
  );
  await exec(sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES(${runnerId},'claude')`);
  const item = await insertQueuedItem(db, {
    id: "item",
    now,
    sessionKey: "session",
    branchName: BRANCH,
  });
  const { run } = await beginImplementRun(db, item.id, now);
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "app",
    appUserId: "app-user",
    sessionId: "session",
    teamId: "team",
    observedAtMs: now,
  });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
  await bindWorkItemRepository(db, item.id, {
    owner: "acme",
    repo: "fixture",
    remoteUrl: GITHUB_URL,
  });
  await exec(sql`UPDATE work_item SET owner_user_id=${userId} WHERE id=${item.id}`);
  await saveCheckpoint(db, item.id, {
    phase: "running",
    baseSha: base,
    ...(input.replaced === "chosen" ? { restartFrom: { tip: prHead } } : {}),
    wipCommit:
      hiddenWip ??
      replacedWip ??
      (input.stoppedBeforeReset ? prHead : input.earlierWip ? earlierWip : localHead),
    ...(hiddenWip && earlierMain ? { checkpointMain: { sha: hiddenWip, main: earlierMain } } : {}),
    ...(input.stoppedBeforeReset
      ? {
          lostCommits: `Your commits after ${prHead.slice(0, 8)} didn't reach GitHub: ${[...input.local].reverse().join("; ")}. Redo them.`,
        }
      : {}),
  });
  if (storedMode)
    await recordItemCandidate(db, {
      itemId: item.id,
      sha: input.replaced && input.replaced !== "candidate" ? base : prHead,
      branch: BRANCH,
      recordedAt: now,
    });
  if (input.replaced === "published")
    await recordItemPullRequest(db, {
      itemId: item.id,
      pullNumber: 1,
      pullUrl: null,
      openedAt: now,
      published: { head: prHead, line: "" },
    });
  mkdirSync(join(root, "runs"), { recursive: true });

  await boundPlacementAccounts(db);
  const work = createRunnerWork({
    store: db,
    eventKey: Buffer.alloc(32, 7),
  });
  boundHeartbeat(db, work);
  const results = createRunnerResults({ store: db, work });
  const health = createRunnerHealth({ store: db, work });
  boundResultSubmissions(db, results, health);
  const inputs = createRunnerInputStore({ root: join(root, "inputs"), work });
  let staged: { mimeType: string; bytes: Uint8Array }[] = [];
  const backend = createRemoteAgentRunner({
    store: db,
    ...(input.pluginSkills
      ? {
          inputs: {
            ...inputs,
            stage: (...given: Parameters<typeof inputs.stage>) => {
              staged = [...given[1]];
              return inputs.stage(...given);
            },
          },
        }
      : {}),
    instanceId: await runnerFixtureInstance(db),
    work,
    results,
    health,
    pollIntervalMs: 5,
    placement: createRunnerPlacement({ store: db }),
    ...(storedMode ? { storedCandidates: () => githubCommits } : {}),
    ...(storedCheckpoint
      ? {
          storedCheckpoint: async (_item: string, _workspace: string, sha: string) =>
            sha === storedCheckpoint.candidateSha ? storedCheckpoint : null,
        }
      : {}),
    async fetchCandidate(candidate) {
      await git([
        "--git-dir",
        candidate.mirror,
        "update-ref",
        candidate.ref,
        candidate.candidateSha,
      ]);
    },
    async checkpointBot() {
      return {
        login: "paws[bot]",
        name: "Paws",
        email: "1+paws[bot]@users.noreply.github.com",
      };
    },
  });

  let assigned: Extract<RunnerCommand, { type: "run" }> | undefined;
  if (input.localAfterCancel) await git(["--git-dir", mirror, "update-ref", REF, prHead]);
  const received = new Set<string>();
  let pendingAtAssignment: string | undefined;
  let executions = 0;
  const sim = { stopped: false };
  const runner = (async () => {
    while (!sim.stopped) {
      await work.heartbeat(runnerId);
      for (const envelope of await work.commands(runnerId)) {
        const command = envelope.payload as RunnerCommand;
        received.add(command.type);
        if (command.type !== "run" || assigned) continue;
        assigned = command;
        pendingAtAssignment = (await getWorkItem(db, item.id))?.checkpoint?.lostCommits;
        executions++;
        const cancelled = input.cancelFirstRun === true && executions === 1;
        await work.acknowledge(runnerId, command.id);
        const grant = await work.issueGrant({
          runnerId,
          runId: command.runId,
          commandId: command.id,
          generation: command.generation,
        });
        await results.submit({
          runnerId,
          runId: command.runId,
          generation: command.generation,
          token: grant.token,
          result: {
            executionId: workspaceId(),
            commandId: command.id,
            role: "implementer",
            stopReason: cancelled ? "cancelled" : "end_turn",
            timedOut: false,
            cancelled,
            authRequired: false,
            agentExited: true,
            ...(cancelled ? {} : { candidateSha: command.repository.baseSha }),
            identity: { session: `session-${command.id}`, model: "fixture", provider: "fixture" },
          },
        });
      }
      await Bun.sleep(5);
    }
  })();

  const thoughts: string[] = [];
  let error: unknown;
  let retried = false;
  let pendingBetween: string | undefined;
  let firstError: unknown;
  try {
    for (
      let attempt = 0;
      attempt <
      (input.failFirstDispatch || input.cancelFirstRun || storedMode?.ancestry === "fails-once"
        ? 2
        : 1);
      attempt++
    ) {
      if (attempt) {
        pendingBetween = (await getWorkItem(db, item.id))?.checkpoint?.lostCommits;
        firstError ??= error;
        assigned = undefined;
        if (input.localAfterCancel) await adopt();
      }
      error = undefined;
      await backend
        .forItem(item.id)({
          ...(input.failFirstDispatch && !retried
            ? {
                async prepareInputFiles() {
                  retried = true;
                  throw new Error("Paws stopped before dispatch");
                },
              }
            : {}),
          role: "implementer",
          itemId: item.id,
          runId: run.id,
          prompt: "Write output",
          ...(input.closeoutFocus ? { closeoutFocus: input.closeoutFocus } : {}),
          ...(input.closeoutRoute ? { closeoutRoute: input.closeoutRoute } : {}),
          ...input.skips,
          ...(input.pluginSkills
            ? {
                pluginSkills: input.pluginSkills,
                inputFiles: [
                  {
                    path: join(root, "workspace", "notes.txt"),
                    mimeType: "text/plain",
                    bytes: Buffer.from("Notes"),
                  },
                ],
              }
            : {}),
          worktreePath: join(root, "workspace"),
          pawsRoot: root,
          profile: { agent: "claude", model: null },
          networkGit,
          signal: new AbortController().signal,
          onEvent(event: AcpEvent) {
            if (event.type === "progress" && /GitHub|saved work|Skipped/.test(event.text))
              thoughts.push(event.text);
          },
        })
        .catch((caught: unknown) => {
          error = caught;
        });
    }
    const stored = await getWorkItem(db, item.id);
    return {
      error,
      base,
      head: storedMode
        ? (await getItemCandidate(db, item.id))?.sha
        : await git(["--git-dir", mirror, "rev-parse", REF]),
      firstError,
      ancestryFailures,
      prHead,
      localHead,
      pushes,
      thoughts,
      baseSha: assigned?.repository.baseSha,
      restoreCheckpoint: assigned?.restoreCheckpoint,
      offersRestore: assigned ? "restoreCheckpoint" in assigned : undefined,
      mainSha: assigned?.repository.mainSha,
      hiddenWip,
      published,
      hiddenRef: await git([
        "--git-dir",
        origin,
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/paws/checkpoints/${BRANCH}`,
      ]).catch(() => undefined),
      replacedWip,
      restartFrom: stored?.checkpoint?.restartFrom,
      earlierMain,
      movedMain,
      prompt: assigned?.prompt,
      closeoutFocus: assigned?.closeoutFocus,
      closeoutRoute: assigned?.closeoutRoute,
      offersRoute: assigned ? "closeoutRoute" in assigned : undefined,
      fromCi: assigned?.fromCi,
      carried: assigned?.carried,
      skillsInputId: assigned?.skillsInputId,
      staged,
      account: assigned?.account,
      received: [...received],
      remoteBranch: await git(["--git-dir", origin, "rev-parse", `refs/heads/${BRANCH}`]).catch(
        () => undefined,
      ),
      state: stored?.state,
      wipCommit: stored?.checkpoint?.wipCommit,
      pendingBetween,
      pendingAtAssignment,
      pendingAfter: stored?.checkpoint?.lostCommits,
      detail: JSON.stringify({
        prHead,
        localHead,
        pushes,
        thoughts,
        assigned,
        error: String(error),
      }),
    };
  } finally {
    sim.stopped = true;
    await runner;
    await close();
    rmSync(root, { recursive: true, force: true });
  }
}
