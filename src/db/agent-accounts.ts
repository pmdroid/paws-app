import {
  lockWorkspacePluginSwitchesSteps,
  workspacePluginOffSteps,
} from "./workspace-plugin-switches";
import { agentIdProblem, requireAgentId } from "./agent-id";
import { signOutAgentAccountSteps } from "./agent-account-overview";
import { runnerPayerSteps } from "./work-payer";
import {
  agentCredentialCiphertextSteps,
  agentCredentialSecretJoin,
} from "./agent-account-credentials";
import { readAgentAuthSteps } from "./agent-auth";
import { enqueueRunnerSetupChecksSteps } from "./runner-setup-hold";
import { ensureRunnerAgentPolicySteps } from "./runners";
import { notVmHostEnrollmentWhere } from "./vm-hosts";
import {
  aliasedTable,
  type AnyColumn,
  type SQL,
  and,
  asc,
  count,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  max,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import {
  legacyAgent,
  RUNNER_ACCOUNT_PROTOCOL,
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  RUNNER_OPENCODE_MEMORY_PROTOCOL,
  RunnerAccountCapabilitySchema,
  runnerAccountAgentUnsupported,
  type RunnerAccountCapability,
  type RunnerCodingAgent,
  type RunnerCommand,
} from "../runner-protocol";
import { type Q, type Db, type Steps } from "./db";
import { runnerAgentCurrentVersionSteps, runnerAgentLabel } from "./runner-agents";
import { jsonText } from "./json-text";
import { TEARDOWN_UNRESOLVED } from "./runner-capacity";
import { runnerLeaseCutoff } from "./runner-lease";
import { SUPPORTED_AGENTS, ulid } from "../core";

/* Why: Paws once saved a key per agent under this method. Nothing uses such a key any more. */
export const OLD_KEY_METHOD = "api-key";

export type AgentAccount = {
  id: string;
  workspaceId: string;
  ownerUserId: string | null;
  agent: string;
  label: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  removedAt: number | null;
};

export type AgentAccountBinding = {
  id: string;
  workspaceId: string;
  accountId: string;
  agent: string;
  runnerId: string;
  quotaScope: "account" | "unknown";
  createdAt: number;
  removedAt: number | null;
};

type CommandAccount = {
  commandId: string;
  workspaceId: string;
  runnerId: string;
  agent: RunnerCodingAgent;
  accountId: string;
  bindingId: string;
  named: boolean;
  recordedAt: number;
};

type AgentAccountErrorCode =
  | "not-your-account"
  | "not-your-runner"
  | "not_found"
  | "foreign_workspace"
  | "duplicate"
  | "invalid"
  | "removed"
  | "disabled"
  | "binding_mismatch"
  | "runner_unsupported";

export class AgentAccountError extends Error {
  override readonly name = "AgentAccountError";
  constructor(
    readonly code: AgentAccountErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const accountColumns = (q: Q) => {
  const a = q.t.agentAccount;
  return {
    id: a.id,
    workspaceId: a.workspaceId,
    ownerUserId: a.ownerUserId,
    agent: a.agent,
    label: a.label,
    enabled: a.enabled,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    removedAt: a.removedAt,
  };
};
const account = (
  row: Pick<Q["t"]["agentAccount"]["$inferSelect"], keyof ReturnType<typeof accountColumns>>,
): AgentAccount => ({
  ...row,
  enabled: row.enabled === 1,
});
const binding = (row: Q["t"]["agentAccountBinding"]["$inferSelect"]): AgentAccountBinding => ({
  ...row,
  quotaScope: row.quotaScope as AgentAccountBinding["quotaScope"],
});

const added = (q: Q, id: AnyColumn) => asc(id);

function* accountRowSteps(q: Q, id: string) {
  const { agentAccount } = q.t;
  const row = yield* q.one(
    q.orm.select(accountColumns(q)).from(agentAccount).where(eq(agentAccount.id, id)),
  );
  return row ? account(row) : null;
}

function* bindingRowSteps(q: Q, id: string) {
  const { agentAccountBinding } = q.t;
  const row = yield* q.one(
    q.orm.select().from(agentAccountBinding).where(eq(agentAccountBinding.id, id)),
  );
  return row ? binding(row) : null;
}

function* runnerWorkspaceSteps(q: Q, runnerId: string) {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: runner.workspaceId,
        ownerUserId: runner.ownerUserId,
        revokedAt: runner.revokedAt,
      })
      .from(runner)
      .where(eq(runner.id, runnerId)),
  );
  if (!row) throw new AgentAccountError("not_found", "Runner is unavailable");
  return row;
}

export function* getAgentAccountSteps(q: Q, workspaceId: string, id: string) {
  const row = yield* accountRowSteps(q, id);
  if (!row) throw new AgentAccountError("not_found", "Agent account is unavailable");
  if (row.workspaceId !== workspaceId)
    throw new AgentAccountError("foreign_workspace", "Agent account belongs to another workspace");
  return row;
}

export function* getAgentBindingSteps(q: Q, workspaceId: string, id: string) {
  const row = yield* bindingRowSteps(q, id);
  if (!row) throw new AgentAccountError("not_found", "Agent account binding is unavailable");
  if (row.workspaceId !== workspaceId)
    throw new AgentAccountError(
      "foreign_workspace",
      "Agent account binding belongs to another workspace",
    );
  return row;
}

