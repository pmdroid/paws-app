import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
import {
  listAgentAccountsSteps,
  listAgentBindingsSteps,
  signedInAgentAccounts,
} from "./agent-accounts";
import { bindingAccountHealthSteps } from "./agent-account-health";
import type { Q, Steps } from "./db";
import { notVmHostEnrollmentWhere } from "./vm-hosts";
import { workAccountPolicySteps } from "./work-account-policy";

function* githubSetupSteps(q: Q, workspaceId?: string): Steps<boolean> {
  const c = q.t.workspaceGithubConnection;
  const connections = yield* q.all(
    q.orm
      .select({ repositories: c.repositories })
      .from(c)
      .where(
        and(
          isNotNull(c.secretId),
          isNotNull(c.installationId),
          workspaceId === undefined ? undefined : eq(c.workspaceId, workspaceId),
        ),
      ),
  );
  return connections.some((row) => listsRepository(row.repositories));
}

function* delegatedSetupSteps(q: Q, userId?: string): Steps<boolean> {
  const w = q.t.workItem;
  const item = yield* q.one(
    q.orm
      .select({ id: w.id })
      .from(w)
      .where(userId === undefined ? undefined : eq(w.ownerUserId, userId))
      .limit(1),
  );
  return item !== undefined;
}

function* payerSignedInSteps(q: Q, workspaceId: string, requesterId: string, agent?: string) {
  const { payer } = yield* workAccountPolicySteps(q, { workspaceId, requesterId });
  return (
    payer.ownerUserId !== null &&
    (yield* q.one(
      signedInAgentAccounts(q, payer.workspaceId, payer.ownerUserId, agent).limit(1),
    )) !== undefined
  );
}

export function* viewerSetupFactsSteps(q: Q, workspaceId: string, userId: string, admin: boolean) {
  const { runner: r, vmHost: h } = q.t;
  const runner = yield* q.one(
    q.orm
      .select({ id: r.id })
      .from(r)
      .leftJoin(h, eq(h.runnerId, r.id))
      .where(
        and(
          eq(r.workspaceId, workspaceId),
          eq(r.ownerUserId, userId),
          ne(r.status, "revoked"),
          isNull(r.revokedAt),
          eq(r.isolation, "none"),
          isNull(h.runnerId),
          notVmHostEnrollmentWhere(q, r.id),
        ),
      )
      .limit(1),
  );
  const signedIn = yield* payerSignedInSteps(q, workspaceId, userId);
  const workspace = yield* q.one(
    q.orm
      .select({ organization: q.t.workspace.linearOrganizationId, name: q.t.workspace.name })
      .from(q.t.workspace)
      .where(eq(q.t.workspace.id, workspaceId)),
  );
  return {
    linear: (workspace?.organization ?? null) !== null,
    ...(workspace ? { workspace: workspace.name } : {}),
    github: yield* githubSetupSteps(q, workspaceId),
    ownRunner: runner !== undefined,
    agent: signedIn,
    delegated: yield* delegatedSetupSteps(q, admin ? undefined : userId),
  };
}

function listsRepository(repositories: string): boolean {
  try {
    const names: unknown = JSON.parse(repositories);
    return Array.isArray(names) && names.some((name) => typeof name === "string");
  } catch {
    return false;
  }
}

export function* signedInAgentsSteps(
  q: Q,
  workspaceId: string,
  requesterId: string,
  agents: readonly string[],
) {
  const signedIn = new Set<string>();
  for (const agent of agents)
    if (yield* payerSignedInSteps(q, workspaceId, requesterId, agent)) signedIn.add(agent);
  return signedIn;
}

export function* onboardingAccountStatesSteps(q: Q, workspaceId: string, requesterId: string) {
  const { payer } = yield* workAccountPolicySteps(q, { workspaceId, requesterId });
  const accounts = (yield* listAgentAccountsSteps(q, workspaceId)).filter(
    (row) => row.enabled && row.removedAt === null && row.ownerUserId === payer.ownerUserId,
  );
  const bindings = yield* listAgentBindingsSteps(q, workspaceId);
  const states = new Map<string, Record<string, "connected" | "expired" | "waiting">>();
  for (const binding of bindings) {
    if (binding.removedAt !== null || !accounts.some((row) => row.id === binding.accountId))
      continue;
    const health = yield* bindingAccountHealthSteps(q, binding.id);
    const auth = health.find((row) => row.kind === "auth");
    const state =
      auth?.state === "ok" ? "connected" : auth?.state === "auth_required" ? "expired" : "waiting";
    const runner = states.get(binding.runnerId) ?? {};
    const previous = runner[binding.agent];
    if (previous !== "connected" && (previous !== "expired" || state === "connected"))
      runner[binding.agent] = state;
    states.set(binding.runnerId, runner);
  }
  return states;
}
