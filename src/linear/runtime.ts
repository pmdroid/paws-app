import { type Db } from "../db";
import type { TrackerAdapter } from "./adapter";
import { createLinearFileTransfer, type LinearFileTransfer } from "./files";
import { callerClient, createLinearClient, defaultCallerClient } from "./graphql";
import { createLinearLedger, type LinearSharedBudget, type LinearUsage } from "./budget";
import {
  createLinearAuth,
  readLinearEnv,
  type EnvSource,
  type FetchLike,
  type LinearAuth,
  type LinearClientRead,
} from "./oauth";
import { createLinearTracker } from "./tracker";
import { createLinearAccessReads, type LinearAccessReads } from "./access";
import { createLinearIssueLifecycle, type LinearIssueLifecycle } from "./issue-lifecycle";
import type { IssueStartReads } from "./issue-start";
import { createLinearMembershipReads, type LinearMembershipReads } from "./membership";
import { createLinearIssueDelegation } from "./issue-delegation";
export type OpenLinear = {
  issueDelegation: ReturnType<typeof createLinearIssueDelegation> | null;
  memberships: LinearMembershipReads | null;
  tracker: TrackerAdapter | null;
  files: LinearFileTransfer | null;
  access: LinearAccessReads | null;
  issueLifecycle: LinearIssueLifecycle | null;
  usage(): Promise<LinearUsage>;
};

export async function openLinear(options: {
  db: Db;
  secretsDir: string;
  env: EnvSource;
  isAuthorized?: () => Promise<boolean>;
  onReconnect?: (error: Error) => void;
  countItemRequest?: (itemId: string, caller: string) => void | Promise<void>;
  budget?: LinearSharedBudget;
  fetch?: FetchLike;
  client?: LinearClientRead;
  /* Security: Swaps in the Linear install's token once the old credential moved there. */
  wrapAuth?: (auth: LinearAuth) => LinearAuth;
}): Promise<OpenLinear> {
  const settings = readLinearEnv(options.env);
  const accessAllowed = options.isAuthorized ?? (async () => true);
  const created = await createLinearAuth({
    db: options.db,
    secretsDir: options.secretsDir,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    ...(options.client ? { client: options.client } : {}),
    bootstrapAccessToken: settings.accessToken,
    bootstrapRefreshToken: settings.refreshToken,
    isAuthorized: accessAllowed,
    onReconnect: options.onReconnect,
    fetch: options.fetch,
  });
  const auth = options.wrapAuth?.(created) ?? created;
  const ledger = createLinearLedger({
    countItem: options.countItemRequest,
    shared: options.budget,
  });
  const client = (await auth.hasToken())
    ? createLinearClient({ auth, fetch: options.fetch, ledger })
    : null;
  const starts: IssueStartReads = new Map();
  const tracker = client === null ? null : createLinearTracker(client, starts);
  const files =
    client === null
      ? null
      : createLinearFileTransfer({
          client: defaultCallerClient(client, "file-transfer"),
          auth,
          fetch: options.fetch,
          maxBytes: 50 * 1024 * 1024,
        });
  return {
    issueDelegation:
      client === null ? null : createLinearIssueDelegation(callerClient(client, "auth")),
    memberships: client === null ? null : createLinearMembershipReads(callerClient(client, "auth")),
    tracker,
    files,
    access:
      client === null
        ? null
        : createLinearAccessReads(
            callerClient(client, "task-access"),
            options.client ? async () => (await options.client!()).clientId : settings.clientId,
          ),
    issueLifecycle: client === null ? null : createLinearIssueLifecycle(client, starts),
    usage: async () => ledger.usage(),
  };
}
