import { auditWorkspaceAccessSteps, type Db } from "../db";
import type { RequestedWorkspaceSession } from "../workspace";
import type { ServerCodeHost } from "./code-host-webhook";

const denials = {
  reauth_required: "Sign in again to connect the code host.",
  admin_required: "Ask a workspace admin to connect the code host.",
};

/* Security: The plugin answers a signed-in administrator on Paws' own address, and nobody else. */
export async function connectCodeHost(
  request: Request,
  store: Db,
  origin: string,
  signedIn: RequestedWorkspaceSession | null,
  codeHost: ServerCodeHost | undefined,
): Promise<Response> {
  const { origin: requested, pathname } = new URL(request.url);
  const role = signedIn?.principal.role;
  if (role !== "admin" || requested !== origin) {
    const code = role === "admin" ? "reauth_required" : "admin_required";
    await store.run((q) =>
      auditWorkspaceAccessSteps(q, {
        workspaceId: signedIn?.principal.workspaceId ?? null,
        userId: signedIn?.principal.userId ?? null,
        action: "access.denied",
        subject: pathname,
        now: Date.now(),
      }),
    );
    return Response.json({ code, error: denials[code] }, { status: 403 });
  }
  const { workspaceId, userId } = signedIn!.principal;
  const answer = await codeHost?.plugin.connect(codeHost.context, request, { workspaceId, userId });
  return answer ?? Response.json({ error: "Paws has no code host to connect." }, { status: 404 });
}
