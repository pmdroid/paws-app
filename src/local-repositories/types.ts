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

// Security: Only a name that Git, a shell and a file system all read the same way.
export const NewBranchSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (name) =>
      !/^(-|\/|\.|refs\/)|\.\.|@\{|\/\/|\/\.|\.lock(\/|$)|[/.]$|[\s~^:?*[\\\p{Cc}]/u.test(name) &&
      name !== "HEAD" &&
      name !== "@",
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
  | Readonly<{ outcome: "accepted"; branch: string; head: string }>
  | Readonly<{
      outcome: "refused";
      reason: "bad_name" | "branch_exists" | "source_moved" | "outdated_review";
    }>
  // Security: `lockFile` starts at `.git`, so it doesn't say where the folder is.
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
    // Invariant: `at` is null while Paws can't find out whether the branch was written.
    accepted: Readonly<{ branch: string; at: number | null }> | null;
  }>;
