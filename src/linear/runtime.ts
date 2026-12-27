import type {
  TrackerAdapter,
  LinearFileTransfer,
  LinearSharedBudget,
  LinearUsage,
  FetchLike,
  LinearAuth,
  LinearAccessReads,
  LinearIssueLifecycle,
  IssueStartReads,
  LinearMembershipReads,
} from "../../packages/plugin-linear/src/linear";
import {
  createLinearFileTransfer,
  callerClient,
  createLinearClient,
  defaultCallerClient,
  createLinearLedger,
  createLinearTracker,
  createLinearAccessReads,
  createLinearIssueLifecycle,
  createLinearMembershipReads,
  createLinearIssueDelegation,
} from "./engine";
import type { LinearClientRead } from "./env";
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
  auth: LinearAuth;
  countItemRequest?: (itemId: string, caller: string) => void | Promise<void>;
  budget?: LinearSharedBudget;
  fetch?: FetchLike;
  client: LinearClientRead;
}): Promise<OpenLinear> {
  const { auth } = options;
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
            async () => (await options.client()).clientId,
          ),
    issueLifecycle: client === null ? null : createLinearIssueLifecycle(client, starts),
    usage: async () => ledger.usage(),
  };
}