export function* listAgentAccountsSteps(q: Q, workspaceId: string) {
  const { agentAccount: a } = q.t;
  const rows = yield* q.all(
    q.orm
      .select(accountColumns(q))
      .from(a)
      .where(eq(a.workspaceId, workspaceId))
      .orderBy(asc(a.agent), asc(a.createdAt), added(q, a.id)),
  );
  return rows.map(account);
}

export function* listAgentBindingsSteps(q: Q, workspaceId: string, accountId?: string) {
  const { agentAccountBinding: b, agentAccount: a } = q.t;
  if (accountId !== undefined) yield* getAgentAccountSteps(q, workspaceId, accountId);
  const rows = yield* q.all(
    q.orm
      .select({ binding: b })
      .from(b)
      .innerJoin(a, eq(a.id, b.accountId))
      .where(
        and(
          eq(b.workspaceId, workspaceId),
          accountId === undefined ? undefined : eq(b.accountId, accountId),
        ),
      )
      .orderBy(asc(a.position), asc(b.accountId), asc(b.createdAt), added(q, b.id)),
  );
  return rows.map((row) => binding(row.binding));
}

export function* runnerAgentBindingsSteps(
  q: Q,
  input: { workspaceId: string; runnerId: string; agent: string },
) {
  const { agentAccountBinding: b, agentAccount: a } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        binding: b,
        ownerUserId: a.ownerUserId,
        auth: a.auth,
        signInMethod: a.signInMethod,
        routeRevision: a.routeRevision,
      })
      .from(b)
      .innerJoin(a, eq(a.id, b.accountId))
      .where(
        and(
          eq(b.workspaceId, input.workspaceId),
          eq(b.runnerId, input.runnerId),
          eq(b.agent, input.agent),
          isNull(b.removedAt),
        ),
      )
      .orderBy(asc(a.position), asc(b.accountId), asc(b.createdAt), added(q, b.id)),
  );
  return rows.map(({ binding: row, ...owner }) => ({
    binding: binding(row),
    agent: input.agent,
    ...owner,
  }));
}

export async function listAgentBindings(
  store: Db,
  workspaceId: string,
  accountId?: string,
): Promise<AgentAccountBinding[]> {
  return store.run((q) => listAgentBindingsSteps(q, workspaceId, accountId));
}

function parseLabel(value: string): string {
  const label = value.trim();
  if (
    label.length < 1 ||
    label.length > 80 ||
    [...label].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    throw new AgentAccountError("invalid", "Agent account label must be 1 to 80 characters");
  return label;
}

function* labelTakenSteps(
  q: Q,
  workspaceId: string,
  ownerUserId: string | null,
  agent: string,
  label: string,
  except: string | null,
) {
  const { agentAccount: a } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(a)
      .where(
        and(
          eq(a.workspaceId, workspaceId),
          ownerUserId === null ? isNull(a.ownerUserId) : eq(a.ownerUserId, ownerUserId),
          eq(a.agent, agent),
          sql`lower(${a.label})=lower(${label})`,
          isNull(a.removedAt),
          except === null ? undefined : ne(a.id, except),
        ),
      ),
  );
  if (row === undefined) return;
  const name = runnerAgentLabel(q, agent);
  throw new AgentAccountError(
    "duplicate",
    ownerUserId === null
      ? `The workspace already has a ${name} account with that name`
      : `You already have a ${name} account with that name`,
  );
}

export function* createAgentAccountSteps(
  q: Q,
  input: {
    workspaceId: string;
    ownerUserId: string;
    agent: string;
    label: string;
    now: number;
  },
) {
  const { agentAccount, workspace } = q.t;
  yield* lockWorkspacePluginSwitchesSteps(q, input.workspaceId);
  if (yield* workspacePluginOffSteps(q, input.workspaceId, "agent-provider:" + input.agent))
    throw new AgentAccountError("invalid", "This agent is off for this workspace.");
  const label = parseLabel(input.label);
  requireAgentId(q, input.agent);
  const found = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workspace)
      .where(eq(workspace.id, input.workspaceId)),
  );
  if (!found) throw new AgentAccountError("not_found", "Workspace is unavailable");
  yield* labelTakenSteps(q, input.workspaceId, input.ownerUserId, input.agent, label, null);
  const id = ulid(input.now);
  const last = yield* q.one(
    q.orm
      .select({ position: max(agentAccount.position) })
      .from(agentAccount)
      .where(
        and(eq(agentAccount.workspaceId, input.workspaceId), eq(agentAccount.agent, input.agent)),
      ),
  );
  yield* q.exec(
    q.orm.insert(agentAccount).values({
      id,
      workspaceId: input.workspaceId,
      ownerUserId: input.ownerUserId,
      agent: input.agent,
      label,
      enabled: 1,
      position: Number(last?.position ?? 0) + 1,
      createdAt: input.now,
      updatedAt: input.now,
    }),
  );
  return (yield* accountRowSteps(q, id))!;
}

export async function createAgentAccount(
  store: Db,
  input: {
    workspaceId: string;
    ownerUserId: string;
    agent: string;
    label: string;
    now: number;
  },
): Promise<AgentAccount> {
  return store.transaction((q) => createAgentAccountSteps(q, input));
}

