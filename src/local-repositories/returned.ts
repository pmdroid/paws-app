import { isLocalRepository, type LocalRepositoryId, type RepositoryId } from "../core";
import { RepositoryUnavailableError } from "../git";
import { COPY_BRANCH, CopyGitError, type FolderCopies } from "./copies";
import type { ReturnedChange } from "./types";

type Refused = Extract<ReturnedChange, { state: "refused" }>;

// Invariant: `expected` is where the branch is now. Null means that it doesn't exist yet.
export type ReturnedCommits = Readonly<{
  directory: string;
  source: string;
  ref: string;
  head: string;
  expected: string | null;
}>;

const NO_COMMIT = "0".repeat(40);

const refused = (reason: Refused["reason"], message: string): Refused => ({
  ...{ state: "refused", reason, message },
});

const damaged = () =>
  refused("damaged_bundle", "Git found damaged or missing objects in the commits that came back.");

function folder(repository: RepositoryId): LocalRepositoryId {
  if (!isLocalRepository(repository)) throw new Error("Not a registered folder");
  return repository;
}

/* Why: A full disk, a lock or a slow machine at Paws isn't the change's fault, so the finished work
 * waits for the copy as it waits for a host that doesn't answer.
 */
async function whenCopyAnswers<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof CopyGitError)) throw error;
    throw new RepositoryUnavailableError(error.message);
  }
}

export function createReturnedChanges(copies: FolderCopies) {
  async function keep(repository: RepositoryId, commits: ReturnedCommits): Promise<Refused | null> {
    const id = folder(repository);
    const { directory, source, ref, head, expected } = commits;
    if (ref === COPY_BRANCH) throw new Error("Returned commits can't replace the owner's branch");
    const kept = `refs/paws/returned/${head}`;
    try {
      await copies.git(id, [
        ...["-c", "transfer.fsckObjects=true", "-c", "protocol.file.allow=always"],
        // Why: Git then reads every pack the same way, and names damage the same way.
        ...["-c", "transfer.unpackLimit=1"],
        ...["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no"],
        ...[`file://${directory}`, `+${source}:${kept}`],
      ]);
    } catch (error) {
      if (error instanceof CopyGitError && error.damage) return damaged();
      throw error;
    }
    await copies.git(id, ["update-ref", ref, head, expected ?? NO_COMMIT]);
    return null;
  }

  async function check(
    repository: RepositoryId,
    change: Readonly<{ baseSha: string; headSha: string }>,
    signal?: AbortSignal,
  ): Promise<ReturnedChange> {
    const id = folder(repository);
    const { baseSha, headSha } = change;
    if (!(await copies.commitAt(id, baseSha, signal)))
      return refused(
        "unrelated_history",
        `Paws can't read ${baseSha.slice(0, 7)}, the commit that this work started from.`,
      );
    if (!(await copies.commitAt(id, headSha, signal))) return damaged();
    const git = (args: string[]) => copies.git(id, args, { signal });
    try {
      await git(["rev-list", "--objects", "--quiet", headSha, `^${baseSha}`]);
    } catch (error) {
      if (error instanceof CopyGitError && error.exit === 128) return damaged();
      throw error;
    }
    const missing = await git(["rev-list", "--count", "-1", baseSha, `^${headSha}`]);
    if (missing.trim() !== "0")
      return refused(
        "unrelated_history",
        `The commits that came back don't build on ${baseSha.slice(0, 7)}, the commit that this work started from.`,
      );
    return { state: "ready", baseSha, headSha };
  }

  return {
    /* Security: Takes checked commits into Paws' copy, and nothing goes to the owner's folder.
     * A ref of its own keeps them there, also after the branch moves on.
     */
    keep: (...given: Parameters<typeof keep>) => whenCopyAnswers(() => keep(...given)),
    check: (...given: Parameters<typeof check>) => whenCopyAnswers(() => check(...given)),
  };
}
