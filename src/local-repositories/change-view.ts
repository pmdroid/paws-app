import { CopyGitError, type FolderCopies } from "./copies";
import type { LocalRepositoryId } from "../core";
import type { LocalChangeContent } from "./types";

const MAX_COMMITS = 50;
const MAX_FILES = 500;
const DIFF_MAX_BYTES = 1024 * 1024;
const LIST_MAX_BYTES = 32 * 1024 * 1024;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/* Security: The change can carry a `.gitattributes` that calls a text file binary, and its owner
 * would then not see what is in it. Git reads the attributes of an empty tree instead.
 */
const DIFF = [
  ...["-c", `attr.tree=${EMPTY_TREE}`, "-c", "core.quotePath=true"],
  ...["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--full-index"],
];

function changedFiles(listed: string): LocalChangeContent["files"] {
  return listed.split("\0").flatMap((line) => {
    const [added = "", removed = "", ...rest] = line.split("\t");
    const path = rest.join("\t");
    const lines = (count: string) => (count === "-" ? null : Number(count));
    return path ? [{ path, added: lines(added), removed: lines(removed) }] : [];
  });
}

// Invariant: Read from Paws' own copy, so this works also when the folder isn't there.
export function createChangeReader(copies: FolderCopies) {
  return async (
    id: LocalRepositoryId,
    change: Readonly<{ baseSha: string; headSha: string }>,
    signal?: AbortSignal,
  ): Promise<LocalChangeContent> => {
    const { baseSha, headSha } = change;
    const range = [headSha, `^${baseSha}`];
    const git = (args: string[], most = LIST_MAX_BYTES) => copies.git(id, args, { signal, most });
    const [count, log, listed, diff] = await Promise.all([
      git(["rev-list", "--count", ...range]),
      git([
        ...["log", `-${MAX_COMMITS}`, "--no-show-signature", "-z", "--format=%H%x09%s"],
        ...["--end-of-options", ...range],
      ]),
      git([...DIFF, "--numstat", "-z", baseSha, headSha]),
      git([...DIFF, "--patch", baseSha, headSha], DIFF_MAX_BYTES).catch((error: unknown) => {
        if (error instanceof CopyGitError && error.tooLarge) return null;
        throw error;
      }),
    ]);
    const files = changedFiles(listed);
    return {
      commitCount: Number(count.trim()),
      commits: log.split("\0").flatMap((line) => {
        const [sha, ...subject] = line.split("\t");
        return sha ? [{ sha, subject: subject.join("\t") }] : [];
      }),
      fileCount: files.length,
      files: files.slice(0, MAX_FILES),
      diff,
    };
  };
}