export function* ownerHasAgentAccountSteps(
  q: Q,
  input: { workspaceId: string; ownerUserId: string; agent: string },
) {
  const { agentAccount: a, workspace } = q.t;
  yield* q.all(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.id, input.workspaceId))
      .for("update"),
  );
  const found = yield* q.one(
    q.orm
      .select({ id: a.id })
      .from(a)
      .where(
        and(
          eq(a.workspaceId, input.workspaceId),
          eq(a.ownerUserId, input.ownerUserId),
          eq(a.agent, input.agent),
          sql`${a.auth} IS DISTINCT FROM 'api_key'`,
          isNull(a.removedAt),
        ),
      ),
  );
  return found !== undefined;
}

export function* duplicateAgentAccountsSteps(q: Q) {
  const { agentAccount: a } = q.t;
  const keyProvider = sql<
    string | null
  >`CASE WHEN ${a.auth} = 'api_key' THEN ${a.signInMethod} END`;
  return yield* q.all(
    q.orm
      .select({
        workspaceId: a.workspaceId,
        ownerUserId: a.ownerUserId,
        agent: a.agent,
        // Invariant: One key per provider is saved beside the agent's own sign-in.
        provider: keyProvider,
        count: count(),
      })
      .from(a)
      .where(
        and(
          isNotNull(a.ownerUserId),
          isNull(a.removedAt),
          sql`(${a.auth}, ${a.signInMethod}) IS DISTINCT FROM ('api_key', ${OLD_KEY_METHOD}::text)`,
        ),
      )
      .groupBy(a.workspaceId, a.ownerUserId, a.agent, keyProvider)
      .having(gt(count(), 1)),
  );
}

function* liveAccountSteps(q: Q, workspaceId: string, id: string) {
  const row = yield* getAgentAccountSteps(q, workspaceId, id);
  if (row.removedAt !== null) throw new AgentAccountError("removed", "Agent account was removed");
  return row;
}

export function* renameAgentAccountSteps(
  q: Q,
  input: { workspaceId: string; accountId: string; label: string; now: number },
) {
  const { agentAccount } = q.t;
  const label = parseLabel(input.label);
  const row = yield* liveAccountSteps(q, input.workspaceId, input.accountId);
  yield* labelTakenSteps(q, row.workspaceId, row.ownerUserId, row.agent, label, row.id);
  yield* q.exec(
    q.orm
      .update(agentAccount)
      .set({ label, updatedAt: input.now })
      .where(eq(agentAccount.id, row.id)),
  );
  return (yield* accountRowSteps(q, row.id))!;
}

export async function renameAgentAccount(
  store: Db,
  input: { workspaceId: string; accountId: string; label: string; now: number },
): Promise<AgentAccount> {
  return store.transaction((q) => renameAgentAccountSteps(q, input));
}

export function* setAgentAccountEnabledSteps(
  q: Q,
  input: { workspaceId: string; accountId: string; enabled: boolean; now: number },
) {
  const { agentAccount, agentAccountCredential: c, secret: s } = q.t;
  const row = yield* liveAccountSteps(q, input.workspaceId, input.accountId);
  if (input.enabled) requireAgentId(q, row.agent);
  yield* q.exec(
    q.orm
      .update(agentAccount)
      .set({ enabled: input.enabled ? 1 : 0, updatedAt: input.now })
      .where(eq(agentAccount.id, row.id)),
  );
  if (input.enabled && !row.enabled) {
    const signedIn = yield* q.one(
      q.orm
        .select({ accountId: c.accountId })
        .from(c)
        .leftJoin(s, eq(s.name, sql`'agent-account-' || ${c.accountId}`))
        .where(
          and(
            eq(c.accountId, row.id),
            or(and(isNotNull(s.ciphertext), ne(s.ciphertext, "")), ne(c.ciphertext, "")),
          ),
        ),
    );
    if (signedIn) yield* bindToOwnerRunnersSteps(q, row.id, input.now);
    for (const accountBinding of yield* listAgentBindingsSteps(q, input.workspaceId, row.id))
      if (accountBinding.removedAt === null)
        yield* enqueueRunnerSetupChecksSteps(q, input.now, { runnerId: accountBinding.runnerId });
  }
  return (yield* accountRowSteps(q, row.id))!;
}

export async function setAgentAccountEnabled(
  store: Db,
  input: { workspaceId: string; accountId: string; enabled: boolean; now: number },
): Promise<AgentAccount> {
  return store.transaction((q) => setAgentAccountEnabledSteps(q, input));
}

export function* setAgentAccountConcurrencySteps(
  q: Q,
  input: { workspaceId: string; accountId: string; concurrency: number | null; now: number },
) {
  const { agentAccount } = q.t;
  if (
    input.concurrency !== null &&
    (!Number.isSafeInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 64)
  )
    throw new AgentAccountError("invalid", "Agent account concurrency must be 1 to 64");
  const row = yield* liveAccountSteps(q, input.workspaceId, input.accountId);
  yield* q.exec(
    q.orm
      .update(agentAccount)
      .set({ concurrency: input.concurrency, updatedAt: input.now })
      .where(eq(agentAccount.id, row.id)),
  );
  return input.concurrency;
}

