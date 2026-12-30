import {
  acquireOperationToken,
  checkGitHubSignature,
  createFetchGitHubClient,
  signAppJwt,
  splitRepository,
  type GitHubBinding,
} from "../github";

type App = Pick<GitHubBinding, "appId" | "privateKeyPem" | "installationId">;
type Request = {
  method: "GET" | "POST" | "DELETE" | "PATCH";
  path: string;
  body?: unknown;
  signal?: AbortSignal;
};

/* Invariant: What the GitHub Issues tracker asks GitHub. The tracker itself stays outside. */
export function createGitHubIssueCalls(
  options: Partial<Pick<GitHubBinding, "client" | "tokenProvider">> = {},
) {
  const client = options.client ?? createFetchGitHubClient();
  return {
    installation: (app: App, repository: string, signal: AbortSignal) =>
      client.request({
        method: "GET",
        path: `/repos/${repository}/installation`,
        token: signAppJwt(app.appId, app.privateKeyPem),
        signal,
      }),
    async request(app: App, repository: string, input: Request) {
      const token = await acquireOperationToken(
        { ...app, ...options, client, ...splitRepository(repository), signal: input.signal },
        "pr",
      );
      return client.request({ ...input, token });
    },
    signed: (body: Uint8Array, signature: string, secret: string) =>
      checkGitHubSignature({ signature, secret, body }).ok,
  };
}
