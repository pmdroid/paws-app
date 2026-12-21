import { createHash, createHmac } from "node:crypto";
import { consumeWorkspaceOAuthRequestSteps, saveWorkspaceOAuthRequestSteps, type Db } from "../db";
import { exchangeGitHubUser, githubNoreplyEmail, type GitHubAppClient } from "./github-identity";
import { cookieValue, workspaceSecret, workspaceTokenHash } from "./session";

/** Shared with Linear sign-in: one sign-in runs per browser at a time. */
const LOGIN_COOKIE = "__Host-paws-login";
export const GITHUB_SIGN_IN_CALLBACK = "/auth/github/callback";

export type GitHubSignInUser = { id: number; login: string; name: string; email: string };

/** Starts a GitHub App user authorization for signing in to a workspace without Linear. */
export async function beginGitHubSignIn(
  store: Db,
  options: { client: GitHubAppClient; origin: string; now: number; bootstrap: string | null },
): Promise<Response> {
  const state = workspaceSecret();
  const browser = workspaceSecret();
  const row = {
    stateHash: workspaceTokenHash(state),
    browserHash: workspaceTokenHash(browser),
    bootstrapHash: options.bootstrap === null ? null : workspaceTokenHash(options.bootstrap),
    expiresAt: options.now + 10 * 60_000,
    provider: "github" as const,
  };
  if (!(await store.transaction((q) => saveWorkspaceOAuthRequestSteps(q, row))))
    return Response.json(
      { error: "Too many sign-in attempts. Try again later." },
      { status: 429, headers: { "cache-control": "no-store", "retry-after": "60" } },
    );
  const target = new URL("https://github.com/login/oauth/authorize");
  target.search = new URLSearchParams({
    client_id: options.client.clientId,
    redirect_uri: `${options.origin}${GITHUB_SIGN_IN_CALLBACK}`,
    state,
    code_challenge: createHash("sha256").update(verifier(browser, state)).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return new Response(null, {
    status: 303,
    headers: {
      location: target.href,
      "set-cookie": `${LOGIN_COOKIE}=${browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * Finishes the GitHub authorization this browser started and returns the verified account.
 * The user token is used once to read the account and is not kept.
 */
export async function completeGitHubSignIn(
  store: Db,
  request: Request,
  options: { client: GitHubAppClient; origin: string; now: number; fetch: typeof fetch },
): Promise<{ user: GitHubSignInUser; bootstrapHash: string | null }> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const browser = cookieValue(request, LOGIN_COOKIE);
  if (
    state === null ||
    browser === null ||
    !/^[A-Za-z0-9_-]{43}$/.test(state) ||
    !/^[A-Za-z0-9_-]{43}$/.test(browser)
  )
    throw new Error("The GitHub sign-in request is invalid or expired.");
  const stateHash = workspaceTokenHash(state);
  const browserHash = workspaceTokenHash(browser);
  const pending = await store.run((q) =>
    consumeWorkspaceOAuthRequestSteps(q, stateHash, browserHash, options.now, "github"),
  );
  if (pending === null) throw new Error("The GitHub sign-in request is invalid or expired.");
  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || code === null || code === "" || code.length > 4096)
    throw new Error("GitHub sign-in was not completed.");
  const { id, login, name } = await exchangeGitHubUser({
    client: options.client,
    code,
    redirectUri: `${options.origin}${GITHUB_SIGN_IN_CALLBACK}`,
    verifier: verifier(browser, state),
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    fetch: options.fetch,
  });
  return {
    user: { id, login, name, email: githubNoreplyEmail(id, login) },
    bootstrapHash: pending.bootstrapHash,
  };
}

function verifier(browser: string, state: string): string {
  return createHmac("sha256", browser).update(state).digest("base64url");
}