export async function setAgentAccountConcurrency(
  store: Db,
  input: { workspaceId: string; accountId: string; concurrency: number | null; now: number },
): Promise<number | null> {
  return store.transaction((q) => setAgentAccountConcurrencySteps(q, input));
}

export function* removeAgentAccountSteps(
  q: Q,
  input: { workspaceId: string; accountId: string; now: number },
) {
  const { agentAccount, agentAccountBinding } = q.t;
  const row = yield* liveAccountSteps(q, input.workspaceId, input.accountId);
  yield* signOutAgentAccountSteps(q, input);
  yield* q.exec(
    q.orm
      .update(agentAccount)
      .set({ enabled: 0, removedAt: input.now, updatedAt: input.now })
      .where(eq(agentAccount.id, row.id)),
  );
  yield* q.exec(
    q.orm
      .update(agentAccountBinding)
      .set({ removedAt: input.now })
      .where(and(eq(agentAccountBinding.accountId, row.id), isNull(agentAccountBinding.removedAt))),
  );
  return (yield* accountRowSteps(q, row.id))!;
}

export async function removeAgentAccount(
  store: Db,
  input: { workspaceId: string; accountId: string; now: number },
): Promise<AgentAccount> {
  return store.transaction((q) => removeAgentAccountSteps(q, input));
}

export function* bindAgentAccountSteps(
  q: Q,
  input: {
    workspaceId: string;
    // Invariant: Null only for a workspace key, which has no owner.
    userId: string | null;
    accountId: string;
    runnerId: string;
    now: number;
  },
) {
  const { agentAccountBinding: b } = q.t;
  const row = yield* liveAccountSteps(q, input.workspaceId, input.accountId);
  requireAgentId(q, row.agent);
  if (row.ownerUserId !== input.userId)
    throw new AgentAccountError("not-your-account", "Agent account belongs to another member");
  const runner = yield* runnerWorkspaceSteps(q, input.runnerId);
  if (runner.workspaceId !== input.workspaceId)
    throw new AgentAccountError("foreign_workspace", "Runner belongs to another workspace");
  // Security: A workspace key goes only to a VM that Paws made for work the workspace pays for.
  const allowed =
    row.ownerUserId === null
      ? (yield* runnerPayerSteps(q, input.runnerId)) === "workspace"
      : runner.ownerUserId === row.ownerUserId;
  if (!allowed) throw new AgentAccountError("not-your-runner", "Runner belongs to another member");
  if (runner.revokedAt !== null) throw new AgentAccountError("removed", "Runner was revoked");
  const bound = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(b)
      .where(and(eq(b.runnerId, input.runnerId), eq(b.accountId, row.id), isNull(b.removedAt))),
  );
  if (bound)
    throw new AgentAccountError("duplicate", "This runner already has a binding for the account");
  const id = ulid(input.now);
  yield* q.exec(
    q.orm.insert(b).values({
      id,
      workspaceId: row.workspaceId,
      accountId: row.id,
      agent: row.agent,
      runnerId: input.runnerId,
      quotaScope: "account",
      createdAt: input.now,
    }),
  );
  yield* ensureRunnerAgentPolicySteps(q, { runnerId: input.runnerId, agent: row.agent });
  yield* enqueueRunnerSetupChecksSteps(q, input.now, { runnerId: input.runnerId });
  return (yield* bindingRowSteps(q, id))!;
}

