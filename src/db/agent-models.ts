import { isAtSql } from "./work-at";
import { requireAgentId } from "./agent-id";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { type Q, type Db, type Steps } from "./db";
import { jsonField, jsonFromText, jsonText } from "./json-text";
import type { ProbeProfile } from "./schema-pg/issue-vms";
import { workspaceMemberUsableWhere } from "./workspace";
import { boundAgentAccountWhere } from "./agent-accounts";
import { needsProviderRoute } from "./inference-route";
import { agentListSteps } from "./issue-vms";
import { runnerAgentCurrentVersionSteps } from "./runner-agents";
import { answeredItemQuestionSteps, REVIEWER_MODEL_REASON } from "./question-rows";

export type AgentModelSource = {
  runnerId: string;
  workspaceId: string;
  userId: string;
  agent: string;
};

type CatalogPrincipal = Pick<AgentModelSource, "workspaceId" | "userId">;

export function* recentAgentModelsSteps(q: Q, workspaceId: string, since: number) {
  const { runnerExecutionUsage: usage, runner, runnerCommandAccount: used, agentAccount } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({
        agent: usage.agent,
        model: sql<string | null>`coalesce(${usage.resolvedModel}, ${usage.model})`,
        auth: agentAccount.auth,
        method: agentAccount.signInMethod,
      })
      .from(usage)
      .innerJoin(runner, eq(runner.id, usage.runnerId))
      .leftJoin(used, eq(used.commandId, usage.commandId))
      .leftJoin(agentAccount, eq(agentAccount.id, used.accountId))
      .where(and(eq(runner.workspaceId, workspaceId), gte(usage.startedAt, since))),
  );
  // Why: No runner lists the model of another provider, so a probe for it would repeat forever.
  return rows.flatMap(({ agent, model, auth, method }) =>
    auth === "api_key" && needsProviderRoute(q, { agent: agent ?? "", provider: method ?? "" })
      ? []
      : [{ agent, model }],
  );
}

export function* agentModelSourcesSteps(
  q: Q,
  at: number,
  principal?: CatalogPrincipal,
  runnerId?: string,
) {
  const { runner: r, runnerAgentPolicy: p, workspaceMember: owner } = q.t;
  return yield* q.all(
    q.orm
      .select({
        runnerId: r.id,
        workspaceId: r.workspaceId,
        userId: r.ownerUserId,
        agent: p.agent,
      })
      .from(r)
      .innerJoin(p, eq(p.runnerId, r.id))
      .innerJoin(owner, and(eq(owner.workspaceId, r.workspaceId), eq(owner.userId, r.ownerUserId)))
      .where(
        and(
          runnerId === undefined ? undefined : eq(r.id, runnerId),
          principal && eq(r.workspaceId, principal.workspaceId),
          principal && eq(r.ownerUserId, principal.userId),
          ne(r.status, "revoked"),
          isNull(r.revokedAt),
          boundAgentAccountWhere(q, r.id, p.agent),
          lte(p.cooldownUntil, at),
          workspaceMemberUsableWhere(owner),
        ),
      ),
  );
}

type SavedProfile = ProbeProfile & { provider?: string };
type RunProbeProfiles = { implementer?: SavedProfile; reviewer?: SavedProfile };

export function* issueVmModelTargetsSteps(q: Q, runnerId?: string) {
  const { issueVm: v, workItem: item, run, runProfile } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        runnerId: v.runnerId,
        spec: v.spec,
        runAgent: run.agent,
        profiles: jsonField(runProfile.snapshot, "profiles"),
      })
      .from(v)
      .leftJoin(item, eq(item.id, v.itemId))
      .leftJoin(run, eq(run.id, item.currentRunId))
      .leftJoin(runProfile, eq(runProfile.runId, item.currentRunId))
      .where(
        and(
          runnerId === undefined ? undefined : eq(v.runnerId, runnerId),
          inArray(v.state, ["creating", "awake"]),
          or(
            and(isNotNull(v.executionId), isNull(v.releasedAt)),
            and(isAtSql(q, item, "slot", "agent"), eq(item.cancelRequested, 0)),
          ),
        ),
      )
      .orderBy(item.createdAt, item.id),
  );
  return rows.map(({ spec, runAgent, profiles, ...vm }) => {
    const saved = profiles === null ? {} : (JSON.parse(profiles) as RunProbeProfiles);
    return {
      runnerId: vm.runnerId,
      agent: spec?.probeAgent ?? runAgent,
      // Why: A restarted item keeps its old run's profiles until it starts, so its new VM's go first.
      profiles: [
        ...(spec?.probeProfiles ?? []),
        ...[saved.implementer, saved.reviewer].flatMap((profile) => {
          if (!profile || needsProviderRoute(q, profile)) return [];
          const { provider: _, ...probe } = profile;
          return [probe];
        }),
      ],
    };
  });
}

