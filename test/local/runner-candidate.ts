import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { git } from "../../src/acp";
import { fetchRunnerCandidate } from "../../src/runner-backend";

export async function probeRunnerCandidate(
  root: string,
  observe: (name: string, passed: boolean, value: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = (args: string[]) => git(args, { env });
  const source = join(root, "publisher"),
    remote = join(root, "remote.git"),
    mirror = join(root, "repos", "fixture", "repository.git"),
    ref = "refs/paws/candidates/task";
  await run(["init", "-b", "main", source]);
  writeFileSync(join(source, "result.txt"), "base");
  await run(["-C", source, "add", "."]);
  await run(["-C", source, "commit", "-m", "Base"]);
  const baseSha = (await run(["-C", source, "rev-parse", "HEAD"])).trim();
  await run(["clone", "--bare", source, remote]);
  await run(["clone", "--bare", "--no-hardlinks", remote, mirror]);
  await run(["--git-dir", mirror, "update-ref", ref, baseSha]);
  writeFileSync(join(source, "result.txt"), "candidate");
  await run(["-C", source, "commit", "-am", "Candidate"]);
  const candidateSha = (await run(["-C", source, "rev-parse", "HEAD"])).trim();
  await run(["-C", source, "push", remote, "HEAD:refs/heads/candidate"]);
  await run(["-C", source, "checkout", "--orphan", "unrelated"]);
  await run(["-C", source, "commit", "-am", "Unrelated"]);
  const unrelated = (await run(["-C", source, "rev-parse", "HEAD"])).trim();
  await run(["-C", source, "push", remote, "HEAD:refs/heads/unrelated"]);
  const remoteUrl = "https://github.com/fixture/repository.git";
  const calls: string[][] = [];
  const networkGit = async (args: string[]) => {
    calls.push(args);
    assert.equal(args.at(-2), remoteUrl);
    const local = [...args];
    local[local.length - 2] = remote;
    return run(local);
  };
  const input = {
    mirror,
    ref,
    baseSha,
    candidateSha,
    branch: "candidate",
    remoteUrl,
    networkGit,
    signal: new AbortController().signal,
  };
  const head = async () => (await run(["--git-dir", mirror, "rev-parse", ref])).trim();
  const moveTo = (sha: string) => run(["--git-dir", mirror, "update-ref", ref, sha]);
  const scratch = async () =>
    (await run(["--git-dir", mirror, "for-each-ref", "refs/paws/imports"])).trim();
  const retained = async () => {
    assert.equal(await head(), baseSha);
    assert.equal(await scratch(), "");
  };
  await assert.rejects(run(["--git-dir", mirror, "cat-file", "-e", candidateSha]));
  await fetchRunnerCandidate(input);
  assert.equal(await head(), candidateSha);
  assert.equal(await scratch(), "");
  assert.equal(existsSync(join(root, "worktrees")), false);
  observe("exact descendant imports through the canonical credential-scoped network port", true, {
    baseSha,
    candidateSha,
    networkRemote: calls[0]!.at(-2),
  });
  const fetched = calls.length;
  await fetchRunnerCandidate(input);
  assert.equal(calls.length, fetched);
  observe("a candidate the ref already holds imports again without a fetch", true, {
    head: candidateSha,
  });
  await moveTo(baseSha);
  await assert.rejects(
    fetchRunnerCandidate({ ...input, candidateSha: unrelated, branch: "unrelated" }),
  );
  await retained();
  observe("unrelated fetched commit is rejected before moving the candidate ref", true, {
    head: await head(),
  });
  await run(["-C", source, "push", "--force", remote, "HEAD:refs/heads/candidate"]);
  await assert.rejects(fetchRunnerCandidate(input), /does not match/);
  await retained();
  await run(["-C", source, "push", "--force", remote, `${candidateSha}:refs/heads/candidate`]);
  observe("a moved publication branch cannot import a different reported candidate", true, {
    head: await head(),
  });
  await run(["-C", source, "checkout", "-q", "-b", "moved", baseSha]);
  writeFileSync(join(source, "moved.txt"), "moved main");
  await run(["-C", source, "add", "."]);
  await run(["-C", source, "commit", "-m", "Moved main"]);
  const movedSha = (await run(["-C", source, "rev-parse", "HEAD"])).trim();
  await run(["-C", source, "push", remote, "HEAD:refs/heads/moved-main"]);
  writeFileSync(join(source, "result.txt"), "rebased");
  await run(["-C", source, "commit", "-am", "Rebased"]);
  const rebasedSha = (await run(["-C", source, "rev-parse", "HEAD"])).trim();
  await run(["-C", source, "push", remote, "HEAD:refs/heads/rebased"]);
  await run([
    "--git-dir",
    mirror,
    "fetch",
    remote,
    "refs/heads/moved-main:refs/paws/upstream-main",
  ]);
  await moveTo(candidateSha);
  const rebasedInput = {
    ...input,
    baseSha: candidateSha,
    candidateSha: rebasedSha,
    branch: "rebased",
  };
  await assert.rejects(fetchRunnerCandidate(rebasedInput));
  await fetchRunnerCandidate({ ...rebasedInput, mainSha: movedSha });
  const rebasedHead = await head();
  await moveTo(baseSha);
  observe(
    "a candidate rebased onto the run's main imports only when that main is named",
    rebasedHead === rebasedSha,
    { baseSha: candidateSha, mainSha: movedSha, rebasedSha },
  );
  await assert.rejects(fetchRunnerCandidate({ ...input, branch: "missing" }));
  await assert.rejects(
    fetchRunnerCandidate({ ...input, candidateSha: "a".repeat(40) }),
    /does not match/,
  );
  await retained();
  observe(
    "missing publication branch and wrong reported SHA preserve the base and clear private refs",
    true,
    {},
  );
  const beforeUnchanged = calls.length;
  await fetchRunnerCandidate({ ...input, candidateSha: baseSha, branch: "never-pushed" });
  assert.equal(calls.length, beforeUnchanged);
  await retained();
  observe(
    "a turn that made no commit imports nothing and never fetches its unpushed branch",
    true,
    {},
  );
  const count = calls.length;
  await assert.rejects(fetchRunnerCandidate({ ...input, candidateSha: "HEAD" }), /invalid/);
  await assert.rejects(fetchRunnerCandidate({ ...input, ref: "refs/heads/main" }), /invalid/);
  await assert.rejects(fetchRunnerCandidate({ ...input, networkGit: undefined! }), /invalid/);
  await assert.rejects(fetchRunnerCandidate({ ...input, branch: "candidate:other" }));
  assert.equal(calls.length, count);
  await retained();
  observe("invalid candidate and absent authorized network port fail before fetching", true, {
    networkCalls: calls.length,
  });
  const controller = new AbortController();
  const cancelled = fetchRunnerCandidate({
    ...input,
    signal: controller.signal,
    networkGit: async () => {
      controller.abort();
      await delay(1, undefined, { signal: controller.signal });
      return "";
    },
  });
  await assert.rejects(cancelled, /abort/i);
  await retained();
  observe("cancellation during the network operation never moves the candidate ref", true, {});
  await assert.rejects(
    fetchRunnerCandidate({
      ...input,
      networkGit: async (args) => {
        await networkGit(args);
        await moveTo(unrelated);
        return "";
      },
    }),
    /base changed/,
  );
  assert.equal(await head(), unrelated);
  observe("a concurrently moved candidate ref is retained rather than overwritten", true, {
    head: await head(),
  });
}