export function* lockOwnerAccountBindingsSteps(
  q: Q,
  owner: { workspaceId: string; ownerUserId: string | null },
) {
  const key = `agent-account-bindings:${owner.workspaceId}:${owner.ownerUserId}`;
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* bindToOwnerRunnersSteps(q: Q, accountId: string, now: number) {
  const { agentAccount: a, runner: r } = q.t;
  const owned = yield* q.one(
    q.orm
      .select({ workspaceId: a.workspaceId, ownerUserId: a.ownerUserId })
      .from(a)
      .where(and(eq(a.id, accountId), isNull(a.removedAt))),
  );
  if (!owned) return;
  yield* lockOwnerAccountBindingsSteps(q, owned);
  const runners = yield* q.all(
    q.orm
      .select({ id: r.id })
      .from(r)
      .where(
        and(
          eq(r.workspaceId, owned.workspaceId),
          owned.ownerUserId === null
            ? eq(r.isolation, "issue_vm")
            : eq(r.ownerUserId, owned.ownerUserId),
          eq(r.status, "active"),
          isNull(r.revokedAt),
          notVmHostEnrollmentWhere(q, r.id),
        ),
      )
      .orderBy(asc(r.id)),
  );
  const payer = owned.ownerUserId === null ? "workspace" : "member";
  for (const runner of runners) {
    if ((yield* runnerPayerSteps(q, runner.id)) !== payer) continue;
    if (yield* liveAccountBindingSteps(q, runner.id, accountId)) continue;
    yield* bindAgentAccountSteps(q, {
      workspaceId: owned.workspaceId,
      userId: owned.ownerUserId,
      accountId,
      runnerId: runner.id,
      now,
    });
  }
  yield* enqueueRunnerSetupChecksSteps(
    q,
    now,
    owned.ownerUserId === null ? undefined : { runnerId: null, ownerUserId: owned.ownerUserId },
  );
}

function signedInAccounts(
  q: Q,
  workspaceId: string,
  ownerFilter: SQL,
  agent?: string,
  unboundRunnerId?: string,
) {
  const {
    agentAccount: a,
    agentAccountBinding: b,
    agentAccountCredential: c,
    secret: s,
    setting,
  } = q.t;
  return q.orm
    .select({
      id: a.id,
      userId: a.ownerUserId,
      agent: a.agent,
      type: a.auth,
      signInMethod: a.signInMethod,
      position: a.position,
      concurrency: a.concurrency,
      label: a.label,
      version: c.version,
      auth: setting.value,
    })
    .from(a)
    .innerJoin(c, eq(c.accountId, a.id))
    .leftJoin(s, agentCredentialSecretJoin(q))
    .leftJoin(setting, eq(setting.key, sql`'agent-auth:' || ${a.id}`))
    .where(
      and(
        eq(a.workspaceId, workspaceId),
        ownerFilter,
        inArray(a.agent, [...SUPPORTED_AGENTS, ...(q.agentProviders?.()?.keys() ?? [])]),
        agent === undefined ? undefined : eq(a.agent, agent),
        eq(a.enabled, 1),
        isNull(a.removedAt),
        // Invariant: A key from before providers belongs to none, so it never counts as signed in.
        or(isNull(a.auth), ne(a.auth, "api_key"), ne(a.signInMethod, OLD_KEY_METHOD)),
        or(and(isNotNull(s.ciphertext), ne(s.ciphertext, "")), ne(c.ciphertext, "")),
        unboundRunnerId === undefined
          ? undefined
          : notExists(
              q.orm
                .select({ id: b.id })
                .from(b)
                .where(
                  and(eq(b.runnerId, unboundRunnerId), eq(b.accountId, a.id), isNull(b.removedAt)),
                ),
            ),
      ),
    );
}

function signInExpired({ auth, version }: { auth: string | null; version: number }) {
  const state = auth
    ? (JSON.parse(auth) as { health?: string; version?: number; retryAt?: number })
    : null;
  return (
    state?.health === "auth-expired" && state.version === version && state.retryAt === undefined
  );
}

export function* personalSignInsSteps(q: Q, workspaceId: string) {
  const rows = yield* q.all(
    signedInAccounts(q, workspaceId, isNotNull(q.t.agentAccount.ownerUserId)),
  );
  return rows.map((row) => ({
    userId: row.userId!,
    agent: row.agent,
    type: row.type,
    expired: signInExpired(row),
  }));
}

type AccountType = "subscription" | "api_key";

/* Invariant: A type listed for an agent is the only sign-in type that counts for it. */
export type AccountHolder = {
  workspaceId: string;
  ownerUserId: string | null;
  types: Partial<Record<string, AccountType>>;
  // Invariant: When true, only the workspace's own keys count, never a member's accounts.
  workspace: boolean;
};

/* Why: An account without a stored type was signed in before Paws recorded one, so it still counts. */
export function accountTypeAllowed(required: AccountType | undefined, type: AccountType | null) {
  return required === undefined || type === null || type === required;
}

/* Invariant: The key of the named provider pays, or without a name the agent's own sign-in. One never stands in for the other. */
export function accountServes(
  { auth, signInMethod }: { auth: AccountType | null; signInMethod: string | null },
  provider: string | undefined,
) {
  return provider === undefined
    ? auth !== "api_key"
    : auth === "api_key" && signInMethod === provider;
}

export type AgentUse = { agent: string; provider?: string };

export function* holderSignInsSteps(
  q: Q,
  holder: AccountHolder,
  agent?: string,
  unboundRunnerId?: string,
) {
  const owner = q.t.agentAccount.ownerUserId;
  if (holder.ownerUserId === null && !holder.workspace) return [];
  const rows = yield* q.all(
    signedInAccounts(
      q,
      holder.workspaceId,
      holder.ownerUserId === null ? isNull(owner) : eq(owner, holder.ownerUserId),
      agent,
      unboundRunnerId,
    ).orderBy(asc(q.t.agentAccount.id)),
  );
  return rows.filter((row) => accountTypeAllowed(holder.types[row.agent], row.type));
}

function* servingSignInsSteps(q: Q, owner: AccountHolder, { agent, provider }: AgentUse) {
  return (yield* holderSignInsSteps(q, owner, agent)).filter(({ type, signInMethod }) =>
    accountServes({ auth: type, signInMethod }, provider),
  );
}

export function* ownerHasSignedInAgentAccountSteps(q: Q, owner: AccountHolder, use: AgentUse) {
  return (yield* servingSignInsSteps(q, owner, use)).length > 0;
}

export function* ownerAgentSignInSteps(
  q: Q,
  owner: AccountHolder,
  use: AgentUse,
): Steps<{ signedIn: boolean; expiredLabel: string | null }> {
  const accounts = yield* servingSignInsSteps(q, owner, use);
  if (accounts.some((row) => !signInExpired(row))) return { signedIn: true, expiredLabel: null };
  return { signedIn: accounts.length > 0, expiredLabel: accounts[0]?.label ?? null };
}

export async function bindAgentAccount(
  store: Db,
  input: { workspaceId: string; userId: string; accountId: string; runnerId: string; now: number },
): Promise<AgentAccountBinding> {
  return store.transaction((q) => bindAgentAccountSteps(q, input));
}

export function* removeAgentBindingSteps(
  q: Q,
  input: { workspaceId: string; bindingId: string; now: number },
) {
  const { agentAccountBinding: b } = q.t;
  const row = yield* getAgentBindingSteps(q, input.workspaceId, input.bindingId);
  yield* q.exec(
    q.orm
      .update(b)
      .set({ removedAt: sql`COALESCE(${b.removedAt},${input.now})` })
      .where(eq(b.id, row.id)),
  );
  return (yield* bindingRowSteps(q, row.id))!;
}

export async function removeAgentBinding(
  store: Db,
  input: { workspaceId: string; bindingId: string; now: number },
): Promise<AgentAccountBinding> {
  return store.transaction((q) => removeAgentBindingSteps(q, input));
}

export function* recordRunnerAccountCapabilitySteps(
  q: Q,
  runnerId: string,
  capability: RunnerAccountCapability | undefined,
  at: number,
) {
  const { runnerAccountCapability: c } = q.t;
  if (!capability) {
    yield* q.exec(q.orm.delete(c).where(eq(c.runnerId, runnerId)));
    return;
  }
  const parsed = RunnerAccountCapabilitySchema.parse(capability);
  for (const entry of parsed.bindings) requireAgentId(q, entry.agent);
  const stored = yield* q.one(
    q.orm
      .select({ protocol: c.protocol, bindings: jsonText(c.bindings) })
      .from(c)
      .where(eq(c.runnerId, runnerId)),
  );
  if (
    stored?.protocol === parsed.protocol &&
    Bun.deepEquals(JSON.parse(stored.bindings), JSON.parse(JSON.stringify(parsed.bindings)), true)
  )
    return;
  const set = {
    protocol: parsed.protocol,
    bindings: parsed.bindings,
    reportedAt: at,
  };
  yield* q.exec(
    q.orm
      .insert(c)
      .values({ runnerId, ...set })
      .onConflictDoUpdate({ target: c.runnerId, set }),
  );
}

export async function recordRunnerAccountCapability(
  store: Db,
  runnerId: string,
  capability: RunnerAccountCapability | undefined,
  at: number,
): Promise<void> {
  await store.run((q) => recordRunnerAccountCapabilitySteps(q, runnerId, capability, at));
}

function* accountHasControlPlaneAuthSteps(q: Q, accountId: string, issueVm: boolean) {
  if (issueVm) return Boolean((yield* agentCredentialCiphertextSteps(q, accountId))?.ciphertext);
  if ((yield* readAgentAuthSteps(q, accountId)) !== null) return true;
  const { agentAccountCredential: c } = q.t;
  const stored = yield* q.one(
    q.orm.select({ runnerId: c.runnerId }).from(c).where(eq(c.accountId, accountId)),
  );
  return stored !== undefined && stored.runnerId === null;
}

function* bindingHasControlPlaneAuthSteps(q: Q, bindingId: string, issueVm: boolean) {
  const { agentAccountBinding: b } = q.t;
  const row = yield* q.one(
    q.orm.select({ accountId: b.accountId }).from(b).where(eq(b.id, bindingId)),
  );
  return !!row && (yield* accountHasControlPlaneAuthSteps(q, row.accountId, issueVm));
}

export function* lockAgentAccountSteps(q: Q, accountId: string) {
  const a = q.t.agentAccount;
  yield* q.one(q.orm.select({ id: a.id }).from(a).where(eq(a.id, accountId)).for("no key update"));
}

export function* runnerSignInsOnDiskSteps(q: Q, runnerId: string) {
  const { runner: r, runnerAccountCapability: c } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ isolation: r.isolation, protocol: c.protocol })
      .from(r)
      .leftJoin(c, eq(c.runnerId, r.id))
      .where(eq(r.id, runnerId)),
  );
  return row?.isolation === "issue_vm" && (row.protocol ?? 0) < RUNNER_MEMORY_ACCOUNT_PROTOCOL;
}

