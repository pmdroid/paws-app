import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import {
  isLocalRepository,
  repositoryIdOf,
  type LocalRepositoryId,
  type RepositoryBinding,
  type RepositoryId,
} from "../core";
import type { Q, Steps } from "./db";
import { listWorkItemRepositoriesSteps } from "./repositories";
import { auditWorkspaceAccessSteps } from "./workspace";
import { requireWorkspaceAdminSteps } from "./workspace-auth";

export type LocalRepositoryRow = {
  id: LocalRepositoryId;
  workspaceId: string;
  name: string;
  path: string;
  branch: string;
  registeredAt: number;
  removedAt: number | null;
};

// Security: A local folder has no address, and its path stays out of the binding.
export const localRepositoryBinding = (id: LocalRepositoryId): RepositoryBinding => ({
  owner: id,
  repo: "",
  remoteUrl: "",
});

export function* localRepositorySteps(q: Q, id: RepositoryId): Steps<LocalRepositoryRow | null> {
  if (!isLocalRepository(id)) return null;
  const t = q.t.localRepository;
  return (yield* q.one(q.orm.select().from(t).where(eq(t.id, id)))) ?? null;
}

/* Why: A folder that was removed takes no new work, and the items that already use it go on. */
export function* activeLocalRepositorySteps(
  q: Q,
  workspaceId: string,
  id: RepositoryId,
): Steps<LocalRepositoryRow | null> {
  const found = yield* localRepositorySteps(q, id);
  return found?.workspaceId === workspaceId && found.removedAt === null ? found : null;
}

export function* localFolderInUseSteps(q: Q, workspaceId: string, path: string): Steps<boolean> {
  const t = q.t.localRepository;
  const found = yield* q.one(
    q.orm
      .select({ id: t.id })
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), eq(t.path, path), isNull(t.removedAt))),
  );
  return found !== undefined;
}

export function* listLocalRepositoriesSteps(
  q: Q,
  workspaceId: string,
): Steps<LocalRepositoryRow[]> {
  const t = q.t.localRepository;
  return yield* q.all(
    q.orm
      .select()
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), isNull(t.removedAt)))
      .orderBy(asc(t.name), asc(t.id)),
  );
}

/* Why: Work that names no repository can use any folder of its workspace. */
export function* itemLocalRepositoriesSteps(q: Q, itemId: string): Steps<RepositoryBinding[]> {
  const { workStart } = q.t;
  const start = yield* q.one(
    q.orm
      .select({ workspaceId: workStart.workspaceId })
      .from(workStart)
      .where(eq(workStart.itemId, itemId)),
  );
  const folders = start ? yield* listLocalRepositoriesSteps(q, start.workspaceId) : [];
  return folders.map(({ id }) => localRepositoryBinding(id));
}

/* Why: People see the folder's name, never its ID. The names of removed folders stay for old work. */
export function* localRepositoryNamesSteps(
  q: Q,
  ids: readonly RepositoryId[],
): Steps<Map<RepositoryId, string>> {
  const local = [...new Set(ids.filter(isLocalRepository))];
  if (local.length === 0) return new Map();
  const t = q.t.localRepository;
  const rows = yield* q.all(
    q.orm.select({ id: t.id, name: t.name }).from(t).where(inArray(t.id, local)),
  );
  return new Map(rows.map(({ id, name }) => [id, name]));
}

export function* repositoryNameSteps(q: Q, binding: RepositoryBinding): Steps<string> {
  const id = repositoryIdOf(binding);
  return (yield* localRepositoryNamesSteps(q, [id])).get(id) ?? id;
}

/* Why: What a page about these items calls their repositories. */
export function* itemRepositoryNamesSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, string>> {
  if (itemIds.length === 0) return new Map();
  const ids = new Map(
    [...(yield* listWorkItemRepositoriesSteps(q, itemIds))].map(([item, binding]) => [
      item,
      repositoryIdOf(binding),
    ]),
  );
  const names = yield* localRepositoryNamesSteps(q, [...ids.values()]);
  return new Map([...ids].map(([item, id]) => [item, names.get(id) ?? id]));
}

export type NewLocalRepository = Omit<LocalRepositoryRow, "removedAt"> & { actorId: string };

/* Invariant: Null when it is stored. Otherwise what an active folder already uses. */
export function* addLocalRepositorySteps(
  q: Q,
  { actorId, ...row }: NewLocalRepository,
): Steps<"path" | "name" | null> {
  yield* requireWorkspaceAdminSteps(q, row.workspaceId, actorId);
  const t = q.t.localRepository;
  const stored = yield* q.all(
    q.orm.insert(t).values(row).onConflictDoNothing().returning({ id: t.id }),
  );
  if (stored.length === 0) {
    const taken = yield* q.one(
      q.orm
        .select({ id: t.id })
        .from(t)
        .where(and(eq(t.path, row.path), isNull(t.removedAt))),
    );
    return taken ? "path" : "name";
  }
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: row.workspaceId,
    userId: actorId,
    action: "local_repository.added",
    subject: row.id,
    now: row.registeredAt,
  });
  return null;
}

export function* removeLocalRepositorySteps(
  q: Q,
  input: { id: RepositoryId; workspaceId: string; actorId: string; now: number },
): Steps<boolean> {
  yield* requireWorkspaceAdminSteps(q, input.workspaceId, input.actorId);
  if (!isLocalRepository(input.id)) return false;
  const t = q.t.localRepository;
  const removed = yield* q.all(
    q.orm
      .update(t)
      .set({ removedAt: input.now })
      .where(and(eq(t.id, input.id), eq(t.workspaceId, input.workspaceId), isNull(t.removedAt)))
      .returning({ id: t.id }),
  );
  if (removed.length === 0) return false;
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.actorId,
    action: "local_repository.removed",
    subject: input.id,
    now: input.now,
  });
  return true;
}
