import { handleStatusRequest } from "../dashboard";
import { isDashboardPage } from "../dashboard-links";

const LINEAR_MISSING =
  "People sign in to this Paws with Linear, but it has no working Linear plugin.";
export const LINEAR_MISSING_START = `${LINEAR_MISSING} Install it with "paws plugin install <file>", or set PAWS_SIGN_IN=github, then start Paws again. If it is already installed, the lines above say why it isn't running.`;

/* Security: What people who aren't signed in get while this Paws has no Linear plugin. It opens nothing. */
export async function linearMissingPage(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/auth/session")
    return Response.json(
      { error: LINEAR_MISSING, linearMissing: true },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  const page = isDashboardPage(pathname) ? await handleStatusRequest(request, {}) : null;
  return page ?? Response.json({ error: LINEAR_MISSING }, { status: 503 });
}
