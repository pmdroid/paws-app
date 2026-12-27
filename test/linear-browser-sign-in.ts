import "./linear-engine";
import { createLinearBrowserSignIn } from "../src/linear";
import type { WorkspaceAccessOptions } from "../src/workspace";

/* Why: Answers the Linear sign-in through the test's own fetch, as `src/index.ts` wires it. */
export function withLinearSignIn<T extends Pick<WorkspaceAccessOptions, "clientId" | "fetch">>(
  options: T,
) {
  const { clientId, fetch } = options;
  return {
    ...options,
    signIn: createLinearBrowserSignIn({
      clientId: async () => (typeof clientId === "string" ? clientId : clientId()),
      ...(fetch ? { fetch } : {}),
    }),
  };
}
