import type { Db } from "../db";
import type {
  LinearAccessReads,
  LinearLedger,
  LinearMembershipReads,
  EnvSource,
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
import { createLinearAuth, readLinearEnv, type LinearClientRead } from "./token";

export type LinearConnection = {
  memberships: LinearMembershipReads;
  access: LinearAccessReads;
  hootIssues: ReturnType<typeof createLinearProjectIssues>;
};

// Why: Sign-in, members, team checks, Hoot and finding issues need the Linear app connection without the old event path, and they read it before issue sources start.
export async function openLinearConnection(options: {
  db: Db;
  secretsDir: string;
  env: EnvSource;
  client?: LinearClientRead;
  isAuthorized?: () => Promise<boolean>;
  onReconnect?: (error: Error) => void;
  fetch?: FetchLike;
  ledger?: LinearLedger;
  /* Security: Swaps in the Linear install's token once the old credential moved there. */
  wrapAuth?: (auth: LinearAuth) => LinearAuth;
}): Promise<LinearConnection | null> {
  const settings = readLinearEnv(options.env);
  const created = await createLinearAuth({
    db: options.db,
    secretsDir: options.secretsDir,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    ...(options.client ? { client: options.client } : {}),
    ...(options.isAuthorized ? { isAuthorized: options.isAuthorized } : {}),
    ...(options.onReconnect ? { onReconnect: options.onReconnect } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const auth = options.wrapAuth?.(created) ?? created;
  if (!(await auth.hasToken())) return null;
  const client = createLinearClient({
    auth,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.ledger ? { ledger: options.ledger } : {}),
  });
  const read = options.client;
  return {
    memberships: createLinearMembershipReads(callerClient(client, "auth")),
    access: createLinearAccessReads(
      callerClient(client, "task-access"),
      read ? async () => (await read()).clientId : settings.clientId,
    ),
    hootIssues: createLinearProjectIssues(defaultCallerClient(client, "hoot")),
  };
}