export function* runnerAccountUnsupportedSteps(
  q: Q,
  runnerId: string,
  target: string | { accountId: string },
  agent: string,
) {
  const refusal = agentIdProblem(q, agent);
  if (refusal) return refusal;
  const { runnerAccountCapability: c, runner: r } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ protocol: c.protocol, bindings: jsonText(c.bindings), isolation: r.isolation })
      .from(c)
      .innerJoin(r, eq(r.id, c.runnerId))
      .where(eq(c.runnerId, runnerId)),
  );
  if (!row || row.protocol < RUNNER_ACCOUNT_PROTOCOL)
    return "The runner has not reported agent account support";
  const issueVm = row.isolation === "issue_vm";
  if (issueVm && row.protocol < RUNNER_MEMORY_ACCOUNT_PROTOCOL)
    return "The issue VM runner can't keep agent sign-ins in memory only";
  if (issueVm && agent === "opencode" && row.protocol < RUNNER_OPENCODE_MEMORY_PROTOCOL)
    return "The issue VM runner is too old for OpenCode: it can't keep OpenCode's sign-in in memory only";
  if (!legacyAgent(agent)) {
    const reported = RunnerAccountCapabilitySchema.safeParse({
      protocol: row.protocol,
      bindings: JSON.parse(row.bindings),
    });
    if (
      typeof target !== "string" ||
      !reported.success ||
      reported.data.bindings.some(
        (b) =>
          b.bindingId === target &&
          (b.agent !== agent || b.provider?.runnerIntegrationId !== "plugin"),
      ) ||
      !(yield* runnerAgentCurrentVersionSteps(q, runnerId, agent)) ||
      !(yield* bindingHasControlPlaneAuthSteps(q, target, issueVm))
    )
      return agentIdProblem(q, agent, true);
    return null;
  }
  const agentUnsupported = runnerAccountAgentUnsupported(agent);
  if (agentUnsupported) return agentUnsupported;
  if (typeof target !== "string")
    return (yield* accountHasControlPlaneAuthSteps(q, target.accountId, issueVm))
      ? null
      : "The runner has not reported this account binding";
  const bindingId = target;
  if (yield* bindingHasControlPlaneAuthSteps(q, bindingId, issueVm)) return null;
  const capability = RunnerAccountCapabilitySchema.safeParse({
    protocol: row.protocol,
    bindings: JSON.parse(row.bindings),
  });
  if (
    !capability.success ||
    !capability.data.bindings.some(
      (entry) => entry.bindingId === bindingId && entry.agent === agent,
    )
  )
    return "The runner has not reported this account binding";
  return null;
}