/* Security: The agents whose sign-ins the runner of an issue VM may get: its item's implementer and
 * reviewer, or the agent of its execution. That agent can read the runner's token, so it could fetch any other one that
 * Paws hands to that runner. Null for a runner that isn't an issue VM.
 */
export function* issueVmItemAgentsSteps(q: Q, runnerId: string): Steps<ReadonlySet<string> | null> {
  const { runner: r, issueVm: v, workItem: item, run, runProfile } = q.t;
  const runner = yield* q.one(
    q.orm.select({ isolation: r.isolation }).from(r).where(eq(r.id, runnerId)),
  );
  if (runner?.isolation !== "issue_vm") return null;
  const agents = new Set<string>();
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: v.itemId,
        spec: v.spec,
        runAgent: run.agent,
        profiles: jsonField(runProfile.snapshot, "profiles"),
        reviewerNamedAt: jsonField(runProfile.snapshot, "reviewerNamedAt"),
      })
      .from(v)
      .leftJoin(item, eq(item.id, v.itemId))
      .leftJoin(run, eq(run.id, item.currentRunId))
      .leftJoin(runProfile, eq(runProfile.runId, item.currentRunId))
      .where(and(eq(v.runnerId, runnerId), isNull(v.releasedAt))),
  );
  for (const { itemId, spec, runAgent, profiles, reviewerNamedAt } of rows) {
    const saved = profiles === null ? {} : (JSON.parse(profiles) as RunProbeProfiles);
    const answer =
      itemId &&
      (yield* answeredItemQuestionSteps(
        q,
        itemId,
        REVIEWER_MODEL_REASON,
        Number(reviewerNamedAt ?? 0),
      ));
    for (const agent of [
      spec?.probeAgent,
      ...(spec?.probeProfiles ?? []).map((profile) => profile.agent),
      runAgent,
      saved.implementer?.agent,
      saved.reviewer?.agent,
      answer?.split(" ")[0],
    ])
      if (agent) agents.add(agent);
  }
  return agents;
}

/* Invariant: The item's agents that the VM can start. One on the VM's own list counts once the runner reports its install. */
export function* issueVmReadyAgentsSteps(
  q: Q,
  runnerId: string,
): Steps<ReadonlySet<string> | null> {
  const agents = yield* issueVmItemAgentsSteps(q, runnerId);
  if (!agents?.size) return agents;
  const { issueVm: v } = q.t;
  const lists = yield* q.all(
    q.orm
      .select({ sha256: v.agentsSha256 })
      .from(v)
      .where(and(eq(v.runnerId, runnerId), isNull(v.releasedAt), isNotNull(v.agentsSha256))),
  );
  const ready = new Set(agents);
  for (const { sha256 } of lists)
    for (const { agent } of yield* agentListSteps(q, sha256!))
      if (ready.has(agent) && (yield* runnerAgentCurrentVersionSteps(q, runnerId, agent)) === null)
        ready.delete(agent);
  return ready;
}

export function* workspaceAgentRunnersSteps(q: Q, workspaceId: string) {
  const { runner: r, runnerAgentPolicy: p, workspaceMember: owner } = q.t;
  return yield* q.all(
    q.orm
      .select({ runnerId: r.id, agent: p.agent })
      .from(r)
      .innerJoin(p, eq(p.runnerId, r.id))
      .innerJoin(owner, and(eq(owner.workspaceId, r.workspaceId), eq(owner.userId, r.ownerUserId)))
      .where(
        and(
          eq(r.workspaceId, workspaceId),
          ne(r.status, "revoked"),
          isNull(r.revokedAt),
          boundAgentAccountWhere(q, r.id, p.agent),
          workspaceMemberUsableWhere(owner),
        ),
      ),
  );
}

type ProbeOwner = { runnerId: string; userId: string; agent: string };

