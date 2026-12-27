import type { RepositoryId } from "./repository-access";

export const NOTHING_TO_PUBLISH_REASON = "nothing_to_publish";
export const COMPLETE_WITHOUT_CHANGE = "Complete without a change";
export const DELIVERIES = ["merge", "local_branch"] as const;

// Invariant: How finished code leaves Paws. `merge` is a pull request. `local_branch` is a new branch in the owner's folder.
export type Delivery = (typeof DELIVERIES)[number];

// Invariant: A local ID has no slash, so it never matches `owner/repo` and no GitHub code picks it up.
export type LocalRepositoryId = `local:${string}`;

export const isLocalRepository = (id: RepositoryId): id is LocalRepositoryId =>
  id.startsWith("local:");
