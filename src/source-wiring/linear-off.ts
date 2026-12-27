import type { IssueSourceMembers } from "../plugins";

const LINEAR_SIGN_IN_PATH = "/auth/linear";
const LINEAR_PACKAGE = "@pmdroid/paws-plugin-linear";

const off = () => Promise.reject(new Error("Paws runs without Linear right now."));

/* Security: Every membership read fails, so a session lasts only until its next membership check. */
export const linearOffMembers: IssueSourceMembers = { installation: off, member: off };

export function linearOutageAlert(
  publicUrl: string | null,
  since: number,
): { id: string; severity: "critical"; title: string; detail: string; since: number } {
  return {
    id: "linear_outage:reconnect",
    severity: "critical",
    title: "Linear needs reconnecting",
    detail: `Nobody new can sign in, and issues in Linear don't reach Paws. A Linear workspace admin reconnects it at ${new URL(LINEAR_SIGN_IN_PATH, publicUrl ?? "http://localhost").href}.`,
    since,
  };
}

export function linearMissingAlert(since: number): ReturnType<typeof linearOutageAlert> {
  return {
    id: "linear_outage:missing",
    severity: "critical",
    title: "The Linear plugin is missing",
    detail: `Nobody new can sign in, and issues in Linear don't reach Paws. An admin installs ${LINEAR_PACKAGE} under Workspace › Plugins and restarts Paws. If it is already there, that page says what is wrong with it.`,
    since,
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
