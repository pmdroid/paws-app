import { createHash, createHmac } from "node:crypto";
import { openSecret, sealSecret, refreshStoredSecrets } from "../credentials";
import { GITHUB_APP_RECORD, type GitHubAppFields } from "../config";
import {
  holdGitHubAdminSteps,
  readSecretSteps,
  writeSecretSteps,
  consumeWorkspaceOAuthRequestSteps,
  saveWorkspaceOAuthRequestSteps,
  type Db,
  type Q,
} from "../db";
import { exchangeGitHubUser, githubNoreplyEmail, type GitHubAppClient } from "./github-identity";
import {
  holdWorkspaceSessionSteps,
  beginLoginBrowser,
  readLoginBrowser,
  workspaceSecret,
  workspaceTokenHash,
} from "./session";

export const GITHUB_SIGN_IN_CALLBACK = "/auth/github/callback";

type Rotation = { fields: GitHubAppFields; sessionHash: string; version: number | null };
export type FirstSetup = { fields: GitHubAppFields; tokenHash: string; version: number | null };
type Setup = FirstSetup | Rotation;

export function* saveGitHubAppSteps(
  q: Q,
  setup: Setup,
  secretsDir: string,
  now: number,
  configure?: (fields: GitHubAppFields) => { name: string; ciphertext: string },
) {
  const name = GITHUB_APP_RECORD;
  const previous = yield* readSecretSteps(q, name);
  if ((previous?.version ?? null) !== setup.version) throw new Error("The GitHub App changed.");
  const saved = previous?.value
    ? (JSON.parse(openSecret(secretsDir, name, previous.value)) as Record<string, unknown>)
    : {};
  if (
    !saved ||
    typeof saved !== "object" ||
    Array.isArray(saved) ||
    Number(saved.rotatingUntil) > now ||
    // Security: A rejected webhook rotation can need a new key. Repairs must keep both secrets valid until retry.
    (saved.pendingWebhookSecret &&
      (!("sessionHash" in setup) ||
        (saved.webhookSecret && saved.webhookSecret !== setup.fields.webhookSecret))) ||
    ("sessionHash" in setup
      ? saved.clientId && saved.clientId !== setup.fields.clientId
      : saved.appId && saved.clientId && saved.clientSecret && saved.privateKeyPem)
  )
    throw new Error("The GitHub App or webhook changed.");
  const merged = { ...saved, ...setup.fields };
  const ciphertext = configure
    ? configure(merged).ciphertext
    : sealSecret(secretsDir, name, JSON.stringify(merged));
  yield* writeSecretSteps(q, name, ciphertext, setup.version, now);
}

export function beginGitHubAppRotation(
  store: Db,
  input: Rotation & { origin: string; secretsDir: string; now: number },
) {
  const { origin, now, secretsDir, fields, sessionHash, version } = input;
  return beginGitHubSignIn(store, {
    origin,
    now,
    client: fields,
    bootstrap: null,
    mcp: null,
    setup: { fields, sessionHash, version, secretsDir },
  });
}

export async function finishGitHubAppRotation(
  store: Db,
  request: Request,
  rotation: Rotation,
  input: { githubId: number; now: number; secretsDir: string },
) {
  const { secretsDir, now, githubId } = input;
  await store.transaction(function* (q) {
    const admin = yield* holdWorkspaceSessionSteps(q, request, now);
    if (
      !admin ||
      admin.session.tokenHash !== rotation.sessionHash ||
      admin.principal.role !== "admin"
    )
      throw new Error("The administrator session changed.");
    yield* holdGitHubAdminSteps(q, admin.principal.workspaceId, admin.principal.userId, githubId);
    yield* saveGitHubAppSteps(q, rotation, secretsDir, now);
  });
  await refreshStoredSecrets();
}

export type GitHubSignInUser = { id: number; login: string; name: string; email: string };

export async function beginGitHubSignIn(
  store: Db,
  options: {
    client: GitHubAppClient;
    origin: string;
    now: number;
    bootstrap: string | null;
    setup?: Setup & { secretsDir: string };
    mcp: string | null;
  },
): Promise<Response> {
  const state = workspaceSecret();
  const { browser, browserHash, cookie } = beginLoginBrowser(options.mcp);
  const stateHash = workspaceTokenHash(state);
  let sealedSetup: string | undefined;
  if (options.setup) {
    const { secretsDir, ...setup } = options.setup;
    sealedSetup = sealSecret(secretsDir, "github-setup-" + stateHash, JSON.stringify(setup));
  }
  const row = {
    stateHash,
    sealedSetup,
    browserHash,
    bootstrapHash: options.bootstrap === null ? null : workspaceTokenHash(options.bootstrap),
    expiresAt: options.now + 10 * 60_000,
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
      "set-cookie": cookie,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

export async function completeGitHubSignIn(
  store: Db,
  request: Request,
  options: {
    client?: GitHubAppClient;
    secretsDir?: string;
    origin: string;
    now: number;
    fetch: typeof fetch;
  },
): Promise<{
  user: GitHubSignInUser;
  bootstrapHash: string | null;
  mcp: string | null;
  setup: Setup | null;
}> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const attempt = readLoginBrowser(request);
  if (state === null || attempt === null || !/^[A-Za-z0-9_-]{43}$/.test(state))
    throw new Error("The GitHub sign-in request is invalid or expired.");
  const { browser, browserHash, mcp } = attempt;
  const stateHash = workspaceTokenHash(state);
  const pending = await store.run((q) =>
    consumeWorkspaceOAuthRequestSteps(q, stateHash, browserHash, options.now),
  );
  if (pending === null) throw new Error("The GitHub sign-in request is invalid or expired.");
  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || code === null || code === "" || code.length > 4096)
    throw new Error("GitHub sign-in was not completed.");
  let setup: Setup | null = null;
  if (pending.sealedSetup) {
    if (!options.secretsDir) throw new Error("The GitHub App setup is no longer valid.");
    setup = JSON.parse(
      openSecret(options.secretsDir, "github-setup-" + stateHash, pending.sealedSetup),
    ) as Setup;
    if (
      "tokenHash" in setup !== !!pending.bootstrapHash ||
      (pending.bootstrapHash && options.client)
    )
      throw new Error("The GitHub App setup is no longer valid.");
  }
  const client = setup?.fields ?? options.client;
  if (!client) throw new Error("Configure your GitHub App first.");
  const { id, login, name } = await exchangeGitHubUser({
    client,
    code,
    redirectUri: `${options.origin}${GITHUB_SIGN_IN_CALLBACK}`,
    verifier: verifier(browser, state),
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    fetch: options.fetch,
  });
  return {
    user: { id, login, name, email: githubNoreplyEmail(id, login) },
    bootstrapHash: pending.bootstrapHash,
    setup,
    mcp,
  };
}

function verifier(browser: string, state: string): string {
  return createHmac("sha256", browser).update(state).digest("base64url");
}
