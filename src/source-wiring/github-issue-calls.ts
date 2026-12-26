export type GitHubIssueApp = { appId: string; privateKeyPem: string; installationId: string };
type Answer = { status: number; body: unknown };

/* Invariant: What the GitHub Issues tracker asks GitHub. The code host's own code answers it. */
export type GitHubIssueCalls = {
  /* Security: Asks as the App itself, the other request as the App's installation. */
  installation(app: GitHubIssueApp, repository: string, signal: AbortSignal): Promise<Answer>;
  request(
    app: GitHubIssueApp,
    repository: string,
    input: {
      method: "GET" | "POST" | "DELETE" | "PATCH";
      path: string;
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<Answer>;
  signed(body: Uint8Array, signature: string, secret: string): boolean;
};