export function* cachedAgentModelsSteps(q: Q, owner: ProbeOwner) {
  const { agentModelCatalog: m } = q.t;
  return yield* q.all(
    q.orm
      .select({
        model: m.model,
        resultJson: jsonText(m.resultJson),
        updatedAt: m.updatedAt,
        agentVersion: m.agentVersion,
      })
      .from(m)
      .where(
        and(eq(m.runnerId, owner.runnerId), eq(m.userId, owner.userId), eq(m.agent, owner.agent)),
      )
      .orderBy(desc(m.updatedAt)),
  );
}

export function* newestAgentModelsSteps(q: Q, sources: readonly ProbeOwner[]) {
  if (sources.length === 0) return [];
  const { agentModelCatalog: m } = q.t;
  return yield* q.all(
    q.orm
      .selectDistinctOn([m.agent, m.model], {
        agent: m.agent,
        model: m.model,
        resultJson: sql<string>`(case when ${m.model} = '' then ${m.resultJson} else jsonb_strip_nulls(jsonb_build_object('efforts', ${m.resultJson}->'efforts', 'effort', ${m.resultJson}->'effort', 'fast', ${m.resultJson}->'fast')) end)::text`,
        updatedAt: m.updatedAt,
      })
      .from(m)
      .where(
        or(
          ...sources.map((source) =>
            and(
              eq(m.runnerId, source.runnerId),
              eq(m.userId, source.userId),
              eq(m.agent, source.agent),
            ),
          ),
        ),
      )
      .orderBy(m.agent, m.model, desc(m.updatedAt), m.runnerId),
  );
}

export function* pendingAgentModelProbesSteps(q: Q, runnerId?: string) {
  const {
    agentModelProbe: p,
    runnerCommand: c,
    runnerHealthResult: h,
    runnerCommandAccount: used,
  } = q.t;
  return yield* q.all(
    q.orm
      .select({
        commandId: p.commandId,
        runnerId: p.runnerId,
        userId: p.userId,
        agent: p.agent,
        model: p.model,
        resultJson: h.resultJson,
        expiresAt: c.expiresAt,
        accountId: used.accountId,
      })
      .from(p)
      .innerJoin(c, eq(c.id, p.commandId))
      .leftJoin(h, eq(h.commandId, p.commandId))
      .leftJoin(used, eq(used.commandId, p.commandId))
      .where(
        and(isNull(p.finishedAt), runnerId === undefined ? undefined : eq(p.runnerId, runnerId)),
      ),
  );
}

type AgentModelEntry = ProbeOwner & {
  model: string;
  resultJson: string;
  updatedAt: number;
  accountId?: string | null;
};

export function* saveAgentModelCatalogSteps(q: Q, entry: AgentModelEntry) {
  const { agentModelCatalog: m } = q.t;
  const agentVersion = yield* runnerAgentCurrentVersionSteps(q, entry.runnerId, entry.agent);
  yield* q.exec(
    q.orm
      .insert(m)
      .values({ ...entry, resultJson: jsonFromText(entry.resultJson), agentVersion })
      .onConflictDoUpdate({
        target: [m.runnerId, m.userId, m.agent, m.model],
        set: {
          resultJson: sql`excluded.result_json`,
          updatedAt: sql`excluded.updated_at`,
          agentVersion: sql`excluded.agent_version`,
          accountId: sql`excluded.account_id`,
        },
      }),
  );
}

export async function saveAgentModelCatalog(store: Db, entry: AgentModelEntry): Promise<void> {
  await store.run((q) => saveAgentModelCatalogSteps(q, entry));
}

type SharedModelTarget = AgentModelSource & { accountId: string };

/* Invariant: The same account and agent version offer the same models on every runner of a workspace.
 * A copy keeps the time of the probe it came from, so it goes stale with it. True when a row was copied.
 */
export function* copyAgentModelCatalogSteps(
  q: Q,
  { workspaceId, accountId, ...owner }: SharedModelTarget,
  since: { list: number; model: number },
): Steps<boolean> {
  const version = yield* runnerAgentCurrentVersionSteps(q, owner.runnerId, owner.agent);
  if (version === null) return false;
  const own = new Map(
    (yield* cachedAgentModelsSteps(q, owner)).map((row) => [row.model, row] as const),
  );
  // Why: Paws took a refused model out of this list. Another runner's list can still name it.
  if (own.get("")?.updatedAt === 0) return false;
  const { agentModelCatalog: m, runner: r } = q.t;
  const shared = yield* q.all(
    q.orm
      .selectDistinctOn([m.model], {
        model: m.model,
        resultJson: jsonText(m.resultJson),
        updatedAt: m.updatedAt,
      })
      .from(m)
      .innerJoin(r, eq(r.id, m.runnerId))
      .where(
        and(
          eq(r.workspaceId, workspaceId),
          ne(m.runnerId, owner.runnerId),
          eq(m.agent, owner.agent),
          eq(m.accountId, accountId),
          eq(m.agentVersion, version),
          or(
            and(eq(m.model, ""), gt(m.updatedAt, since.list)),
            and(ne(m.model, ""), gt(m.updatedAt, since.model)),
          ),
        ),
      )
      .orderBy(m.model, desc(m.updatedAt), m.runnerId),
  );
  let copied = false;
  for (const row of shared) {
    const held = own.get(row.model);
    if (held && held.agentVersion === version && held.updatedAt >= row.updatedAt) continue;
    yield* saveAgentModelCatalogSteps(q, { ...owner, ...row, accountId });
    copied = true;
  }
  return copied;
}

