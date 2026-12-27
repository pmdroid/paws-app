import { createHash } from "node:crypto";
import type {
  IssueSourcePerson,
  IssueSourceSignIn,
  IssueSourceSignInCallback,
} from "../../../../src/plugins/api";
import type { FetchLike } from "./oauth";
import { isRecord } from "./read";

/* Security: Reads who the person is with their own token, then drops that token. */
export function createLinearBrowserSignIn(options: {
  clientId: () => Promise<string>;
  fetch?: FetchLike;
}): Pick<IssueSourceSignIn, "start" | "callback"> {
  return {
    async start({ callbackUrl, state, codeVerifier }) {
      const target = new URL("https://linear.app/oauth/authorize");
      target.search = new URLSearchParams({
        client_id: await options.clientId(),
        redirect_uri: callbackUrl,
        response_type: "code",
        actor: "user",
        scope: "read",
        state,
        code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return { kind: "redirect", url: target.href };
    },
    callback: async (request) =>
      readPerson(request, await options.clientId(), options.fetch ?? fetch),
  };
}

async function readPerson(
  { query, callbackUrl, codeVerifier, signal }: IssueSourceSignInCallback,
  clientId: string,
  fetchImpl: FetchLike,
): Promise<IssueSourcePerson> {
  const code = query["code"];
  if (query["error"] !== undefined || !code || code.length > 4096)
    throw new Error("Linear sign-in was not completed.");
  const exchange = await fetchImpl("https://api.linear.app/oauth/token", {
    method: "POST",
    signal,
    redirect: "error",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: callbackUrl,
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
    }),
  });
  const token: unknown = await exchange.json();
  if (
    !exchange.ok ||
    !isRecord(token) ||
    typeof token["access_token"] !== "string" ||
    token["access_token"] === "" ||
    /\s/.test(token["access_token"])
  )
    throw new Error("Linear sign-in could not be verified.");
  const response = await fetchImpl("https://api.linear.app/graphql", {
    method: "POST",
    signal,
    redirect: "error",
    headers: {
      authorization: `Bearer ${token["access_token"]}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query:
        "query PawsBrowserIdentity { viewer { id name email app admin active guest organization { id name } } }",
    }),
  });
  const body: unknown = await response.json();
  if (
    !response.ok ||
    !isRecord(body) ||
    body["errors"] !== undefined ||
    !isRecord(body["data"]) ||
    !isRecord(body["data"]["viewer"])
  )
    throw new Error("Linear sign-in could not be verified.");
  const viewer = body["data"]["viewer"];
  const organization = viewer["organization"];
  if (viewer["app"] !== false || !isRecord(organization))
    throw new Error("A Linear user account is required.");
  return {
    userId: text(viewer, "id"),
    name: text(viewer, "name"),
    email: text(viewer, "email"),
    admin: viewer["admin"] === true,
    active: viewer["active"] === true,
    guest: viewer["guest"] !== false,
    organizationId: text(organization, "id"),
    organizationName: text(organization, "name"),
  };
}

function text(value: Record<string, unknown>, key: string): string {
  const result = value[key];
  if (typeof result !== "string" || result.trim() === "" || result.length > 1024)
    throw new Error("Linear returned incomplete user identity.");
  return result;
}
