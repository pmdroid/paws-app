/** The GitHub App's client metadata, used for the user authorization flows. */
export type GitHubAppClient = { clientId: string; clientSecret: string };

export type VerifiedGitHubUser = {
  /** The token response, kept only by callers that store a member's user grant. */
  grant: Record<string, unknown>;
  id: number;
  login: string;
  name: string;
};

/**
 * Exchanges a GitHub App user authorization code and reads the human account it belongs to.
 * The token never leaves this function except inside `grant`, for the caller that keeps it.
 */
export async function exchangeGitHubUser(input: {
  client: GitHubAppClient;
  code: string;
  redirectUri: string;
  verifier: string;
  signal: AbortSignal;
  fetch: typeof fetch;
}): Promise<VerifiedGitHubUser> {
  const http = input.fetch;
  const exchange = await http("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "error",
    signal: input.signal,
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: input.client.clientId,
      client_secret: input.client.clientSecret,
      redirect_uri: input.redirectUri,
      code: input.code,
      code_verifier: input.verifier,
    }),
  });
  const grant: unknown = await exchange.json();
  if (
    !exchange.ok ||
    !record(grant) ||
    typeof grant["access_token"] !== "string" ||
    !/^ghu_[A-Za-z0-9_]+$/.test(grant["access_token"]) ||
    (grant["scope"] !== undefined && grant["scope"] !== "")
  )
    throw new Error("GitHub App identity authorization required.");
  const response = await http("https://api.github.com/user", {
    redirect: "error",
    signal: input.signal,
    headers: {
      authorization: `Bearer ${grant["access_token"]}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
    },
  });
  const user: unknown = await response.json();
  if (
    !response.ok ||
    !record(user) ||
    user["type"] !== "User" ||
    !Number.isSafeInteger(user["id"]) ||
    Number(user["id"]) <= 0 ||
    typeof user["login"] !== "string" ||
    !GITHUB_LOGIN.test(user["login"])
  )
    throw new Error("A verified GitHub human account is required.");
  const login = user["login"];
  const name =
    (typeof user["name"] === "string" ? user["name"] : login)
      .replace(/[\p{C}<>]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200)
      .trim() || login;
  return { grant, id: Number(user["id"]), login, name };
}

/** A GitHub user name: letters, digits and single hyphens, at most 39 characters. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

export function githubNoreplyEmail(id: number, login: string): string {
  return `${id}+${login}@users.noreply.github.com`;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
