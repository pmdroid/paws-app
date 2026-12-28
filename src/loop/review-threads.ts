import type { ReviewThread } from "../plugins";
export type { ReviewThread, ReviewThreadComment } from "../plugins";
/* Invariant: A code host without review threads is "not_available", which never means that nothing is open. */
export type OpenThreads = readonly ReviewThread[] | "not_available";

export const THREADS_NOT_AVAILABLE =
  "Review threads: not available on this code host. Some feedback may still be open there.";

export const knownThreads = (threads: OpenThreads): readonly ReviewThread[] =>
  threads === "not_available" ? [] : threads;
