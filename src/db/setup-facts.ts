import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  listAgentAccountsSteps,
  listAgentBindingsSteps,
  signedInAgentAccounts,
} from "./agent-accounts";
import { bindingAccountHealthSteps } from "./agent-account-health";
import type { Q, Steps } from "./db";
import { notVmHostEnrollmentWhere } from "./vm-hosts";

export type SetupFacts = { github: boolean; runner: boolean; agent: boolean; delegated: boolean };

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
  const account = yield* q.one(signedInAgentAccounts(q, workspaceId, userId).limit(1));
  return {
    github: yield* githubSetupSteps(q, workspaceId),
    ownRunner: runner !== undefined,
    agent: account !== undefined,
    delegated: yield* delegatedSetupSteps(q, admin ? undefined : userId),
  };
}

export function* setupFactsSteps(q: Q): Steps<SetupFacts> {
  const r = q.t.runner;
  const github = yield* githubSetupSteps(q);
  const live = and(ne(r.status, "revoked"), isNull(r.revokedAt));
  const runner = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(r)
      .where(live)
      .limit(1),
  );
  const enrolled = yield* q.all(
    q.orm.select({ id: r.id, workspaceId: r.workspaceId }).from(r).where(live),
  );
  let agent = false;
  for (const workspaceId of new Set(enrolled.map((row) => row.workspaceId))) {
    const states = yield* onboardingAccountStatesSteps(q, workspaceId);
    agent ||= enrolled.some(
      (row) =>
        row.workspaceId === workspaceId &&
        Object.values(states.get(row.id) ?? {}).includes("connected"),
    );
  }
  return {
    github,
    runner: runner !== undefined,
    agent,
    delegated: yield* delegatedSetupSteps(q),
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

export function* onboardingAccountStatesSteps(q: Q, workspaceId: string, ownerUserId?: string) {
  const accounts = (yield* listAgentAccountsSteps(q, workspaceId)).filter(
    (row) =>
      row.enabled &&
      row.removedAt === null &&
      (ownerUserId === undefined || row.ownerUserId === ownerUserId),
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
