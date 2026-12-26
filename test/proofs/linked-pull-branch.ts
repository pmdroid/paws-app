import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateSettingSectionsSteps } from "../../src/db";
import { widgetAgent } from "./fixtures/widget-agent";
import { ACME, type LaunchInput, type Proof } from "./harness";

const BRANCH = "feature/shelves";
const starts: string[] = [];

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "rita", GIT_COMMITTER_NAME: "rita" },
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function personPushes(worktree: string): void {
  const other = mkdtempSync(join(tmpdir(), "paws-person-"));
  git(other, "clone", "-q", "-b", BRANCH, git(worktree, "remote", "get-url", "origin"), ".");
  writeFileSync(join(other, "notes.txt"), "shelf a sits by the door\n");
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "Note where shelf a sits");
  git(other, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  rmSync(other, { recursive: true, force: true });
}

function agent(input: LaunchInput) {
  if (input.purpose !== "implement" && input.purpose !== "fix") return [];
  starts.push(git(input.worktree, "rev-parse", "HEAD"));
  if (starts.length === 1) personPushes(input.worktree);
  return widgetAgent({ ...input, purpose: "implement" });
}

export default {
  covers: [
    "src/loop/sources.ts",
    "src/loop/linked-pull.ts",
    "src/loop/orchestrator.ts",
    "src/loop/pull-request-text.ts",
    "packages/plugin-github/src/github/pulls.ts",
    "src/loop/publish-change.ts",
    "packages/plugin-github/src/github/merge.ts",
    "src/merge/advance.ts",
    "src/db/items.ts",
  ],
  summary:
    "An issue links an open pull request on feature/shelves. Paws starts the turn at its head, a person pushes to the branch during the turn, and Paws's leased push refuses to overwrite it: the item restarts from the person's commit. Publishing comments on the linked pull request instead of opening one or editing its title, and the lane merges it at the checked head.",
  agent,
  async run(proof) {
    const linkedHead = await proof.pushToBranch(
      BRANCH,
      "shelves.txt",
      "a\nb\n",
      "List the shelves",
    );
    proof.github.opened.push({
      repository: ACME.repository,
      title: "Shelves by rita",
      head: BRANCH,
      base: "main",
      body: "Rita's shelves",
    });
    await proof.store.transaction((q) =>
      updateSettingSectionsSteps(q, ["experimental"], () => ({
        experimental: { linked_pull_requests: true },
      })),
    );
    proof.linear.issuePullRequests.set(ACME.issueId, [
      { repository: ACME.repository, pullRequestNumber: 1 },
    ]);
    await proof.delegate();
    const settled = await proof.waitFor(
      "the item settles",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    await proof.waitFor("queued Linear activity is delivered", () => false, 1_000);
    proof.expect(
      "the first turn starts at the linked pull request's head",
      starts[0] === linkedHead,
      {
        starts,
        linkedHead,
      },
    );
    proof.expect(
      "the person's push restarts the item from their commit",
      starts.length === 2 &&
        git(proof.github.origin, "log", "-1", "--format=%s", starts[1]!) ===
          "Note where shelf a sits",
      { starts, purposes: proof.launches.map((launch) => launch.purpose) },
    );
    const pushes = proof.github.git.calls.filter((args) => args.includes("push"));
    proof.expect(
      "every push to the branch carries a lease and none is forced",
      pushes.length > 0 &&
        pushes.every(
          (args) =>
            args.some((arg) => arg.startsWith(`--force-with-lease=refs/heads/${BRANCH}:`)) &&
            !args.some((arg) => arg === "--force" || arg === "-f" || /^\+/.test(arg)),
        ),
      pushes,
    );
    const created = proof.github.calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/pulls"),
    );
    const edited = proof.github.calls.filter(
      (call) => call.method === "PATCH" && /\/pulls\/1$/.test(call.path),
    );
    proof.expect(
      "no second pull request is opened and the linked one's title and description are untouched",
      created.length === 0 && edited.length === 0 && proof.github.opened.length === 1,
      { created, edited },
    );
    const comments = proof.github.comments.get(1) ?? [];
    proof.expect(
      "publishing posts the summary as a comment on the linked pull request",
      comments.some((comment) => comment.body.includes("paws:published:")),
      comments.map((comment) => comment.body.slice(0, 200)),
    );
    const tip = git(proof.github.origin, "rev-parse", `refs/heads/${BRANCH}`);
    proof.expect(
      "the lane merges the linked pull request at the checked head",
      proof.github.merged.get(1) === tip,
      { merged: [...proof.github.merged], tip },
    );
    const log = await proof.originMainLog();
    const files = await proof.originMainFiles();
    proof.expect(
      "main keeps both of the person's commits and the agent's widget count",
      log.includes("List the shelves") &&
        log.includes("Note where shelf a sits") &&
        ["shelves.txt", "notes.txt", "widgets.txt"].every((file) => files.includes(file)),
      { log, files },
    );
    const state = await proof.itemState();
    proof.expect("the item is merged", settled && state === "merged", state);
  },
} satisfies Proof;
