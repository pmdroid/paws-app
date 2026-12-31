import { carriedAcceptForSteps, getWorkItemSteps, type Q, type Steps } from "../db";

/* Security: The code host's queue merges by itself, so only a commit that Closeout accepted may go there or stay in it. */
export function* acceptedCommitSteps(q: Q, itemId: string, head: string): Steps<boolean> {
  const accepted = (yield* getWorkItemSteps(q, itemId))?.acceptedHead ?? null;
  if (accepted === null) return false;
  return head === accepted || (yield* carriedAcceptForSteps(q, itemId, head)) === accepted;
}
