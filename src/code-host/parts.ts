import type { CodeHost } from "../plugins";

export const CODE_HOST_PARTS = {
  checkLogs: "Check logs",
  checkRuns: "Starting checks again",
  mergeQueue: "Merge queue",
  updateBranch: "Updating a branch on the host",
  threads: "Review threads",
  setLabels: "Labels",
  requestReviewers: "Reviewers",
  codeOwners: "Code owners",
  memberAccess: "Member access",
  mergedSince: "Merge history",
  attach: "Uploaded pictures",
  agentRead: "The agent's command line tool",
  agentReadToken: "The agent's command line token",
} as const satisfies Partial<Record<keyof CodeHost, string>>;
export type CodeHostPart = keyof typeof CODE_HOST_PARTS;

/* Invariant: The host doesn't have this part. Shown as "not available", never as passed. */
export type NotAvailable = Readonly<{ state: "not_available"; part: CodeHostPart }>;

export function hostPart<P extends CodeHostPart>(
  host: Pick<CodeHost, P>,
  part: P,
): NonNullable<CodeHost[P]> | NotAvailable {
  return (host[part] as NonNullable<CodeHost[P]> | undefined) ?? { state: "not_available", part };
}
