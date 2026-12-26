export type ReviewThreadComment = {
  author: string | null;
  /* Security: Paws trusts a person by this ID, because a login can change hands. */
  authorId?: number;
  bot?: boolean;
  body: string;
  reviewId: number | null;
  databaseId?: number;
};

export type ReviewThread = {
  id?: string;
  path: string | null;
  line: number | null;
  outdated: boolean;
  comments: ReviewThreadComment[];
  openerBot?: boolean;
};

/* Invariant: A code host without review threads is "not_available", which never means that nothing is open. */
export type OpenThreads = readonly ReviewThread[] | "not_available";

export const THREADS_NOT_AVAILABLE =
  "Review threads: not available on this code host. Some feedback may still be open there.";

export const knownThreads = (threads: OpenThreads): readonly ReviewThread[] =>
  threads === "not_available" ? [] : threads;