function commandAgent(command: RunnerCommand): string | null {
  if ("profile" in command) return command.profile.agent;
  if ("agent" in command) return command.agent;
  return null;
}

export function* recordCommandAccountSteps(q: Q, command: RunnerCommand, at: number) {
  const agent = commandAgent(command);
  if (!agent) return null;
  requireAgentId(q, agent, true);
  const named = "account" in command ? command.account : undefined;
  if (!named) return null;
  const row = yield* getAgentBindingSteps(q, command.workspaceId, named.bindingId);
  if (row.accountId !== named.accountId || row.runnerId !== command.runnerId || row.agent !== agent)
    throw new AgentAccountError(
      "binding_mismatch",
      "Agent account binding does not match the command",
    );
  const unsupported = yield* runnerAccountUnsupportedSteps(q, command.runnerId, row.id, agent);
  if (unsupported) throw new AgentAccountError("runner_unsupported", unsupported);
  yield* lockAgentAccountSteps(q, row.accountId);
  const owner = (yield* accountRowSteps(q, row.accountId))!;
  if (row.removedAt !== null || owner.removedAt !== null)
    throw new AgentAccountError("removed", "Agent account was removed");
  if (!owner.enabled && command.type !== "login_check")
    throw new AgentAccountError("disabled", "Agent account is disabled");
  yield* q.exec(
    q.orm.insert(q.t.runnerCommandAccount).values({
      commandId: command.id,
      workspaceId: row.workspaceId,
      runnerId: command.runnerId,
      agent,
      accountId: row.accountId,
      bindingId: row.id,
      named: 1,
      recordedAt: at,
    }),
  );
  return (yield* commandAccountSteps(q, command.id))!;
}

export async function recordCommandAccount(
  store: Db,
  command: RunnerCommand,
  at: number,
): Promise<CommandAccount | null> {
  return store.transaction((q) => recordCommandAccountSteps(q, command, at));
}

export function* commandAccountSteps(q: Q, commandId: string) {
  const { runnerCommandAccount: c } = q.t;
  const row = yield* q.one(q.orm.select().from(c).where(eq(c.commandId, commandId)));
  return row ? { ...row, agent: row.agent as RunnerCodingAgent, named: row.named === 1 } : null;
}

export async function commandAccount(store: Db, commandId: string): Promise<CommandAccount | null> {
  return store.run((q) => commandAccountSteps(q, commandId));
}

export function* liveAccountBindingSteps(q: Q, runnerId: string, accountId: string) {
  const { agentAccountBinding: b } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(b)
      .where(and(eq(b.runnerId, runnerId), eq(b.accountId, accountId), isNull(b.removedAt)))
      .orderBy(asc(b.createdAt), added(q, b.id))
      .limit(1),
  );
  return row ? binding(row) : null;
}

export function* accountSlotsInUseSteps(
  q: Q,
  accountId: string,
  at: number,
  exceptCommandId: string | null = null,
) {
  const { runnerCommandAccount: a, runnerExecutionUsage: u } = q.t;
  const { runnerHelper: h, runnerCommand: c } = q.t;
  const w = aliasedTable(q.t.runnerWork, "w");
  const usage = yield* q.one(
    q.orm
      .select({ count: count() })
      .from(u)
      .innerJoin(a, eq(a.commandId, u.commandId))
      .leftJoin(h, eq(h.id, u.commandId))
      .leftJoin(c, eq(c.id, u.commandId))
      .leftJoin(w, and(eq(w.runId, c.runId), eq(w.commandId, u.commandId)))
      .where(
        and(
          eq(a.accountId, accountId),
          exceptCommandId === null ? undefined : ne(u.commandId, exceptCommandId),
          or(
            and(isNotNull(h.id), gt(h.expiresAt, at), isNull(h.endedAt)),
            and(
              isNotNull(w.runId),
              or(
                and(isNull(w.endedAt), gt(w.leaseUntil, runnerLeaseCutoff(at))),
                sql.raw(TEARDOWN_UNRESOLVED),
              ),
            ),
            and(
              isNull(h.id),
              isNotNull(c.id),
              isNull(c.runId),
              isNull(u.endedAt),
              gt(c.expiresAt, at),
            ),
          ),
        ),
      ),
  );
  const helpers = yield* q.one(
    q.orm
      .select({ count: count() })
      .from(h)
      .innerJoin(a, eq(a.commandId, h.id))
      .leftJoin(u, eq(u.commandId, h.id))
      .where(
        and(
          eq(a.accountId, accountId),
          isNull(u.commandId),
          exceptCommandId === null ? undefined : ne(h.id, exceptCommandId),
          gt(h.expiresAt, at),
          isNull(h.endedAt),
        ),
      ),
  );
  return usage!.count + helpers!.count;
}

