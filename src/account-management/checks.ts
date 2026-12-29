import {
  agentAccountHoldersSteps,
  agentAccountOverviewSteps,
  agentAccountProblemsSteps,
  usageAccountsSteps,
  workspacePayerSteps,
  type Db,
} from "../db";
import { readAgentCredentialSteps } from "../credentials";
import type { AgentWithSignIns } from "../plugins";

export type AgentAccountCheck = {
  name: string;
  label: string;
  ok: boolean;
  detail: string;
  fix?: string;
  note?: boolean;
  warn?: boolean;
  owner: string;
};

const ACCOUNTS_PAGE = "Settings › Agent accounts";
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const when = (at: number) =>
  new Date(at)
    .toISOString()
    .replace(/:\d\d\.\d+Z$/, " UTC")
    .replace("T", " ");

/* Invariant: Reads only what Paws holds: the accounts, their saved sign-ins and what runs and
 * runner login checks recorded. Paws hands a sign-in to an agent only while it runs work, so
 * nothing is asked of the computer Paws runs on.
 * Security: A plugin's token check may see the credential; its errors are dropped unread.
 */
export async function agentAccountChecks(options: {
  store: Db;
  secretsDir: string | null;
  workspaceId: string;
  now: number;
  agents: readonly { id: string; label: string; provider: AgentWithSignIns | null }[];
}): Promise<AgentAccountCheck[]> {
  const { store, workspaceId, now } = options;
  const payer = await store.run((q) => workspacePayerSteps(q, workspaceId));
  const accounts = await store.run((q) =>
    agentAccountOverviewSteps(q, workspaceId, now, payer === "workspace" ? null : undefined),
  );
  const problems = await store.run((q) => agentAccountProblemsSteps(q, workspaceId, now));
  const holders = await store.run((q) => agentAccountHoldersSteps(q, workspaceId));
  const usage = new Map(
    (await store.run((q) => usageAccountsSteps(q))).map((row) => [row.id, row] as const),
  );
  const rows: AgentAccountCheck[] = [];
  const none = !accounts.some(
    (account) => account.enabled && options.agents.some(({ id }) => id === account.agent),
  );
  for (const { id: agent, label, provider } of options.agents) {
    const owner = `agent-provider:${agent}`;
    const mine = accounts.filter((account) => account.agent === agent && account.enabled);
    const signedIn = mine.filter((account) => account.credential !== null);
    if (mine.length === 0 && payer === "member")
      rows.push({
        name: `${agent}-accounts`,
        label: "Accounts",
        owner,
        ...(none
          ? { ok: false, fix: `Sign in under ${ACCOUNTS_PAGE}.` }
          : { ok: true, note: true }),
        detail: `no ${label} account yet; work that names ${label} waits until a member signs in`,
      });
    else if (mine.length > 0)
      rows.push({
        name: `${agent}-accounts`,
        label: "Accounts",
        owner,
        ok: signedIn.length > 0,
        detail: `${signedIn.length} of ${mine.length} ${mine.length === 1 ? "account" : "accounts"} signed in`,
        ...(signedIn.length > 0 ? {} : { fix: `Sign in again under ${ACCOUNTS_PAGE}.` }),
      });
    for (const account of mine) {
      if (account.credential === null && !account.signingIn && signedIn.length > 0)
        rows.push({
          name: `${agent}-sign-in-${account.id}`,
          label: holders.get(account.id) || "Account",
          owner,
          ok: false,
          ...(account.apiKey
            ? { detail: "its API key was refused", fix: "Save a new key." }
            : {
                detail: "needs signing in again",
                fix: `Sign in again under ${ACCOUNTS_PAGE}.`,
              }),
        });
      const quota = problems.quota
        .filter((row) => row.accountId === account.id)
        .toSorted((a, b) => Number(b.state === "exhausted") - Number(a.state === "exhausted"))[0];
      if (quota)
        rows.push({
          name: `${agent}-quota-${account.id}`,
          label: holders.get(account.id) || "Account",
          owner,
          ok: true,
          warn: true,
          detail:
            quota.state === "exhausted"
              ? `used up its quota${quota.resetsAt === null ? "" : `; it resets at ${when(quota.resetsAt)}`}`
              : "is low on quota",
        });
      const live = usage.get(account.id);
      if (account.credential !== null && provider && options.secretsDir && live) {
        const expiry = await tokenExpiry(store, options.secretsDir, live, provider, now);
        if (expiry)
          rows.push({
            name: `${agent}-token-${account.id}`,
            label: holders.get(account.id) || "Account",
            owner,
            ok: expiry.expiresAt > now,
            ...(expiry.expiresAt > now ? { warn: true } : {}),
            detail:
              expiry.expiresAt > now
                ? `its token expires on ${day(expiry.expiresAt)}`
                : `its token expired on ${day(expiry.expiresAt)}`,
            fix: `Paste a new token under ${ACCOUNTS_PAGE}.`,
          });
      }
    }
    const faults = problems.runnerFaults.get(agent) ?? 0;
    if (faults > 0)
      rows.push({
        name: `${agent}-runners`,
        label: "Runners",
        owner,
        ok: true,
        warn: true,
        detail: `${faults === 1 ? "a runner" : `${faults} runners`} could not run ${label} recently`,
      });
  }
  return rows;
}

async function tokenExpiry(
  store: Db,
  secretsDir: string,
  live: Readonly<{ id: string; agent: string; auth: string | null; signInMethod: string | null }>,
  provider: AgentWithSignIns,
  now: number,
): Promise<{ expiresAt: number } | null> {
  if (live.auth === "api_key") return null;
  const method = provider.signIns.find(
    (signIn) =>
      signIn.kind === "token" &&
      signIn.tokenHealth !== undefined &&
      live.signInMethod === signIn.id,
  );
  if (!method || method.kind !== "token" || !method.tokenHealth) return null;
  try {
    const stored = await store.run((q) => readAgentCredentialSteps(q, secretsDir, live.id));
    if (!stored?.blob || stored.agent !== live.agent) return null;
    const files: { path: string; data: string }[] = JSON.parse(stored.blob);
    const health = method.tokenHealth({ files, expiresAt: 0 }, now);
    if (!health || !Number.isSafeInteger(health.expiresAt)) return null;
    return health.health === "expiring" || health.expiresAt <= now
      ? { expiresAt: health.expiresAt }
      : null;
  } catch {
    // Security: The plugin's error may contain the credential, so it is neither shown nor logged.
    return null;
  }
}
