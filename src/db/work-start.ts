import { freezeAcceptance } from "./acceptance";
import { and, eq, exists, inArray, isNotNull, isNull, like, not, or, sql } from "drizzle-orm";
import {
  isAt,
  isIssueKey,
  isLocalRepository,
  LINEAR_PROVIDER,
  JOB_KIND,
  repositoryIdOf,
  type IssueRef,
  type ProposedPriority,
  type RepositoryBinding,
  type WorkBrief,
  type WorkItemProject,
  hostedRepository,
} from "../core";
import { type Q, type Steps } from "./db";
import { filedIssueOriginsSteps } from "./item-filed-issues";
import { getWorkItemSteps, itemKeyOf, type WorkItemRecord } from "./items";
import {
  activeLocalRepositorySteps,
  localRepositoryBinding,
  localRepositorySteps,
} from "./local-repositories";
import { CODE } from "./tasks";
import { nativeWorkItemKeySteps } from "./paws-keys";
import { resolveMcpStartRequestSteps } from "./mcp-start-requests";
import type { workStart as workStartTable } from "./schema-pg";
import { ITEM_DEPENDENCY } from "./task-blocks";
import { itemVisibleWith } from "./visible-items";
import { isAtSql, workAt } from "./work-at";

export type WorkStartRecord = {
  itemId: string;
  workspaceId: string;
  idempotencyKey: string;
  repository: string | null;
  version: number;
  needsApproval: boolean;
  proposedBy: string;
  proposedAt: number;
  approvedBy: string | null;
  approvedVersion: number | null;
  approvedAt: number | null;
  startedBy: string | null;
  startedAt: number | null;
  inPaws: boolean;
};

export class WorkStartKeyTakenError extends Error {
  constructor() {
    super("Another save with the same key finished first");
  }
}

function startRecordOf(row: typeof workStartTable.$inferSelect): WorkStartRecord {
  return {
    itemId: row.itemId,
    workspaceId: row.workspaceId,
    idempotencyKey: row.idempotencyKey,
    repository: row.repository,
    version: row.version,
    needsApproval: row.needsApproval === 1,
    proposedBy: row.proposedBy,
    proposedAt: row.proposedAt,
    approvedBy: row.approvedBy,
    approvedVersion: row.approvedVersion,
    approvedAt: row.approvedAt,
    startedBy: row.startedBy,
    startedAt: row.startedAt,
    inPaws: row.inPaws,
  };
}

export function* workStartSteps(q: Q, itemId: string, lock = false): Steps<WorkStartRecord | null> {
  const { workStart } = q.t;
  const query = q.orm.select().from(workStart).where(eq(workStart.itemId, itemId));
  const row = yield* q.one(lock ? query.for("update") : query);
  return row ? startRecordOf(row) : null;
}

export function* bumpWorkRelationsVersionSteps(
  q: Q,
  itemId: string,
  now = Date.now(),
): Steps<void> {
  const { workStart, workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workStart)
      .set({ version: sql`${workStart.version} + 1` })
      .where(eq(workStart.itemId, itemId)),
  );
  const bumped = yield* q.all(
    q.orm
      .update(workItem)
      .set({ version: sql`${workItem.version} + 1` })
      .where(eq(workItem.id, itemId))
      .returning({ version: workItem.version, state: workItem.state, at: workAt(q) }),
  );
  const next = bumped[0];
  if (next && isAt(next, "closeout", "delivery")) {
    const { job } = q.t;
    yield* q.exec(
      q.orm
        .update(job)
        .set({ itemVersion: next.version })
        .where(
          and(
            eq(job.queue, JOB_KIND.reverify),
            inArray(job.status, ["pending", "running"]),
            isNotNull(job.itemVersion),
            sql`${job.payload} ->> 'itemId' = ${itemId}`,
          ),
        ),
    );
  }
  yield* resolveMcpStartRequestSteps(q, { itemId, resolution: "changed", resolvedBy: null, now });
}

export function* workStartForKeySteps(
  q: Q,
  workspaceId: string,
  idempotencyKey: string,
): Steps<WorkStartRecord | null> {
  const { workStart } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(workStart)
      .where(
        and(eq(workStart.workspaceId, workspaceId), eq(workStart.idempotencyKey, idempotencyKey)),
      ),
  );
  return row ? startRecordOf(row) : null;
}

/* Why: The key of work that a person started again in Paws, from finished work. */
export const FRESH_START_KEY = "session.start_fresh:";