/* Invariant: True for the one caller that finishes the probe. */
export function* finishAgentModelProbeSteps(q: Q, commandId: string, at: number): Steps<boolean> {
  const { agentModelProbe: p } = q.t;
  const finished = yield* q.all(
    q.orm
      .update(p)
      .set({ finishedAt: at })
      .where(and(eq(p.commandId, commandId), isNull(p.finishedAt)))
      .returning({ commandId: p.commandId }),
  );
  return finished.length > 0;
}

type NewAgentModelProbe = ProbeOwner & { commandId: string; model: string; requestedAt: number };

export function* insertAgentModelProbeSteps(q: Q, probe: NewAgentModelProbe) {
  requireAgentId(q, probe.agent);
  yield* q.exec(q.orm.insert(q.t.agentModelProbe).values({ ...probe, finishedAt: null }));
}

export function* recentFinishedAgentModelProbesSteps(
  q: Q,
  runnerId: string,
  agent: string,
  limit: number,
) {
  const { agentModelProbe: p, runnerHealthResult: h } = q.t;
  return yield* q.all(
    q.orm
      .select({ model: p.model, resultJson: h.resultJson })
      .from(p)
      .leftJoin(h, eq(h.commandId, p.commandId))
      .where(and(eq(p.runnerId, runnerId), eq(p.agent, agent), isNotNull(p.finishedAt)))
      .orderBy(desc(p.finishedAt), desc(p.requestedAt), desc(p.commandId))
      .limit(limit),
  );
}

export function* lastAgentModelProbeAtSteps(q: Q, owner: ProbeOwner, model?: string) {
  const { agentModelProbe: p } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ at: max(p.requestedAt) })
      .from(p)
      .where(
        and(
          eq(p.runnerId, owner.runnerId),
          eq(p.userId, owner.userId),
          eq(p.agent, owner.agent),
          model === undefined ? undefined : eq(p.model, model),
        ),
      ),
  );
  return row?.at ?? 0;
}

export function* pruneFinishedAgentModelProbesSteps(
  q: Q,
  cutoff: number,
  limit: number,
): Steps<number> {
  const { agentModelProbe: p } = q.t;
  const deleted = yield* q.all(
    q.orm
      .delete(p)
      .where(
        inArray(
          p.commandId,
          q.orm
            .select({ commandId: p.commandId })
            .from(p)
            .where(lt(p.finishedAt, cutoff))
            .limit(limit),
        ),
      )
      .returning({ commandId: p.commandId }),
  );
  return deleted.length;
}

export function* dropCatalogModelSteps(
  q: Q,
  entry: { runnerId: string; agent: string; model: string; startedAt: number },
) {
  const { agentModelCatalog: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ userId: m.userId, resultJson: jsonText(m.resultJson) })
      .from(m)
      .where(
        and(
          eq(m.runnerId, entry.runnerId),
          eq(m.agent, entry.agent),
          eq(m.model, ""),
          lte(m.updatedAt, entry.startedAt),
        ),
      )
      .for("update"),
  );
  for (const row of rows) {
    const result = JSON.parse(row.resultJson) as { models?: { id: string }[] };
    if (!result.models?.some((model) => model.id === entry.model)) continue;
    result.models = result.models.filter((model) => model.id !== entry.model);
    yield* q.exec(
      q.orm
        .update(m)
        .set({ resultJson: jsonFromText(JSON.stringify(result)), updatedAt: 0 })
        .where(
          and(
            eq(m.runnerId, entry.runnerId),
            eq(m.userId, row.userId),
            eq(m.agent, entry.agent),
            eq(m.model, ""),
          ),
        ),
    );
  }
}
