import { isTerminalWorkItemState, ULID_PATTERN } from "../core";
import {
  getWorkItem,
  getWorkItemFileSteps,
  workspaceMember,
  workStartSteps,
  type Db,
  type WorkItemFileRecord,
  type WorkItemRecord,
  type WorkspaceMember,
  type WorkStartRecord,
} from "../db";
import { memberSessionIds, sessionMessagePermission } from "../session-controls";
import { isWorkspaceAdmin } from "../workspace";

export type WorkFileAsker = { workspaceId: string; userId: string; role?: string };

export type WorkFilesSeen = {
  item: WorkItemRecord;
  start: WorkStartRecord | null;
  member: WorkspaceMember;
  mayMessage: boolean;
};

export type WorkFileAccess =
  | { status: "ok"; seen: WorkFilesSeen }
  | { status: "hidden" }
  | { status: "forbidden"; reason: string };

export const WORK_FILE_OBSERVER = "Observers can follow work in Paws but can't add files.";
export const WORK_FILE_NOT_OWNER =
  "Only the person who started this work and workspace admins can add files to it.";
export const WORK_FILE_NO_MESSAGES =
  "You can't send messages to this work, so you can't add files to it.";
export const WORK_FILE_CLOSED = "This work is closed, so it takes no more files.";
export const WORK_FILE_DELETE_REFUSED =
  "Only the person who added this file and workspace admins can delete it.";
export const WORK_FILE_DELETE_OUTPUT_REFUSED =
  "Only the person who started this work and workspace admins can delete the files it produced.";

const isObserver = (role: string | undefined): boolean => role === "observer";

const owner = (seen: WorkFilesSeen): string | null =>
  seen.start === null ? null : (seen.start.startedBy ?? seen.start.proposedBy);

export async function seeWorkFiles(
  store: Db,
  asker: WorkFileAsker,
  itemId: string,
  sessionIds: readonly string[] = [],
): Promise<WorkFilesSeen | null> {
  if (!ULID_PATTERN.test(itemId)) return null;
  const permission = await sessionMessagePermission(
    store,
    { itemId, startFresh: false },
    asker,
    sessionIds,
  );
  if (permission.status === "missing") return null;
  const member = await workspaceMember(store, asker.workspaceId, asker.userId);
  if (member === null) return null;
  const found =
    permission.status === "allowed" ? permission.item : await getWorkItem(store, itemId);
  if (found === null) return null;
  const start = await store.run((q) => workStartSteps(q, itemId));
  if (found.linearIssueId === null && found.sessionKey === null)
    if (start === null || start.workspaceId !== asker.workspaceId) return null;
  return { item: found, start, member, mayMessage: permission.status === "allowed" };
}

export function addWorkFilesAccess(
  asker: WorkFileAsker,
  seen: WorkFilesSeen | null,
): WorkFileAccess {
  if (seen === null) return { status: "hidden" };
  if (isObserver(asker.role) || isObserver(seen.member.role))
    return { status: "forbidden", reason: WORK_FILE_OBSERVER };
  if (!seen.mayMessage) return { status: "forbidden", reason: WORK_FILE_NO_MESSAGES };
  if (isTerminalWorkItemState(seen.item.state))
    return { status: "forbidden", reason: WORK_FILE_CLOSED };
  const native = seen.item.linearIssueId === null && seen.item.sessionKey === null;
  if (native && owner(seen) !== asker.userId && !isWorkspaceAdmin(seen.member.role))
    return { status: "forbidden", reason: WORK_FILE_NOT_OWNER };
  return { status: "ok", seen };
}

export async function deleteWorkFileAccess(
  store: Db,
  asker: WorkFileAsker,
  fileId: string,
  sessionIds: readonly string[] = [],
): Promise<WorkFileAccess & { file?: WorkItemFileRecord }> {
  if (!ULID_PATTERN.test(fileId)) return { status: "hidden" };
  const file = await store.run((q) => getWorkItemFileSteps(q, fileId));
  if (file === null) return { status: "hidden" };
  const seen = await seeWorkFiles(store, asker, file.itemId, sessionIds);
  if (seen === null) return { status: "hidden" };
  if (isObserver(asker.role) || isObserver(seen.member.role))
    return { status: "forbidden", reason: WORK_FILE_DELETE_REFUSED };
  if (isWorkspaceAdmin(seen.member.role)) return { status: "ok", seen, file };
  if (file.addedBy !== null)
    return file.addedBy === asker.userId
      ? { status: "ok", seen, file }
      : { status: "forbidden", reason: WORK_FILE_DELETE_REFUSED };
  return owner(seen) === asker.userId
    ? { status: "ok", seen, file }
    : { status: "forbidden", reason: WORK_FILE_DELETE_OUTPUT_REFUSED };
}

export async function memberMayAddWorkFiles(
  store: Db,
  member: { workspaceId: string; userId: string },
  itemId: string,
): Promise<boolean> {
  if (!ULID_PATTERN.test(itemId)) return false;
  const item = await getWorkItem(store, itemId);
  if (item === null) return false;
  const sessionIds = await memberSessionIds(store, item, member);
  const seen = await seeWorkFiles(store, member, itemId, sessionIds);
  return addWorkFilesAccess(member, seen).status === "ok";
}