export function* startedFreshSteps(q: Q, itemId: string): Steps<boolean> {
  return (yield* workStartSteps(q, itemId))?.idempotencyKey.startsWith(FRESH_START_KEY) === true;
}

export function* workStartsForKeyPrefixSteps(
  q: Q,
  workspaceId: string,
  prefix: string,
): Steps<WorkStartRecord[]> {
  const { workStart } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(workStart)
      .where(
        and(eq(workStart.workspaceId, workspaceId), like(workStart.idempotencyKey, `${prefix}%`)),
      ),
  );
  return rows.map(startRecordOf);
}

export type ProposedWorkScope = {
  team: WorkItemProject | null;
  project: WorkItemProject | null;
  labels: string[];
};

export type ProposedWorkInsert = {
  itemId: string;
  workspaceId: string;
  idempotencyKey: string;
  title: string;
  brief: WorkBrief;
  repository: string | null;
  issue: IssueRef | null;
  issueInstance?: string | null;
  scope?: ProposedWorkScope;
  needsApproval: boolean;
  proposedBy: string;
  proposedPriority?: ProposedPriority | null;
  /* Invariant: This work never gets a tracker issue of its own. */
  inPaws?: boolean;
  now: number;
};

function issueBranch(itemId: string, issue: IssueRef | null, instance: string | null): string {
  const key = issue && isIssueKey(issue.key) ? issue.key : itemId;
  return `paws/${instance && issue?.provider !== LINEAR_PROVIDER ? key : key.toLowerCase()}`;
}

/* Invariant: Gives unstarted work the issue that was made for it, as if it had come from there. Its text stays its own. False when it began or ended meanwhile. */
export function* linkProposedWorkSteps(
  q: Q,
  itemId: string,
  link: { issue: IssueRef; instance: string; scope: ProposedWorkScope; brief: WorkBrief },
): Steps<boolean> {
  const { workItem } = q.t;
  const { issue, instance, scope, brief } = link;
  const rows = yield* q.all(
    q.orm
      .update(workItem)
      .set({
        issueProvider: issue.provider,
        issueExternalId: issue.externalId,
        issueKey: issue.key,
        issueInstance: instance,
        issueUrl: issue.url ?? null,
        teamId: scope.team?.id ?? null,
        teamName: scope.team?.name ?? null,
        projectId: scope.project?.id ?? null,
        projectName: scope.project?.name ?? null,
        labels: scope.labels,
        branchName: issueBranch(itemId, issue, instance),
        brief,
      })
      .where(
        and(
          eq(workItem.id, itemId),
          isAtSql(q, workItem, "start"),
          isNull(workItem.issueExternalId),
        ),
      )
      .returning({ id: workItem.id }),
  );
  return rows.length > 0;
}

/* Why: Store a proposed work item and its start request. A proposed item has no session yet: its session id is its own id until it starts, and no question or conversation is stored under it. Throws WorkStartKeyTakenError when another save took the key first, so the caller's transaction rolls back and the caller reads the winner. */
export function* insertProposedWorkSteps(
  q: Q,
  input: ProposedWorkInsert,
): Steps<{ item: WorkItemRecord; start: WorkStartRecord }> {
  const { workItem, workStart } = q.t;
  const native = input.issue ? null : yield* nativeWorkItemKeySteps(q);
  yield* q.exec(
    q.orm.insert(workItem).values({
      id: input.itemId,
      delegationId: input.itemId,
      sessionId: input.itemId,
      ...(input.issue
        ? {
            issueProvider: input.issue.provider,
            issueExternalId: input.issue.externalId,
            issueKey: input.issue.key,
            issueInstance: input.issueInstance ?? null,
            ...(input.issue.url ? { issueUrl: input.issue.url } : {}),
          }
        : {}),
      ...(input.scope
        ? {
            teamId: input.scope.team?.id ?? null,
            teamName: input.scope.team?.name ?? null,
            projectId: input.scope.project?.id ?? null,
            projectName: input.scope.project?.name ?? null,
            labels: input.scope.labels,
          }
        : {}),
      title: input.title,
      state: "proposed",
      ...(native ? { pawsKey: native.pawsKey } : {}),
      branchName:
        native?.branchName ?? issueBranch(input.itemId, input.issue, input.issueInstance ?? null),
      position: 0,
      version: 0,
      createdAt: input.now,
      brief: input.brief,
      proposedPriority: input.proposedPriority ?? null,
    }),
  );
  const saved = yield* q.all(
    q.orm
      .insert(workStart)
      .values({
        itemId: input.itemId,
        workspaceId: input.workspaceId,
        idempotencyKey: input.idempotencyKey,
        mode: CODE,
        repository: input.repository,
        needsApproval: input.needsApproval ? 1 : 0,
        proposedBy: input.proposedBy,
        proposedAt: input.now,
        inPaws: input.inPaws ?? false,
      })
      .onConflictDoNothing({ target: [workStart.workspaceId, workStart.idempotencyKey] })
      .returning({ itemId: workStart.itemId }),
  );
  if (saved.length === 0) throw new WorkStartKeyTakenError();
  return {
    item: (yield* getWorkItemSteps(q, input.itemId))!,
    start: (yield* workStartSteps(q, input.itemId))!,
  };
}