export type RunnerNamedBinding = {
  bindingId: string;
  accountId: string;
  agent: RunnerCodingAgent;
  label: string;
  enabled: number;
  auth: string | null;
  method: string | null;
};

export function* runnerNamedBindingsSteps(q: Q, runnerId: string, workspaceId: string) {
  const { agentAccountBinding: b, agentAccount: a } = q.t;
  return yield* q.all(
    q.orm
      .select({
        bindingId: b.id,
        accountId: b.accountId,
        agent: sql<RunnerCodingAgent>`${b.agent}`,
        label: a.label,
        enabled: a.enabled,
        auth: a.auth,
        method: a.signInMethod,
      })
      .from(b)
      .innerJoin(a, eq(a.id, b.accountId))
      .where(
        and(
          eq(b.runnerId, runnerId),
          eq(b.workspaceId, workspaceId),
          isNull(b.removedAt),
          isNull(a.removedAt),
        ),
      )
      .orderBy(asc(a.agent), asc(a.createdAt), asc(b.createdAt)),
  );
}

export async function runnerNamedBindings(
  store: Db,
  runnerId: string,
  workspaceId: string,
): Promise<RunnerNamedBinding[]> {
  return store.run((q) => runnerNamedBindingsSteps(q, runnerId, workspaceId));
}

export function* activeAccountRunnerWorkSteps(
  q: Q,
  runnerId: string,
  accountId: string,
  now: number,
  commandId?: string,
) {
  const {
    runnerCommandAccount: c,
    runnerWork: w,
    runnerHelper: h,
    runner: r,
    agentAccountBinding: b,
    agentAccount: a,
    runnerCommand: command,
    runnerHealthResult: health,
  } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({ commandId: c.commandId })
        .from(c)
        .innerJoin(r, eq(r.id, c.runnerId))
        .innerJoin(
          b,
          and(eq(b.id, c.bindingId), eq(b.runnerId, r.id), eq(b.accountId, c.accountId)),
        )
        .innerJoin(a, eq(a.id, b.accountId))
        .leftJoin(w, eq(w.commandId, c.commandId))
        .leftJoin(command, eq(command.id, c.commandId))
        .leftJoin(h, eq(h.id, c.commandId))
        .leftJoin(health, eq(health.commandId, c.commandId))
        .where(
          and(
            eq(r.id, runnerId),
            commandId === undefined ? undefined : eq(c.commandId, commandId),
            eq(c.accountId, accountId),
            eq(c.workspaceId, r.workspaceId),
            eq(a.workspaceId, r.workspaceId),
            commandId === undefined
              ? eq(a.enabled, 1)
              : or(eq(a.enabled, 1), eq(command.kind, "login_check")),
            isNull(a.removedAt),
            isNull(b.removedAt),
            isNull(r.revokedAt),
            eq(r.status, "active"),
            or(
              and(
                eq(w.runnerId, r.id),
                eq(w.workspaceId, r.workspaceId),
                eq(w.runnerFence, r.fence),
                eq(command.generation, w.generation),
                isNull(w.endedAt),
                isNull(w.lostAt),
                gt(w.leaseUntil, now),
                gt(command.expiresAt, now),
              ),
              and(
                eq(h.runnerId, r.id),
                eq(h.workspaceId, r.workspaceId),
                eq(h.runnerFence, r.fence),
                isNull(h.endedAt),
                isNull(h.result),
                gt(h.expiresAt, now),
              ),
              commandId === undefined
                ? undefined
                : and(
                    eq(command.runnerId, r.id),
                    or(eq(command.kind, "probe"), eq(command.kind, "login_check")),
                    gt(command.expiresAt, now),
                    isNull(health.commandId),
                  ),
            ),
          ),
        )
        .limit(1),
    )) !== undefined
  );
}

export function boundAgentAccountWhere(q: Q, runnerId: AnyColumn, agent: AnyColumn | string) {
  const { agentAccountBinding: b, agentAccount: a } = q.t;
  return exists(
    q.orm
      .select({ one: sql`1` })
      .from(b)
      .innerJoin(a, eq(a.id, b.accountId))
      .where(
        and(
          eq(b.runnerId, runnerId),
          eq(b.agent, agent),
          isNull(b.removedAt),
          isNull(a.removedAt),
          eq(a.enabled, 1),
        ),
      ),
  );
}
