import { spawn } from "node:child_process";

import {
  appBotCommitIdentity,
  assertDescendsFromAny,
  candidateBases,
  commitAttributionCheck,
  commitCoauthorTrailers,
  type AppBotIdentity,
  type GitCommitPolicy,
} from "../core";
import { GitCommandError } from "../git";
import { PublicationRefusedError, type UnpackedCandidate } from "./publish";

type Git = UnpackedCandidate["git"];

export type RunHistory = Readonly<{
  head: string;
  // Invariant: What Paws gave the run to start from, never what the runner says.
  bases: readonly [string, ...string[]];
  policy: GitCommitPolicy | undefined;
  privateFiles: readonly string[];
}>;

export async function checkRunHistory(
  { git, tip, main }: UnpackedCandidate,
  { head, bases: [base, ...others], policy, privateFiles }: RunHistory,
): Promise<void> {
  const known = [...(await candidateBases(git, base)), ...others];
  const present = async (sha: string) => ((await hasCommit(git, sha)) ? [sha] : []);
  const bases = (await Promise.all(known.map(present))).flat();
  await assertDescendsFromAny(git, bases, head).catch((error: unknown) => {
    const message = "The commits do not build on what Paws gave the run";
    throw new PublicationRefusedError("unrelated_history", message, { cause: error });
  });
  // Why: Commits that the host's main or the branch already has are not the agent's.
  const upstream = [tip, await main()].filter((sha) => sha !== null);
  const commits = await newCommits(git, head, [...bases, ...upstream]);
  if (policy) {
    const check = commitAttributionCheck(policy);
    for (const commit of commits) {
      const metadata = await show(git, commit, "%an%n%ae%n%cn%n%ce");
      const trailers = commitCoauthorTrailers(await show(git, commit, "%B"));
      check.add(metadata.trimEnd().split("\n"), trailers, commit);
    }
    try {
      check.assert();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new PublicationRefusedError("wrong_author", message, { cause: error });
    }
  }
  const changes = ["diff-tree", "--root", "--no-commit-id", "--name-only", "-z", "-r", "-m"];
  for (const commit of privateFiles.length > 0 ? commits : []) {
    const changed = (await git([...changes, "--no-renames", commit])).split("\0");
    if (changed.some((path) => path && privateFiles.some((file) => overlaps(path, file))))
      throw new PublicationRefusedError(
        "private_files",
        "private runner input cannot enter candidate history",
      );
  }
}

export async function checkRebase(
  candidate: UnpackedCandidate,
  rebase: Readonly<{ rebased: string; head: string; main: string; bot: AppBotIdentity }>,
): Promise<void> {
  const { git, directory } = candidate;
  const { rebased, head, main, bot } = rebase;
  const unrelated = (message: string, cause?: unknown) =>
    new PublicationRefusedError("unrelated_history", message, { cause });
  await git(["merge-base", "--is-ancestor", main, rebased]).catch((error: unknown) => {
    throw unrelated(`The rebased commits do not build on main ${main.slice(0, 7)}`, error);
  });
  const { name, email } = appBotCommitIdentity(bot);
  for (const commit of await newCommits(git, rebased, [main]))
    if ((await show(git, commit, "%cn%n%ce")).trimEnd() !== `${name}\n${email}`)
      throw new PublicationRefusedError(
        "wrong_author",
        `Commit ${commit.slice(0, 12)} of the rebase was not committed by ${name} <${email}>`,
      );
  const start = (await git(["merge-base", main, head])).trim();
  const [before, after] = await Promise.all([
    patchId(directory, start, head),
    patchId(directory, main, rebased),
  ]);
  if (before !== after) throw unrelated("The rebased change differs from the branch's change");
}

const hasCommit = (git: Git, sha: string) =>
  git(["cat-file", "-e", `${sha}^{commit}`]).then(
    () => true,
    () => false,
  );

const show = (git: Git, commit: string, format: string) =>
  git(["--no-replace-objects", "show", "-s", `--format=${format}`, commit]);

async function newCommits(git: Git, head: string, known: readonly string[]): Promise<string[]> {
  const excluded = [...new Set(known)].map((sha) => `^${sha}`);
  const listed = await git(["--no-replace-objects", "rev-list", head, ...excluded]);
  return listed.split("\n").filter(Boolean);
}

async function patchId(directory: string, from: string, to: string): Promise<string> {
  const env = { PATH: "/usr/bin:/bin", HOME: directory, GIT_CONFIG_NOSYSTEM: "1" };
  const range = ["--no-ext-diff", "--no-textconv", "--no-renames", from, to];
  const options = { cwd: directory, env };
  const diff = spawn("git", ["diff", "--binary", ...range], {
    ...options,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const id = spawn("git", ["patch-id", "--stable"], {
    ...options,
    stdio: ["pipe", "pipe", "ignore"],
  });
  id.stdin.on("error", () => diff.kill());
  diff.stdout.pipe(id.stdin);
  let stdout = "";
  id.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  const exited = (child: ReturnType<typeof spawn>) =>
    new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  const codes = await Promise.all([exited(diff), exited(id)]);
  if (codes.some((code) => code !== 0))
    throw new GitCommandError(["patch-id", from, to], `git exited ${codes.join(" and ")}`);
  return stdout.trim().split(" ")[0] ?? "";
}

const overlaps = (path: string, file: string) =>
  path === file || path.startsWith(`${file}/`) || file.startsWith(`${path}/`);