/* Invariant: Change what a proposed item asks for. Every change counts as a new version of the request. When `actorId` is given, the update also requires that actor to be the proposer or a workspace admin, atomically with the version and unstarted checks. */
export function* reviseProposedWorkSteps(
  q: Q,
  itemId: string,
  patch: {
    title?: string;
    brief?: WorkBrief;
    repository?: string | null;
    proposedPriority?: ProposedPriority | null;
    actorId?: string;
  },
  expectedVersion?: number,
): Steps<boolean> {
  const { workItem, workStart, workspaceMember } = q.t;
  const actorAllowed =
    patch.actorId === undefined
      ? undefined
      : exists(
          q.orm
            .select({ one: sql`1` })
            .from(workspaceMember)
            .where(
              and(
                eq(workspaceMember.workspaceId, workStart.workspaceId),
                eq(workspaceMember.userId, patch.actorId),
                eq(workspaceMember.active, 1),
                isNull(workspaceMember.revokedAt),
                or(eq(workspaceMember.role, "admin"), eq(workStart.proposedBy, patch.actorId)),
              ),
            ),
        );
  const changed = yield* q.all(
    q.orm
      .update(workStart)
      .set({
        version: sql`${workStart.version} + 1`,
        ...(patch.repository !== undefined ? { repository: patch.repository } : {}),
      })
      .where(
        and(
          eq(workStart.itemId, itemId),
          isNull(workStart.startedAt),
          ...(expectedVersion !== undefined ? [eq(workStart.version, expectedVersion)] : []),
          ...(actorAllowed !== undefined ? [actorAllowed] : []),
          sql`EXISTS (SELECT 1 FROM ${workItem} WHERE ${workItem.id} = ${itemId} AND ${isAtSql(q, workItem, "start")})`,
        ),
      )
      .returning({ itemId: workStart.itemId }),
  );
  if (changed.length === 0) return false;
  if (
    patch.title !== undefined ||
    patch.brief !== undefined ||
    patch.proposedPriority !== undefined
  ) {
    const updated = yield* q.all(
      q.orm
        .update(workItem)
        .set({
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.brief !== undefined ? { brief: patch.brief } : {}),
          ...(patch.proposedPriority !== undefined
            ? { proposedPriority: patch.proposedPriority }
            : {}),
        })
        .where(and(eq(workItem.id, itemId), isAtSql(q, workItem, "start")))
        .returning({ id: workItem.id }),
    );
    if (updated.length === 0) return false;
  }
  return true;
}

export function* approveProposedWorkSteps(
  q: Q,
  input: { itemId: string; approvedBy: string; version: number; now: number },
): Steps<boolean> {
  const { workStart } = q.t;
  const changed = yield* q.all(
    q.orm
      .update(workStart)
      .set({ approvedBy: input.approvedBy, approvedVersion: input.version, approvedAt: input.now })
      .where(
        and(
          eq(workStart.itemId, input.itemId),
          eq(workStart.version, input.version),
          isNull(workStart.startedAt),
        ),
      )
      .returning({ itemId: workStart.itemId }),
  );
  return changed.length > 0;
}

export function* markWorkStartedSteps(
  q: Q,
  input: {
    brief: WorkBrief | null;
    itemId: string;
    version: number;
    startedBy: string;
    sessionId: string;
    now: number;
  },
): Steps<boolean> {
  const { workItem, workStart } = q.t;
  const changed = yield* q.all(
    q.orm
      .update(workStart)
      .set({
        startedBy: input.startedBy,
        startedAt: input.now,
        version: sql`${workStart.version} + 1`,
      })
      .where(
        and(
          eq(workStart.itemId, input.itemId),
          eq(workStart.version, input.version),
          isNull(workStart.startedAt),
          sql`EXISTS (SELECT 1 FROM ${workItem} WHERE ${workItem.id} = ${input.itemId} AND ${isAtSql(q, workItem, "start")})`,
        ),
      )
      .returning({ itemId: workStart.itemId }),
  );
  if (changed.length === 0) return false;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({
        sessionId: input.sessionId,
        ownerUserId: input.startedBy,
        acceptanceSnapshot: freezeAcceptance(input.brief),
      })
      .where(and(eq(workItem.id, input.itemId), isAtSql(q, workItem, "start"))),
  );
  return true;
}

