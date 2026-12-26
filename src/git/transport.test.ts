import { expect, test } from "bun:test";
import { setJournalSink } from "../journal";
import { withCredential } from "./git";
import { isPermanentGitFailure } from "./transport";
import { GitCommandError, type GitExec } from "./types";

const PUSH = ["push", "https://github.com/acme/widgets.git", "HEAD:refs/heads/paws/acme-7"];
const BARE = [
  "remote: Create a pull request for 'paws/acme-7' on GitHub by visiting:",
  " ! [remote rejected] 2a78d161 -> paws/acme-7 (failed)",
  "error: failed to push some refs to 'https://github.com/acme/widgets.git'",
].join("\n");
const PROTECTED = [
  "remote: error: GH006: Protected branch update failed for refs/heads/paws/acme-7.",
  " ! [remote rejected] 2a78d161 -> paws/acme-7 (protected branch hook declined)",
].join("\n");

async function push(refusals: string[]) {
  const sleeps: number[] = [];
  const lines: string[] = [];
  let pushes = 0;
  const gitExec: GitExec = async (args) => {
    if (!args.includes("push")) return { stdout: "", stderr: "" };
    pushes++;
    const stderr = refusals.shift();
    if (stderr !== undefined) throw new GitCommandError(args, `${stderr}\nsecret-token-1`);
    return { stdout: "", stderr: "" };
  };
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const error = await withCredential(
      "secret-token-1",
      gitExec,
      (helper) => helper.exec(PUSH, { cwd: "/tmp", env: helper.env }),
      { sleep: async (ms) => void sleeps.push(ms) },
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    return { error, sleeps, pushes, lines };
  } finally {
    restore();
  }
}

test("a push GitHub refuses with only (failed) is retried and journaled without the token", async () => {
  const pushed = await push([BARE]);
  expect(pushed.error).toBeNull();
  expect(pushed.pushes).toBe(2);
  expect(pushed.sleeps).toEqual([10_000]);
  const journaled = pushed.lines.join("\n");
  expect(journaled).toContain("[remote rejected] 2a78d161 -> paws/acme-7 (failed)");
  expect(journaled).not.toContain("secret-token-1");
});

test("a push refused with only (failed) four times fails after 10, 30 and 90 seconds", async () => {
  const pushed = await push([BARE, BARE, BARE, BARE]);
  expect((pushed.error as GitCommandError).stderr).toContain("(failed)");
  expect(pushed.sleeps).toEqual([10_000, 30_000, 90_000]);
});

test("a push refused by branch protection fails at once with its reason", async () => {
  const pushed = await push([PROTECTED]);
  expect((pushed.error as GitCommandError).stderr).toContain("GH006: Protected branch");
  expect(pushed.pushes).toBe(1);
  expect(pushed.sleeps).toEqual([]);
});

test.each([
  ["a failed token request", "fetch failed"],
  ["a dropped socket", "socket hang up"],
  ["an error from Node", "Error: read ECONNRESET"],
  ["an unreachable host", "fatal: unable to access 'x': Could not resolve host: github.com"],
  ["a reset next to a ref error", "error: cannot lock ref 'a'\nConnection reset by peer"],
  ["a server error from the remote", "remote: Internal Server Error\nfatal: unable to access 'x'"],
])("%s is an outage", (_name, output) => {
  expect(isPermanentGitFailure(output)).toBe(false);
});

test.each([
  ["a missing promisor object", "fatal: could not fetch 914306a from promisor remote"],
  [
    "a pruned branch named like an outage",
    [
      "From /tmp/timeout/repo",
      " - [deleted]         (none)     -> test/timeout-fix",
      "   abc123..def456  bad-gateway -> bad-gateway",
      "warning: lazy fetching disabled; some objects may not be available",
      "fatal: fetch-pack: invalid index-pack output",
    ].join("\n"),
  ],
])("%s is permanent", (_name, output) => {
  expect(isPermanentGitFailure(output)).toBe(true);
});
