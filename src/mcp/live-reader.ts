import { WORK_ITEM_STATES, type RepositoryBinding } from "../core";
import { createLiveStatusProvider, type LiveStatusOptions } from "../dashboard";
import {
  agentAccountOverviewSteps,
  bindingAccountHealthSteps,
  eligibleRunnerRowsSteps,
  listAgentAccountsSteps,
  listAgentBindingsSteps,
  listWorkItemRepositoriesSteps,
  listWorkItemsByStatesSteps,
  RUNNER_ONLINE_MS,
  runnerFleetOccupancySteps,
  workspaceSessionIdsSteps,
  nativeWorkSteps,
  type AgentAccountOverview,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { RuntimeReadScope } from "./contract";
import type { CapacityFacts, IssueDetail, QuestionFacts, RuntimeReader, WorkFacts } from "./reader";

type AccountState = CapacityFacts["accounts"][number]["state"];

export interface LiveRuntimeReaderOptions {
  store: Db;
  /**
   * The Linear OAuth client id of this install, as `workspace.clientId()` returns it. Session
   * visibility is keyed by it; `null` means no Linear app, so no session and no work is visible.
   */
  linearClientId: () => Promise<string | null> | string | null;
  now?: () => Date;
  pawsHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Other dashboard reader options (risk approval, Closeout output, check activity). */
  dashboard?: Omit<LiveStatusOptions, "sessionIds" | "now" | "pawsHome" | "env">;
}

/** `owner/name` as the scope spells it. */
function repositoryName(binding: RepositoryBinding): string {
  return `${binding.owner}/${binding.repo}`.toLowerCase();
}

/** The pull request's page, when the bound remote is a GitHub repository. */
function pullUrl(binding: RepositoryBinding, number: number): string | null {
  const match = binding.remoteUrl.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? `https://github.com/${match[1]}/${match[2]}/pull/${number}` : null;
}

/** The dashboard's public id of a work item: its tracker key, else its own id. */
function publicId(record: { id: string; key: string }): string {
  return record.key.trim() || record.id;
}

/** The dashboard's name for a work item state. */
function nativeState(state: WorkItemRecord["state"]): WorkFacts["state"] {
  switch (state) {
    case "planning":
    case "proposed":
      return "planning";
    case "recovering":
      return "running";
    case "paused":
    case "cancelled":
      return "stopped";
    case "failed":
    case "manual":
      return "needs_human";
    default:
      return state;
  }
}

/**
 * A `RuntimeReader` over what the dashboard already reads. Every call recomputes the member's
 * visible sessions, so a membership or team change applies on the next request. Work is
 * visible only when its newest delegation is bound to a repository in `scope.repositories`;
 * work with no bound repository is hidden. Nothing here writes.
 */
export function createLiveRuntimeReader(options: LiveRuntimeReaderOptions): RuntimeReader {
  const { store } = options;
  const now = options.now ?? (() => new Date());

  async function sessionsOf(scope: RuntimeReadScope): Promise<string[]> {
    // With no Linear app, only the keys of work with no session come back.
    const clientId = (await options.linearClientId()) ?? "";
    const ids = await store.run((q) =>
      workspaceSessionIdsSteps(q, scope.workspaceId, scope.userId, clientId),
    );
    const named = scope.sessions;
    return named === null ? ids : ids.filter((id) => named.includes(id));
  }

  /**
   * Work with no Linear session in this scope's repositories, by its stored request, for work
   * no repository is bound to yet. Without a repository it shows to the member who proposed it.
   */
  async function nativeOf(scope: RuntimeReadScope): Promise<WorkFacts[]> {
    if (scope.sessions !== null) return [];
    const rows = await store.run((q) => nativeWorkSteps(q, scope.workspaceId));
    return rows
      .filter(({ start }) =>
        start.repository === null
          ? start.proposedBy === scope.userId
          : scope.repositories.includes(start.repository.toLowerCase()),
      )
      .map(({ item }) => ({
        workItemId: item.id,
        id: item.key,
        title: item.title,
        state: nativeState(item.state),
        project: null,
        blockers: [],
      }));
  }

  function provider(sessionIds: readonly string[]) {
    return createLiveStatusProvider(store, {
      ...options.dashboard,
      sessionIds,
      now,
      ...(options.pawsHome === undefined ? {} : { pawsHome: options.pawsHome }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });
  }

  /** The binding of each public id's newest delegation in the sessions, by public id. */
  function bindingsOf(sessionIds: readonly string[]): Promise<Map<string, RepositoryBinding>> {
    return store.run(function* (q) {
      const records = yield* listWorkItemsByStatesSteps(q, WORK_ITEM_STATES, sessionIds);
      const bound = yield* listWorkItemRepositoriesSteps(
        q,
        records.map((record) => record.id),
      );
      const newest = new Map<string, string>();
      // Oldest first, so a later delegation of the same issue replaces an earlier one.
      for (const record of records) newest.set(publicId(record), record.id);
      const bindings = new Map<string, RepositoryBinding>();
      for (const [id, itemId] of newest) {
        const binding = bound.get(itemId);
        if (binding !== undefined) bindings.set(id, binding);
      }
      return bindings;
    });
  }

  const inScope = (scope: RuntimeReadScope, binding: RepositoryBinding | undefined) =>
    binding !== undefined && scope.repositories.includes(repositoryName(binding));

  return {
    async listWork(scope) {
      const generatedAt = now().toISOString();
      if (scope.repositories.length === 0) return { generatedAt, items: [] };
      const sessionIds = await sessionsOf(scope);
      if (sessionIds.length === 0) return { generatedAt, items: [] };
      const [list, bindings] = await Promise.all([
        provider(sessionIds).issues(),
        bindingsOf(sessionIds),
      ]);
      const items: WorkFacts[] = [];
      for (const item of list.issues) {
        const binding = bindings.get(item.id);
        if (binding === undefined || !inScope(scope, binding)) continue;
        const url = item.pullNumber === undefined ? null : pullUrl(binding, item.pullNumber);
        items.push(url === null ? item : { ...item, pr: { number: item.pullNumber!, url } });
      }
      const listed = new Set(items.map((item) => item.id));
      const unbound = (await nativeOf(scope)).filter((item) => !listed.has(item.id));
      return { generatedAt: list.generatedAt, items: [...items, ...unbound] };
    },

    async getWork(scope, id) {
      if (scope.repositories.length === 0) return null;
      const own = (await nativeOf(scope)).find(
        (item) => item.id.toLowerCase() === id.toLowerCase(),
      );
      const bare: IssueDetail | null =
        own === undefined ? null : { issue: own, blocks: [], verdicts: [], followUps: [] };
      const sessionIds = await sessionsOf(scope);
      if (sessionIds.length === 0) return bare;
      const detail = await provider(sessionIds).issue(own?.id ?? id);
      if (detail === null) return bare;
      const itemId = detail.issue.workItemId;
      const binding =
        itemId === undefined
          ? (await bindingsOf(sessionIds)).get(detail.issue.id)
          : (await store.run((q) => listWorkItemRepositoriesSteps(q, [itemId]))).get(itemId);
      if (!inScope(scope, binding)) return binding === undefined ? bare : null;
      const result: IssueDetail = {
        issue: detail.issue,
        blocks: detail.blocks,
        verdicts: detail.verdicts,
        followUps: detail.followUps,
      };
      return result;
    },

    capacity(scope) {
      const at = now().getTime();
      return store.run((q) => capacitySteps(q, scope, at));
    },

    async listQuestions(scope) {
      const generatedAt = now().toISOString();
      if (scope.repositories.length === 0) return { generatedAt, questions: [] };
      const sessionIds = await sessionsOf(scope);
      if (sessionIds.length === 0) return { generatedAt, questions: [] };
      const [list, bindings] = await Promise.all([
        provider(sessionIds).questions(),
        bindingsOf(sessionIds),
      ]);
      const questions: QuestionFacts[] = [];
      for (const question of list.questions) {
        if (!inScope(scope, bindings.get(question.itemId))) continue;
        const { id, itemId, title, body, urgency, askedAt } = question;
        questions.push({ id, itemId, title, body, options: question.options, urgency, askedAt });
      }
      return { generatedAt: list.generatedAt, questions };
    },
  };
}

/**
 * Totals of the runners and agent accounts the member's own work can be placed on: runners
 * the member owns and shared issue-VM runners, accounts the member owns or nobody owns. No
 * runner name, session, other member's item or account label leaves this function.
 */
function* capacitySteps(q: Q, scope: RuntimeReadScope, at: number): Steps<CapacityFacts> {
  const usable = (yield* eligibleRunnerRowsSteps(q, scope.workspaceId, "", false)).filter(
    (runner) => runner.ownerId === scope.userId || runner.isolation === "issue_vm",
  );
  const online = usable.filter(
    (runner) => runner.status === "active" && (runner.lastSeenAt ?? 0) > at - RUNNER_ONLINE_MS,
  );
  const fleet = yield* runnerFleetOccupancySteps(
    q,
    online.map((runner) => runner.id),
    at,
  );
  let used = 0;
  let total = 0;
  for (const runner of fleet.values()) {
    total += runner.capacity;
    used += Math.min(runner.occupied, runner.capacity);
  }
  const newestSeen = Math.max(0, ...online.map((runner) => runner.lastSeenAt ?? 0));

  const owners = new Map(
    (yield* listAgentAccountsSteps(q, scope.workspaceId)).map((account) => [
      account.id,
      account.ownerUserId,
    ]),
  );
  const byAgent = new Map<string, { state: AccountState; resetsAt: number | null }[]>();
  for (const account of yield* agentAccountOverviewSteps(q, scope.workspaceId, at)) {
    if (!account.enabled || !owners.has(account.id)) continue;
    const owner = owners.get(account.id);
    if (owner !== null && owner !== scope.userId) continue;
    const state = yield* accountStateSteps(q, scope.workspaceId, account, at);
    byAgent.set(account.agent, [...(byAgent.get(account.agent) ?? []), state]);
  }
  const accounts: CapacityFacts["accounts"] = [];
  for (const [agent, states] of [...byAgent].sort(([left], [right]) => left.localeCompare(right))) {
    accounts.push({ agent, ...combined(states) });
  }

  return {
    observedAt: new Date(newestSeen > 0 ? newestSeen : at).toISOString(),
    slots: { used, total },
    runners: { online: online.length, total: usable.length },
    accounts,
  };
}

/** One agent's state from its accounts: the best one wins, a limit reports its earliest reset. */
function combined(states: { state: AccountState; resetsAt: number | null }[]): {
  state: AccountState;
  resetsAt: string | null;
} {
  for (const wanted of ["available", "unknown", "limited", "needs_sign_in"] as const) {
    const matching = states.filter((entry) => entry.state === wanted);
    if (matching.length === 0) continue;
    const resets = matching
      .map((entry) => entry.resetsAt)
      .filter((value): value is number => value !== null);
    const resetsAt =
      wanted === "limited" && resets.length > 0
        ? new Date(Math.min(...resets)).toISOString()
        : null;
    return { state: wanted, resetsAt };
  }
  return { state: "unknown", resetsAt: null };
}

function* accountStateSteps(
  q: Q,
  workspaceId: string,
  account: AgentAccountOverview,
  at: number,
): Steps<{ state: AccountState; resetsAt: number | null }> {
  if (account.credential === null) return { state: "needs_sign_in", resetsAt: null };
  // Each limit that has not reset yet, with its reset time (null when it is not known).
  const limits: (number | null)[] = [];
  const limit = (resetsAt: number | null) => {
    if (resetsAt === null || resetsAt > at) limits.push(resetsAt);
  };
  if (account.allowance?.reached) limit(account.allowance.resetsAt);
  for (const entry of account.usage?.limits ?? [])
    if (entry.usedPercent >= 100) limit(entry.resetsAt);
  for (const binding of yield* listAgentBindingsSteps(q, workspaceId, account.id)) {
    if (binding.removedAt !== null) continue;
    for (const health of yield* bindingAccountHealthSteps(q, binding.id)) {
      if (health.state === "auth_required") return { state: "needs_sign_in", resetsAt: null };
      if (health.kind === "quota" && health.state === "exhausted") limit(health.resetsAt);
    }
  }
  if (limits.length > 0) {
    // The account is usable again once its last known limit resets.
    const known = limits.filter((value): value is number => value !== null);
    return { state: "limited", resetsAt: known.length > 0 ? Math.max(...known) : null };
  }
  if (account.usage?.unavailable !== undefined) return { state: "unknown", resetsAt: null };
  return { state: "available", resetsAt: null };
}