export function* claimProposedWorkSteps(q: Q, itemId: string, version?: number): Steps<boolean> {
  const { workItem, workStart } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workStart)
      .set({ version: sql`${workStart.version} + 1` })
      .where(
        and(
          eq(workStart.itemId, itemId),
          isNull(workStart.startedAt),
          ...(version !== undefined ? [eq(workStart.version, version)] : []),
          sql`EXISTS (SELECT 1 FROM ${workItem} WHERE ${workItem.id} = ${itemId} AND ${isAtSql(q, workItem, "start")})`,
        ),
      )
      .returning({ itemId: workStart.itemId }),
  );
  return rows.length > 0;
}

/* Invariant: How the key of work from the New work form begins. */
export const FORM_KEY = "form-files:";

const PROPOSED_PRIORITY_RANK: Record<ProposedPriority, number> = { high: 0, normal: 1, low: 2 };

export function* proposedWorkSteps(q: Q, workspaceId: string) {
  const { workItem, workStart } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ item: workItem, start: workStart })
      .from(workStart)
      .innerJoin(workItem, eq(workItem.id, workStart.itemId))
      .where(
        and(
          eq(workStart.workspaceId, workspaceId),
          isAtSql(q, workItem, "start"),
          isNull(workStart.startedAt),
          /* Invariant: The same rule as `unfinishedForm`. */
          or(
            not(like(workStart.idempotencyKey, `${FORM_KEY}%`)),
            eq(workStart.needsApproval, 0),
            isNotNull(workStart.approvedVersion),
          ),
        ),
      )
      .orderBy(workStart.proposedAt, workStart.itemId),
  );
  return rows
    .map(({ item, start }) => {
      const brief = (item.brief as WorkBrief | null)?.issue;
      const proposedPriority: ProposedPriority =
        item.proposedPriority === "high" || item.proposedPriority === "low"
          ? item.proposedPriority
          : "normal";
      return {
        itemId: item.id,
        key: itemKeyOf(item),
        title: item.title,
        brief: brief?.description ?? "",
        acceptanceCriteria: brief?.acceptanceCriteria ?? null,
        version: start.version,
        repository: start.repository,
        proposedPriority,
        proposedBy: start.proposedBy,
        proposedAt: start.proposedAt,
      };
    })
    .sort(
      (left, right) =>
        PROPOSED_PRIORITY_RANK[left.proposedPriority] -
          PROPOSED_PRIORITY_RANK[right.proposedPriority] ||
        (left.key < right.key ? -1 : left.key > right.key ? 1 : 0) ||
        left.itemId.localeCompare(right.itemId),
    );
}

/* Why: The form saves the work first and then its files. Until they are all kept, nobody may find the work and start it. */
const unfinishedForm = (start: WorkStartRecord | null) =>
  start !== null &&
  start.idempotencyKey.startsWith(FORM_KEY) &&
  start.needsApproval &&
  start.approvedVersion === null;

export function* proposalVisibleSteps(q: Q, itemId: string, sessionIds: readonly string[]) {
  if (unfinishedForm(yield* workStartSteps(q, itemId))) return false;
  const item = yield* getWorkItemSteps(q, itemId);
  if (item?.issue?.provider === LINEAR_PROVIDER && !itemVisibleWith(item, sessionIds)) return false;
  const origins = yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId);
  for (const filed of origins) {
    const origin = yield* getWorkItemSteps(q, filed.itemId);
    if (!origin || !itemVisibleWith(origin, sessionIds)) return false;
  }
  return true;
}

