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
