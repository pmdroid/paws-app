import { JiraError, object, text, type JiraFetch } from "./client";

export type JiraSignInClient = { clientId: string; clientSecret: string };

/* Security: The scope reads only the profile of the person who signs in, never Jira itself. */
export function jiraSignInUrl(
  clientId: string,
  request: { state: string; callbackUrl: string },
): string {
  const url = new URL("https://auth.atlassian.com/authorize");
  url.search = new URLSearchParams({
    audience: "api.atlassian.com",
    client_id: clientId,
    scope: "read:me",
    redirect_uri: request.callbackUrl,
    state: request.state,
    response_type: "code",
    prompt: "consent",
  }).toString();
  return url.toString();
}

/* Security: Reads the account ID once and drops the token. No error names the code or the token. */
export async function jiraSignedInAccount(
  client: JiraSignInClient,
  request: { code: string; callbackUrl: string },
  options: { fetch?: JiraFetch; timeoutMs: number },
): Promise<string> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  const http = options.fetch ?? globalThis.fetch;
  async function read(url: string, init: RequestInit) {
    let response: Response;
    try {
      response = await http(url, { ...init, signal, redirect: "error" });
    } catch {
      throw new JiraError("unreachable", "Paws could not reach Atlassian.");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new JiraError("unauthorized", "Atlassian refused the sign-in.", response.status);
    }
    return object(await response.json().catch(() => null));
  }
  const token = text(
    (
      await read("https://auth.atlassian.com/oauth/token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: client.clientId,
          client_secret: client.clientSecret,
          code: request.code,
          redirect_uri: request.callbackUrl,
        }),
      })
    )?.access_token,
  );
  if (token === null) throw new JiraError("invalid_response", "Atlassian sent no token.");
  const me = await read("https://api.atlassian.com/me", {
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
  });
  const id = text(me?.account_id);
  if (id === null || (me?.account_type !== undefined && me.account_type !== "atlassian"))
    throw new JiraError("invalid_response", "Sign in with a person's Atlassian account.");
  return id;
}
