import { LOCAL_WORKSPACE_COOKIE } from "../src/workspace";

export type LocalServer = { port?: number };

export const localEnv = (home: string): Record<string, string> => ({
  PAWS_HOME: home,
  PAWS_HOST: "127.0.0.1",
  PAWS_PORT: "0",
  PAWS_SIGN_IN: "local",
  PATH: process.env.PATH ?? "",
});

/* Why: What the browser adds to a request of the dashboard's own page. A local Paws answers only those. */
export const ownPage = (origin: string) => ({ origin, "sec-fetch-site": "same-origin" });

/* Why: Opens a local Paws the way a browser does: the session route signs the owner in, and later requests carry that cookie. */
export async function openLocalPaws(server: LocalServer) {
  const origin = `http://127.0.0.1:${server.port}`;
  const opened = await fetch(`${origin}/api/auth/session`, { headers: ownPage(origin) });
  if (opened.status !== 200) throw new Error(`The local sign-in answered ${opened.status}.`);
  const cookie = opened.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${LOCAL_WORKSPACE_COOKIE}=`))!
    .split(";")[0]!;
  const session = (await opened.json()) as {
    mode: string;
    signIn: string | null;
    role: string;
    userId: string;
    workspaceId: string;
    csrfToken: string;
    user: { name: string; email: string };
    setup: { repositories: number; complete: boolean };
  };
  const request = (path: string, init: RequestInit = {}) =>
    fetch(origin + path, {
      ...init,
      headers: {
        cookie,
        "sec-fetch-site": "same-origin",
        ...(init.method && init.method !== "GET"
          ? { origin, "x-paws-csrf": session.csrfToken }
          : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  return { origin, cookie, session, request };
}