export function* connectedRepositorySteps(
  q: Q,
  workspaceId: string,
  repository: string,
): Steps<RepositoryBinding | null> {
  if (isLocalRepository(repository)) {
    const folder = yield* activeLocalRepositorySteps(q, workspaceId, repository);
    return folder && localRepositoryBinding(folder.id);
  }
  const { repositoryCatalog, workspaceRepository } = q.t;
  const name = repository.toLowerCase();
  const cataloged = yield* q.one(
    q.orm
      .select({
        owner: repositoryCatalog.owner,
        repo: repositoryCatalog.repo,
        remoteUrl: repositoryCatalog.remoteUrl,
      })
      .from(repositoryCatalog)
      .where(eq(repositoryCatalog.repository, name)),
  );
  if (cataloged) return cataloged;
  const mapped = yield* q.one(
    q.orm
      .select({ repository: workspaceRepository.repository })
      .from(workspaceRepository)
      .where(
        and(
          eq(workspaceRepository.workspaceId, workspaceId),
          sql`lower(${workspaceRepository.repository}) = ${name}`,
        ),
      )
      .limit(1),
  );
  if (!mapped) return null;
  const [owner, repo] = mapped.repository.split("/");
  if (!owner || !repo) return null;
  return hostedRepository(owner, repo);
}

/* Why: Work that already has its repository goes on after the owner removed the folder. */
export function* boundRepositoryAllowedSteps(
  q: Q,
  workspaceId: string,
  binding: Pick<RepositoryBinding, "owner" | "repo">,
): Steps<boolean> {
  const id = repositoryIdOf(binding);
  if (isLocalRepository(id))
    return (yield* localRepositorySteps(q, id))?.workspaceId === workspaceId;
  return (yield* connectedRepositorySteps(q, workspaceId, id)) !== null;
}

export function* connectedRepositoriesSteps(q: Q, workspaceId: string): Steps<string[]> {
  const { repositoryCatalog, workspaceRepository } = q.t;
  const cataloged = yield* q.all(
    q.orm
      .select({ owner: repositoryCatalog.owner, repo: repositoryCatalog.repo })
      .from(repositoryCatalog),
  );
  const mapped = yield* q.all(
    q.orm
      .select({ repository: workspaceRepository.repository })
      .from(workspaceRepository)
      .where(eq(workspaceRepository.workspaceId, workspaceId)),
  );
  const names = new Map<string, string>();
  for (const { owner, repo } of cataloged)
    names.set(`${owner}/${repo}`.toLowerCase(), `${owner}/${repo}`);
  for (const { repository } of mapped) {
    const [owner, repo] = repository.split("/");
    if (owner && repo && !names.has(repository.toLowerCase()))
      names.set(repository.toLowerCase(), repository);
  }
  return [...names.values()].sort((left, right) =>
    left.toLowerCase().localeCompare(right.toLowerCase()),
  );
}

export function* workStartForItemSteps(
  q: Q,
  workspaceId: string,
  idOrKey: string,
): Steps<WorkStartRecord | null> {
  const { workItem, workStart } = q.t;
  const wanted = idOrKey.trim();
  if (wanted === "") return null;
  const row = yield* q.one(
    q.orm
      .select({ itemId: workStart.itemId })
      .from(workStart)
      .innerJoin(workItem, eq(workItem.id, workStart.itemId))
      .where(
        and(
          eq(workStart.workspaceId, workspaceId),
          or(
            eq(workItem.id, wanted),
            sql`upper(${workItem.pawsKey}) = upper(${wanted})`,
            sql`upper(${workItem.issueKey}) = upper(${wanted})`,
          ),
        ),
      )
      .limit(1),
  );
  return row ? yield* workStartSteps(q, row.itemId) : null;
}

export function* nativeWorkSteps(
  q: Q,
  workspaceId: string,
): Steps<{ item: WorkItemRecord; start: WorkStartRecord }[]> {
  const { workItem, workStart } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: workStart.itemId })
      .from(workStart)
      .innerJoin(workItem, eq(workItem.id, workStart.itemId))
      .where(and(eq(workStart.workspaceId, workspaceId), isNull(workItem.sessionKey)))
      .orderBy(workStart.proposedAt, workStart.itemId),
  );
  const found: { item: WorkItemRecord; start: WorkStartRecord }[] = [];
  for (const { itemId } of rows) {
    const item = yield* getWorkItemSteps(q, itemId);
    const start = yield* workStartSteps(q, itemId);
    if (item !== null && start !== null) found.push({ item, start });
  }
  return found;
}

export function* connectedRepositoryTeamIdsSteps(
  q: Q,
  workspaceId: string,
  repository: string,
): Steps<string[]> {
  const { workspaceRepository } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ teamId: workspaceRepository.teamId })
      .from(workspaceRepository)
      .where(
        and(
          eq(workspaceRepository.workspaceId, workspaceId),
          sql`lower(${workspaceRepository.repository}) = ${repository.toLowerCase()}`,
        ),
      )
      .orderBy(workspaceRepository.teamId),
  );
  return rows.map((row) => row.teamId);
}
