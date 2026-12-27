import type {
  LinearAccessReads,
  LinearLedger,
  LinearMembershipReads,
  FetchLike,
  LinearAuth,
} from "../../packages/plugin-linear/src/linear";
import {
  createLinearAccessReads,
  callerClient,
  createLinearClient,
  defaultCallerClient,
  createLinearProjectIssues,
  createLinearMembershipReads,
} from "./engine";
import type { LinearClientRead } from "./env";

export type LinearConnection = {
  memberships: LinearMembershipReads;
  access: LinearAccessReads;
  hootIssues: ReturnType<typeof createLinearProjectIssues>;
};

// Why: Sign-in, members, team checks, Hoot and finding issues need the Linear app connection without the old event path, and they read it before issue sources start.
export async function openLinearConnection(options: {
  auth: LinearAuth;
  client: LinearClientRead;
  fetch?: FetchLike;
  ledger?: LinearLedger;
}): Promise<LinearConnection | null> {
  const { auth } = options;
  if (!(await auth.hasToken())) return null;
  const client = createLinearClient({
    auth,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.ledger ? { ledger: options.ledger } : {}),
  });
  return {
    memberships: createLinearMembershipReads(callerClient(client, "auth")),
    access: createLinearAccessReads(
      callerClient(client, "task-access"),
      async () => (await options.client()).clientId,
    ),
    hootIssues: createLinearProjectIssues(defaultCallerClient(client, "hoot")),
  };
}
