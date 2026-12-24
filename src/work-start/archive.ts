import { isTerminalWorkItemState } from "../core";
import {
  auditWorkspaceAccessSteps,
  getWorkItemSteps,
  itemHasOpenDecisionsSteps,
  itemInUnfinishedGroupSteps,
  itemVisibleWith,
  isNativeWorkItem,
  ownerWorkspaceSteps,
  setWorkItemArchivedSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workStartForItemSteps,
  workStartSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartRecord,
  type WorkspaceSession,
} from "../db";
import { readBoundedJson } from "../webhook-body";
import { validWorkspaceCsrf } from "../workspace";
import type { StartActor } from "./start";

export const WORK_ARCHIVE_PATH = "/api/work/archive";

type ArchiveRefusal = { status: 400 | 403 | 404 | 409; message: string; stale?: true };
type ArchiveWorkInput = {
  actor: StartActor;
  itemId: string;
  version: number;
  archived: boolean;
  sessionIds?: readonly string[];
  now?: number;
};
type ArchiveWorkResult =
  | { ok: true; item: WorkItemRecord }
  | { ok: false; refusal: ArchiveRefusal };

const refuse = (status: ArchiveRefusal["status"], message: string) =>
  ({ ok: false, refusal: { status, message } }) as const;

const ACTOR =
  "Only the person who started this work and workspace admins can archive or restore it.";
const CHANGED = "This work changed after you looked at it. Check it again first.";
const refuseStale = () =>
  ({ ok: false, refusal: { status: 409, message: CHANGED, stale: true } }) as const;
const INVALID = "Send the work item, its version and whether to archive it.";

function* resolveSteps(
  q: Q,
  actor: StartActor,
  itemId: string,
  sessionIds: readonly string[] | undefined,
): Steps<{ item: WorkItemRecord; start: WorkStartRecord | null } | null> {
  const byKey = yield* workStartForItemSteps(q, actor.workspaceId, itemId);
  const item = yield* getWorkItemSteps(q, byKey?.itemId ?? itemId, true);
  if (item === null) return null;
  const visible =
    sessionIds === undefined
      ? (yield* ownerWorkspaceSteps(q, item.id)) === actor.workspaceId
      : itemVisibleWith(item, sessionIds);
  if (!visible) return null;
  const start = byKey?.itemId === item.id ? byKey : yield* workStartSteps(q, item.id);
  return { item, start };
}

export function* archiveWorkSteps(q: Q, input: ArchiveWorkInput): Steps<ArchiveWorkResult> {
  const found = yield* resolveSteps(q, input.actor, input.itemId.trim(), input.sessionIds);
  if (found === null) return refuse(404, "Paws has no such work in this workspace.");
  const { item, start } = found;
  const member = yield* workspaceMemberSteps(q, input.actor.workspaceId, input.actor.userId);
  if (!workspaceMemberUsable(member)) return refuse(403, ACTOR);
  const starter = start?.startedBy ?? start?.proposedBy ?? null;
  if (member.role !== "admin" && (member.role !== "member" || starter !== input.actor.userId))
    return refuse(403, ACTOR);
  if (!isNativeWorkItem(item)) return refuse(409, "Only work started in Paws can be archived.");
  if ((item.archivedAt !== null) === input.archived) return { ok: true, item };
  if (item.version !== input.version) return refuseStale();
  if (!isTerminalWorkItemState(item.state))
    return refuse(409, "Only finished work can be archived.");
  if (yield* itemHasOpenDecisionsSteps(q, item.id))
    return refuse(409, "Answer this work's waiting decision before archiving it.");
  if (yield* itemInUnfinishedGroupSteps(q, item.id))
    return refuse(409, "Finish this work's group before archiving its work.");
  const now = input.now ?? Date.now();
  const version = yield* setWorkItemArchivedSteps(q, {
    itemId: item.id,
    version: input.version,
    archived: input.archived,
    now,
  });
  if (version === null) return refuseStale();
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.actor.workspaceId,
    userId: input.actor.userId,
    action: input.archived ? "work.archived" : "work.restored",
    subject: item.id,
    now,
  });
  return { ok: true, item: (yield* getWorkItemSteps(q, item.id))! };
}

export function archiveWork(store: Db, input: ArchiveWorkInput): Promise<ArchiveWorkResult> {
  return store.transaction((q) => archiveWorkSteps(q, input));
}

export type WorkArchiveAccess = {
  principal: { workspaceId: string; userId: string };
  session: WorkspaceSession;
  origin: string;
  sessionIds: readonly string[];
};

const MAX_BODY = 4 * 1024;

export function createWorkArchiveRoute(options: { db: Db; now?: () => number }) {
  const now = options.now ?? Date.now;
  return async function handleWorkArchiveRequest(
    request: Request,
    access: WorkArchiveAccess | undefined,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== WORK_ARCHIVE_PATH) return null;
    if (access === undefined) return Response.json({ error: "Sign in to Paws." }, { status: 401 });
    if (request.method !== "PUT")
      return new Response(null, { status: 405, headers: { allow: "PUT" } });
    const { principal } = access;
    if (
      request.headers.get("origin") !== access.origin ||
      !validWorkspaceCsrf(request, access.session)
    ) {
      await options.db.run((q) =>
        auditWorkspaceAccessSteps(q, {
          ...principal,
          action: "access.denied",
          subject: path,
          now: now(),
        }),
      );
      return Response.json({ error: "A valid CSRF token is required." }, { status: 403 });
    }
    const body = (await readBoundedJson(request, MAX_BODY).catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const itemId = body?.["itemId"];
    const version = body?.["version"];
    const archived = body?.["archived"];
    if (
      typeof itemId !== "string" ||
      itemId.trim() === "" ||
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 0 ||
      typeof archived !== "boolean"
    )
      return Response.json({ error: INVALID }, { status: 400 });
    const result = await archiveWork(options.db, {
      actor: { workspaceId: principal.workspaceId, userId: principal.userId },
      itemId,
      version,
      archived,
      sessionIds: access.sessionIds,
      now: now(),
    });
    if (!result.ok)
      return Response.json(
        { error: result.refusal.message, ...(result.refusal.stale ? { stale: true } : {}) },
        { status: result.refusal.status },
      );
    return Response.json({
      itemId: result.item.id,
      archived: result.item.archivedAt !== null,
      version: result.item.version,
    });
  };
}
