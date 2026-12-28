import type { IssueProviderInstance, JsonValue, PluginActions, PluginDefinition } from "./api";

/* Security: What Paws hands a tracker for one connected repository. It never holds the App key, a token or the webhook secret. */
export type RepositoryTrackerOptions = {
  instance: string;
  since?: number;
  repository: string;
  repositoryId: number;
  installationId: number;
  appId: number;
  /* Invariant: What counts for this repository: its own values, or else the workspace's and the plugin's defaults. */
  values?: Readonly<Record<string, JsonValue>>;
  verify: (body: Uint8Array, signature: string) => boolean;
  binding: () => Promise<{ enabled: boolean; issuesWrite: boolean; issuesEvents: boolean } | null>;
  /* Security: Paws adds a short-lived token. It refuses a path outside the repository and a repository that the App no longer covers. */
  request: (input: {
    method: "GET" | "POST" | "DELETE" | "PATCH";
    path: string;
    body?: unknown;
    signal?: AbortSignal;
  }) => Promise<{ status: number; body: unknown }>;
};

/* Invariant: A tracker without a connection of its own. It works through the code host's connection, and an admin switches it on for each repository. So it declares the boolean setting `takeIssues` with the scope "repository". `create` throws an error with words for the person when values don't go together. */
export interface RepositoryTracker extends Partial<PluginActions> {
  readonly definition: PluginDefinition & Readonly<{ kind: "issue-provider" }>;
  readonly label: string;
  readonly codeHost: "github";
  create(options: RepositoryTrackerOptions): IssueProviderInstance;
}
