import type { IssueSourceMembers } from "../plugins";

/* Invariant: What stops Linear while the workspace stays open: `unreadable`, the saved sign-in can't be decrypted, or `reconnect`, Linear refused it or removed the app. */
export type LinearOutage = "unreadable" | "reconnect";

export const LINEAR_UNREADABLE =
  "Paws can't read its saved Linear sign-in, so it runs without Linear. Restore the key it was saved with (PAWS_SECRET_KEY, or the key files in the Paws home's secrets folder), then restart Paws.";

const LINEAR_SIGN_IN_PATH = "/auth/linear";

const off = () => Promise.reject(new Error("Paws runs without Linear right now."));

/* Security: Every membership read fails, so a session lasts only until its next membership check. */
export const linearOffMembers: IssueSourceMembers = { installation: off, member: off };

export function linearOutageAlert(
  outage: LinearOutage,
  input: { publicUrl: string | null; since: number },
): { id: string; severity: "critical"; title: string; detail: string; since: number } {
  return {
    id: `linear_outage:${outage}`,
    severity: "critical",
    title: outage === "unreadable" ? "Linear is off" : "Linear needs reconnecting",
    detail:
      outage === "unreadable"
        ? LINEAR_UNREADABLE
        : `Nobody new can sign in, and issues in Linear don't reach Paws. A workspace admin reconnects it at ${new URL(LINEAR_SIGN_IN_PATH, input.publicUrl ?? "http://localhost").href}.`,
    since: input.since,
  };
}

/* Security: While Linear needs reconnecting, someone who is signed in keeps the dashboard and everyone else gets the reconnect page. When Linear removed the app, only admins do. A membership that can't be checked counts as not signed in. */
export async function opensWithoutLinear(
  request: Request,
  input: {
    authenticate:
      | ((request: Request) => Promise<{ principal: { role: string } } | null>)
      | undefined;
    adminsOnly: boolean;
  },
): Promise<boolean> {
  const { pathname } = new URL(request.url);
  if (pathname === LINEAR_SIGN_IN_PATH || pathname.startsWith(`${LINEAR_SIGN_IN_PATH}/`))
    return false;
  const signedIn = await input.authenticate?.(request).catch(() => null);
  return signedIn != null && (!input.adminsOnly || signedIn.principal.role === "admin");
}
