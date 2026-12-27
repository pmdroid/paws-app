import { createHmac } from "node:crypto";
import { consumeWorkspaceOAuthRequestSteps, saveWorkspaceOAuthRequestSteps, type Db } from "../db";
import type { IssueSourcePerson, IssueSourceSignIn } from "../plugins";
import {
  beginLoginBrowser,
  readLoginBrowser,
  workspaceSecret,
  workspaceTokenHash,
} from "./session";

const CALLBACK = "/auth/linear/callback";

export async function beginWorkspaceOAuth(
  store: Db,
  options: {
    signIn: Pick<IssueSourceSignIn, "start">;
    origin: string;
    now: number;
    bootstrap: string | null;
    assignmentHash?: string | null;
    mcp?: string | null;
  },
): Promise<Response> {
  const state = workspaceSecret();
  const { browser, browserHash, cookie } = beginLoginBrowser(options.mcp);
  // Invariant: Before the request is saved, so a source that can't start leaves nothing behind.
  const { url } = await options.signIn.start({
    callbackUrl: options.origin + CALLBACK,
    state,
    codeVerifier: pkceVerifier(browser, state),
  });
  const row = {
    stateHash: workspaceTokenHash(state),
    browserHash,
    bootstrapHash: options.bootstrap === null ? null : workspaceTokenHash(options.bootstrap),
    expiresAt: options.now + 10 * 60_000,
    assignmentHash: options.assignmentHash,
  };
  if (!(await store.transaction((q) => saveWorkspaceOAuthRequestSteps(q, row))))
    return Response.json(
      { error: "Too many sign-in attempts. Try again later." },
      { status: 429, headers: { "cache-control": "no-store", "retry-after": "60" } },
    );
  return new Response(null, {
    status: 303,
    headers: {
      location: url,
      "set-cookie": cookie,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

export async function completeWorkspaceOAuth(
  store: Db,
  request: Request,
  options: { signIn: Pick<IssueSourceSignIn, "callback">; origin: string; now: number },
): Promise<{
  identity: IssueSourcePerson;
  bootstrapHash: string | null;
  assignmentHash: string | null;
  mcp: string | null;
}> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const attempt = readLoginBrowser(request);
  if (state === null || attempt === null || !/^[A-Za-z0-9_-]{43}$/.test(state))
    throw new Error("The Linear sign-in request is invalid or expired.");
  const { browser, browserHash, mcp } = attempt;
  const stateHash = workspaceTokenHash(state);
  const pending = await store.run((q) =>
    consumeWorkspaceOAuthRequestSteps(q, stateHash, browserHash, options.now),
  );
  if (pending === null) throw new Error("The Linear sign-in request is invalid or expired.");
  const { state: _state, ...query } = Object.fromEntries(url.searchParams);
  return {
    identity: await options.signIn.callback({
      query,
      callbackUrl: options.origin + CALLBACK,
      codeVerifier: pkceVerifier(browser, state),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    }),
    bootstrapHash: pending.bootstrapHash,
    mcp,
    assignmentHash: pending.assignmentHash ?? null,
  };
}

function pkceVerifier(browser: string, state: string): string {
  return createHmac("sha256", browser).update(state).digest("base64url");
}
