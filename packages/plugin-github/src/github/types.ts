import { type GitHubResponse } from "../../../../src/plugins/bundled-host";

export const MAX_TOKEN_TTL_MS = 60 * 60 * 1000;
export const TOKEN_TTL_SKEW_MS = 30 * 1000;

export const INSTALLATION_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "write",
  issues: "write",
} as const;

export const AGENT_READ_PERMISSIONS = {
  contents: "read",
  metadata: "read",
  actions: "read",
  checks: "read",
  statuses: "read",
  pull_requests: "read",
  issues: "read",
} as const;

export const ACTIONS_RERUN_PERMISSIONS = {
  actions: "write",
  contents: "read",
  metadata: "read",
} as const;

export type GitHubMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface GitHubClient {
  request(input: {
    method: GitHubMethod;
    path: string;
    token: string;
    body?: unknown;
    signal?: AbortSignal;
    accept?: "text" | "diff" | "zip";
    uploads?: boolean;
  }): Promise<GitHubResponse>;
}

export type CiCheckState = "passed" | "failed" | "running" | "skipped";

export type CiCheck = {
  name: string;
  state: CiCheckState;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  logTail: string | null;
  logSource: "actions" | "summary" | null;
};

export type OpenedPull = {
  number: number;
  url: string | null;
  body: string;
};
