import type { Db } from "../db";
import { createLinearAccessReads, type LinearAccessReads } from "./access";
import type { LinearLedger } from "./budget";
import { createFindingIssueAdapter, type FindingIssueAdapter } from "./finding-group-issues";
import { createLinearFindingIssueMethods } from "./finding-issues";
import { callerClient, createLinearClient, defaultCallerClient } from "./graphql";
import { createLinearProjectIssues } from "./project-issues";
import { createLinearMembershipReads, type LinearMembershipReads } from "./membership";
import {
  createLinearAuth,
  readLinearEnv,
  type EnvSource,
  type FetchLike,
  type LinearAuth,
  type LinearClientRead,
} from "./oauth";

export type LinearConnection = {
  memberships: LinearMembershipReads;
  access: LinearAccessReads;
  hootIssues: ReturnType<typeof createLinearProjectIssues>;
  findingIssues: FindingIssueAdapter;
  fileFindingIssue: ReturnType<typeof createLinearFindingIssueMethods>["fileFindingIssue"];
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
    findingIssues: createFindingIssueAdapter(defaultCallerClient(client, "finding-groups")),
    fileFindingIssue: createLinearFindingIssueMethods(defaultCallerClient(client, "finding-issue"))
      .fileFindingIssue,
  };
}
