import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ActiveGitHubApp } from "./workspace-app";

export function githubAppAuthorization(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  verifier: string;
}): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    state: input.state,
    code_challenge: hash(input.verifier),
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}
export const newGitHubOAuthSecret = () => ({
  state: randomBytes(32).toString("base64url"),
  verifier: randomBytes(32).toString("base64url"),
  id: randomUUID(),
});
export const hash = (value: string) => createHash("sha256").update(value).digest("base64url");

type SetupRefusal = "installation" | "read" | "token";

/* Invariant: Names the repository and the code host in words that an admin reads. */
export class SetupRefusedError extends Error {
  constructor(reason: SetupRefusal, repository: string, host: { label: string; app: string }) {
    super(refusalMessage(reason, repository, host));
    this.name = "SetupRefusedError";
  }
}

function refusalMessage(
  reason: SetupRefusal,
  repository: string,
  { label, app }: { label: string; app: string },
): string {
  if (reason === "installation")
    return `The ${app} is not installed on ${repository}, or the installation is suspended.`;
  if (reason === "read") return `Your ${label} account can't read ${repository}.`;
  return `${label} refused the App for ${repository}.`;
}

export async function authorizeHostedGitHubUser(input: {
  app: ActiveGitHubApp;
  code: string;
  verifier: string;
  redirectUri: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
}): Promise<{ login: string; id: number; token: string }> {
  const fetchImpl = input.fetch ?? fetch;
  const response = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "error",
    signal: input.signal,
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: input.app.clientId,
      client_secret: input.app.clientSecret,
      code: input.code,
      code_verifier: input.verifier,
      redirect_uri: input.redirectUri,
    }).toString(),
  });
  const grant: unknown = await response.json();
  if (
    !response.ok ||
    !record(grant) ||
    typeof grant.access_token !== "string" ||
    !grant.access_token ||
    /\s/.test(grant.access_token) ||
    grant.error
  )
    throw new Error("GitHub authorization exchange failed.");
  const identity = await fetchImpl("https://api.github.com/user", {
    redirect: "error",
    signal: input.signal,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${grant.access_token}`,
      "user-agent": "paws",
      "x-github-api-version": "2022-11-28",
    },
  });
  const user: unknown = await identity.json();
  if (
    identity.status !== 200 ||
    !record(user) ||
    typeof user.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0 ||
    typeof user.login !== "string"
  )
    throw new Error("GitHub identity unavailable.");
  return { login: user.login, id: user.id, token: grant.access_token };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
