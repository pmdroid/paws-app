export const GITHUB_READ_FAILURES = ["format", "fetch", "expiry", "write"] as const;
export type GitHubReadFailure = (typeof GITHUB_READ_FAILURES)[number];

export const GITHUB_READ_CONFIRM_MS = 30_000;
