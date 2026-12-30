import { type AppBotIdentity } from "../../../../src/plugins/api";
import { createAppTokenProvider, createFetchGitHubClient, gitHubAppBot } from "../github";
import type { GitHubClient, TokenPurpose, TokenSignIn } from "../github";

type GitHubAuthSource = "app";

export type GitHubFetch = (input: string, init?: RequestInit) => Promise<Response>;

export const MISSING_GITHUB_APP_MESSAGE =
  "GitHub App credentials are missing. An admin can connect the App on the GitHub page in Workspace › Plugins. See docs/github-app.md.";

export type GitHubTokenProvider = {
  token(purpose?: TokenPurpose, signal?: AbortSignal): Promise<string>;
  signIn(purpose: TokenPurpose, signal?: AbortSignal): Promise<TokenSignIn>;
  user(): Promise<{ login: string; id: number }>;
  readonly source: GitHubAuthSource;
  botIdentity(): Promise<AppBotIdentity>;
};

type GitHubTokenProviderConfig = {
  auth?: GitHubAuthSource | null;
  repo?: string | null;
  access?: "read" | "write";
  appId?: string | null;
  installationId?: string | null;
  privateKeyPem?: string | null;
  client?: GitHubClient;
  fetch?: GitHubFetch;
  now?: () => number;
};

export function createGitHubTokenProvider(config: GitHubTokenProviderConfig): GitHubTokenProvider {
  if (config.auth != null && config.auth !== "app")
    throw new Error(`github.auth must be "app". See docs/github-app.md.`);
  const { appId, installationId, privateKeyPem } = config;
  if (!appId || !installationId || !privateKeyPem) throw new Error(MISSING_GITHUB_APP_MESSAGE);
  const names = namesOf(config.repo);
  const client = config.client ?? createFetchGitHubClient(asFetch(config.fetch));
  const app = createAppTokenProvider({
    client,
    appId,
    installationId,
    privateKeyPem,
    owner: names.owner,
    repo: names.repo,
    ...(config.access ? { access: config.access } : {}),
    ...(config.now ? { now: () => new Date(config.now?.() ?? Date.now()) } : {}),
  });
  const resolveBot = async () =>
    gitHubAppBot({ client, appId, privateKeyPem, token: await app.tokenFor("pr") });
  return {
    source: "app",
    botIdentity: resolveBot,
    token: (purpose = "push", signal) => app.tokenFor(purpose, signal),
    signIn: app.signIn,
    user: async () => {
      const bot = await resolveBot();
      return { login: bot.login, id: bot.id };
    },
  };
}

function namesOf(repo: string | null | undefined): { owner: string; repo: string } {
  const value = repo?.trim() ?? "";
  const slash = value.indexOf("/");
  if (slash <= 0 || slash !== value.lastIndexOf("/")) {
    throw new Error("github.repo must be owner/name");
  }
  return { owner: value.slice(0, slash), repo: value.slice(slash + 1) };
}

export function setupClient(
  http: GitHubFetch = fetch,
  signal: AbortSignal,
  init?: Pick<RequestInit, "redirect">,
): GitHubClient {
  const client = createFetchGitHubClient((url, request) =>
    http(String(url), { ...request, ...init }),
  );
  return {
    request: (input) =>
      client.request({
        ...input,
        signal: input.signal ? AbortSignal.any([signal, input.signal]) : signal,
      }),
  };
}

function asFetch(
  fetchImpl: GitHubFetch | undefined,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  const impl = fetchImpl ?? fetch;
  return (input, init) => impl(String(input), init);
}
