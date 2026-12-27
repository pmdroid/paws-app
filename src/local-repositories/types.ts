import { z } from "zod";
import type { GitAccess, LocalRepositoryId } from "../core";
import type { PublicationRefusalReason } from "../runner-protocol";

// Security: `path` stays inside Paws. Runners, prompts and logs only see `id` and `name`.
export type LocalRepository = Readonly<{
  id: LocalRepositoryId;
  workspaceId: string;
  name: string;
  path: string;
  branch: string;
  registeredAt: number;
  removedAt: number | null;
}>;

export const FOLDER_REFUSALS = [
  "not_a_repository",
  "bare",
  "linked_worktree",
  "git_is_a_link",
  "no_branch",
  "shallow_or_partial",
  "borrowed_objects",
  "unsupported_format",
  "replaced_objects",
  "unsafe_config",
  "submodules",
  "large_file_storage",
  "other_owner",
  "damaged",
  "too_large",
] as const;

export type FolderRefusal = (typeof FOLDER_REFUSALS)[number];

export type FolderCheck =
  | Readonly<{ usable: true; branch: string; head: string }>
  | Readonly<{ usable: false; reason: FolderRefusal; message: string }>;

// Security: One folder in the picker's list. Only the owner's own dashboard gets its `path`.
export type BrowsedFolder = Readonly<{
  name: string;
  path: string;
  // Invariant: False means that Paws may not look inside.
  open: boolean;
  git: boolean;
  /* Invariant: Why Paws can't use this folder, or why it hasn't looked inside yet. Null for a Git
   * folder means that nothing speaks against it so far, and adding it checks the rest.
   */
  refusal: string | null;
  added: boolean;
}>;

export type BrowseResult =
  | Readonly<{
      ok: true;
      folder: BrowsedFolder;
      parent: string | null;
      folders: readonly BrowsedFolder[];
      // Invariant: True when the folder holds more than the list shows.
      more: boolean;
    }>
  | Readonly<{ ok: false; message: string }>;

// Why: What Paws found in the commits that came back, before the owner sees them.
export type ReturnedChange =
  | Readonly<{ state: "ready"; baseSha: string; headSha: string }>
  | Readonly<{ state: "refused"; reason: PublicationRefusalReason; message: string }>;

// Invariant: Where the Git proxy reads from. A runner can't tell the two apart.
export type RepositorySource =
  | Readonly<{ kind: "remote"; access: GitAccess }>
  // Security: Paws' own safe copy, never the owner's folder.
  | Readonly<{ kind: "copy"; path: string }>;

const commit = z.string().regex(/^[0-9a-f]{40}$/);

/* Security: Only a name that people, Git and a file system read the same way. No character in it is
 * invisible, and it doesn't look like a commit or like one of Git's own names.
 */
export const NewBranchSchema = z
  .string()
  .normalize("NFC")
  .min(1)
  .max(255)
  .refine(
    (name) =>
      !/^(-|\/|\.|refs\/)|\.\.|@\{|\/\/|\/\.|\.lock(\/|$)|[/.]$|[\s~^:?*[\\\p{Cc}\p{Cf}]/u.test(
        name,
      ) && !/^(?:[A-Z_]*HEAD|@|[0-9a-f]{40})$/i.test(name),
  );

// Invariant: What the owner accepts: exactly this commit, on top of exactly that base.
export const AcceptLocalChangeSchema = z.strictObject({
  itemId: z.string().min(1).max(128),
  baseSha: commit,
  headSha: commit,
  newBranch: NewBranchSchema,
});
export type AcceptLocalChange = z.infer<typeof AcceptLocalChangeSchema>;

// Invariant: `refused` means that no branch, file or setting in the owner's folder changed.
export type AcceptLocalChangeResult =
  /* Security: `lockFile` starts at `.git`, so it doesn't say where the folder is. Here it is one
   * that a stopped Git left behind, and the owner's own Git waits for it.
   */
  | Readonly<{ outcome: "accepted"; branch: string; head: string; lockFile?: string }>
  | Readonly<{
      outcome: "refused";
      reason: "bad_name" | "branch_exists" | "source_moved" | "outdated_review" | "not_writable";
    }>
  | Readonly<{ outcome: "refused"; reason: "locked"; lockFile: string }>
  | Readonly<{
      outcome: "refused";
      reason: "folder";
      check: Extract<FolderCheck, { usable: false }>;
    }>;

export type LocalChangeContent = Readonly<{
  commitCount: number;
  // Invariant: The newest ones, and `commitCount` can be higher.
  commits: readonly Readonly<{ sha: string; subject: string }>[];
  fileCount: number;
  // Invariant: Lines are null for a file that isn't text.
  files: readonly Readonly<{ path: string; added: number | null; removed: number | null }>[];
  // Invariant: Null means that it is too large to show.
  diff: string | null;
}>;

// Security: What the owner sees before accepting. It doesn't say where the folder is.
export type LocalChangeView = LocalChangeContent &
  Readonly<{
    itemId: string;
    baseSha: string;
    headSha: string;
    folder: Readonly<{ name: string; branch: string; removed: boolean }>;
    suggestedBranch: string;
    // Invariant: `at` is null while Paws can't tell whether the branch has this change.
    accepted: Readonly<{ branch: string; at: number | null }> | null;
    lockFile: string | null;
    // Invariant: The work that goes on from this change, because the owner asked for more.
    moreWork: Readonly<{ key: string; title: string }> | null;
  }>;
