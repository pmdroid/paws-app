import type { z } from "zod";
import { readBody, send, type RouteContract } from "../http-contract";
import { notebookContracts as routes, ORIGIN } from "./http-contracts";
import {
  linearProjectTeamsSteps,
  listWorkspaceRepositoriesSteps,
  notebookChangeLabelsSteps,
  notebookOriginsSteps,
  workItemProjectsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceNotebooksSteps,
  type Db,
  type NotebookOrigin,
  type NotebookScope,
  type NotebookScopeKind,
} from "../db";
import { applyForget, previewForget } from "./forget";
import {
  NOTEBOOK_LIMITS,
  editNotebook,
  notebookChanges,
  readNotebook,
  undoNotebookChange,
  undoableChange,
} from "./notebook";

const PATH = "/api/notebooks";
const BODY_LIMIT = 64 * 1024;
const NO_STORE = { "cache-control": "no-store, private", vary: "cookie" };
const NOT_FOUND = { error: "This notebook is not available." };

type Principal = { readonly workspaceId: string; readonly userId: string };

type Viewer = {
  repositories: ReadonlySet<string>;
  teamIds: ReadonlySet<string>;
  userId: string;
  workspaceId: string;
};

type Access = { db: Db };

const ACTIONS = new Set(["edits", "undo", "forget"]);
const KINDS = new Set<string>(["repository", "project", "user"]);
const OWN_NAME = "Your notebook";

function answer(contract: RouteContract, body: unknown, status = 200) {
  const response = send(contract, status, body);
  for (const [name, value] of Object.entries(NO_STORE)) response.headers.set(name, value);
  return response;
}

async function viewerFor(access: Access, principal: Principal): Promise<Viewer | null> {
  const { workspaceId, userId } = principal;
  const found = await access.db.run(function* (q) {
    const member = yield* workspaceMemberSteps(q, workspaceId, userId);
    if (!workspaceMemberUsable(member)) return null;
    const repositories = (yield* listWorkspaceRepositoriesSteps(q, workspaceId))
      .filter((entry) => member.teamIds.includes(entry.teamId))
      .map((entry) => entry.repository);
    return { teamIds: member.teamIds, repositories };
  });
  if (found === null) return null;
  return {
    repositories: new Set(found.repositories.map((name) => name.toLowerCase())),
    teamIds: new Set(found.teamIds),
    userId,
    workspaceId,
  };
}

async function notebookAccess(
  access: Access,
  viewer: Viewer,
  scope: NotebookScope,
): Promise<string | null> {
  if (scope.workspaceId !== viewer.workspaceId) return null;
  if (scope.kind === "user") return scope.id === viewer.userId ? OWN_NAME : null;
  if (scope.kind === "repository")
    return viewer.repositories.has(scope.id.toLowerCase()) ? scope.id : null;
  if (scope.kind === "channel") return null;
  return access.db.run(function* (q) {
    const teams = yield* linearProjectTeamsSteps(q, scope.workspaceId, scope.id);
    if (!teams.some((team) => viewer.teamIds.has(team))) return null;
    const names = yield* workItemProjectsSteps(q, [scope.id]);
    return names.find((row) => row.name !== null)?.name ?? scope.id;
  });
}

async function list(access: Access, principal: Principal, now: number) {
  const viewer = await viewerFor(access, principal);
  if (viewer === null) return [];
  const stored = await access.db.run((q) => workspaceNotebooksSteps(q, viewer.workspaceId, now));
  const own =
    stored.find((notebook) => notebook.kind === "user" && notebook.id === viewer.userId) ??
    ({ kind: "user", id: viewer.userId, size: 0 } as const);
  const others = stored.filter((notebook) => notebook !== own);
  const names = await Promise.all(
    others.map((notebook) =>
      notebookAccess(access, viewer, { workspaceId: viewer.workspaceId, ...notebook }),
    ),
  );
  return [
    { ...own, name: OWN_NAME, limit: NOTEBOOK_LIMITS.user },
    ...others.flatMap((notebook, index) => {
      const name = names[index];
      return name == null ? [] : [{ ...notebook, name, limit: NOTEBOOK_LIMITS[notebook.kind] }];
    }),
  ];
}

async function visible(access: Access, principal: Principal, scope: NotebookScope) {
  const viewer = await viewerFor(access, principal);
  return viewer !== null && (await notebookAccess(access, viewer, scope)) !== null;
}

async function view(db: Db, scope: NotebookScope, now: number) {
  const [notebook, changes, origins] = await Promise.all([
    readNotebook(db, scope, now),
    notebookChanges(db, scope, 50),
    db.run((q) => notebookOriginsSteps(q, scope)),
  ]);
  const labels = await db.run((q) => notebookChangeLabelsSteps(q, origins));
  const all = [...notebook.entries, ...notebook.expired].toSorted((a, b) => (a.id < b.id ? -1 : 1));
  const expired = new Set(notebook.expired);
  return {
    kind: scope.kind,
    id: scope.id,
    revision: notebook.revision,
    size: notebook.size,
    limit: notebook.limit,
    episodicSize: notebook.episodicSize,
    episodicLimit: notebook.episodicLimit,
    entries: all.map((entry) => {
      const { id, body, updatedAt, tier, triggers, scopeGlobs, expiresAt, expiresNote } = entry;
      const meta = { tier, triggers, scopeGlobs, expiresAt, expiresNote };
      return { id, body, updatedAt, ...meta, expired: expired.has(entry) };
    }),
    origins: [
      ...origins.itemIds.map((itemId) => ({
        by: { itemId },
        label: labels.items.get(itemId) ?? itemId,
      })),
      ...origins.actorIds.map((actorId) => ({
        by: { actorId },
        label: labels.actors.get(actorId) ?? actorId,
      })),
    ],
    changes: changes.map((change) => {
      const { id, entryId, action, before, after, itemId, actorId, at } = change;
      const { beforeMeta, afterMeta } = change;
      const item = itemId === null ? null : (labels.items.get(itemId) ?? itemId);
      const actor = actorId === null ? null : (labels.actors.get(actorId) ?? null);
      const undoable = undoableChange(scope, all, change, now);
      const changed = { before, after, beforeMeta, afterMeta };
      return { id, entryId, action, ...changed, item, actor, at, undoable };
    }),
  };
}

async function forgetView(db: Db, scope: NotebookScope, by: NotebookOrigin) {
  const { revision, entries } = await previewForget(db, scope, by);
  const others = entries.flatMap((entry) => entry.others);
  const labels = await db.run((q) =>
    notebookChangeLabelsSteps(q, {
      actorIds: [...new Set(others.flatMap(({ actorId }) => actorId ?? []))],
      itemIds: [...new Set(others.flatMap(({ itemId }) => itemId ?? []))],
    }),
  );
  return {
    by,
    revision,
    entries: entries.map((entry) => ({
      ...entry,
      others: entry.others.map(({ itemId, actorId }) => ({
        item: itemId === null ? null : (labels.items.get(itemId) ?? itemId),
        actor: actorId === null ? null : (labels.actors.get(actorId) ?? null),
      })),
    })),
  };
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return "";
  }
}

async function json<S extends z.ZodType>(
  contract: RouteContract & { request: S },
  request: Request,
): Promise<z.output<S> | undefined> {
  const text = await request.text();
  if (text.length > BODY_LIMIT) return undefined;
  const input = new Request(request.url, {
    method: "POST",
    body: text,
    headers: { "content-type": "application/json" },
  });
  return readBody<S>(contract, input, BODY_LIMIT * 3).catch(() => undefined);
}

export function createNotebookHttp(options: { db: Db; now?: () => number }) {
  const { db } = options;
  const access: Access = { db };
  const now = options.now ?? Date.now;
  return async (request: Request, principal: Principal): Promise<Response | null> => {
    const path = new URL(request.url).pathname;
    if (path === PATH) {
      if (request.method !== "GET")
        return answer(routes.list, { error: "List notebooks with GET." }, 405);
      return answer(routes.list, { notebooks: await list(access, principal, now()) });
    }
    if (!path.startsWith(`${PATH}/`)) return null;
    const [kind = "", encoded = "", action, ...rest] = path.slice(PATH.length + 1).split("/");
    const id = decoded(encoded);
    const contract =
      action === "edits"
        ? routes.edits
        : action === "undo"
          ? routes.undo
          : action === "forget"
            ? request.method === "GET"
              ? routes.preview
              : routes.forget
            : routes.read;
    if (
      !KINDS.has(kind) ||
      id.length === 0 ||
      rest.length > 0 ||
      (action !== undefined && !ACTIONS.has(action))
    )
      return answer(contract, NOT_FOUND, 404);
    const scope: NotebookScope = {
      workspaceId: principal.workspaceId,
      kind: kind as NotebookScopeKind,
      id,
    };
    if (!(await visible(access, principal, scope))) return answer(contract, NOT_FOUND, 404);
    if (action === "forget" && request.method === "GET") {
      const by = ORIGIN.safeParse(Object.fromEntries(new URL(request.url).searchParams));
      if (!by.success) return answer(contract, { error: "Name one itemId or one actorId." }, 400);
      return answer(contract, await forgetView(db, scope, by.data));
    }
    if (request.method !== (action === undefined ? "GET" : "POST"))
      return answer(contract, { error: "Read with GET and change with POST." }, 405);
    if (action === undefined) return answer(contract, await view(db, scope, now()));
    const actor = { itemId: null, actorId: principal.userId, now: now() };
    let result;
    if (action === "edits") {
      const parsed = await json(routes.edits, request);
      if (!parsed) return answer(contract, { error: "Send { operations }." }, 400);
      result = await editNotebook(db, scope, parsed.operations, actor);
    } else if (action === "forget") {
      const parsed = await json(routes.forget, request);
      if (!parsed) return answer(contract, { error: "Send { by, revision, entries }." }, 400);
      result = await applyForget(db, scope, parsed, actor);
    } else {
      const parsed = await json(routes.undo, request);
      if (!parsed) return answer(contract, { error: "Send { changeId }." }, 400);
      result = await undoNotebookChange(db, scope, parsed.changeId, actor);
    }
    if (!result.ok)
      return answer(
        contract,
        {
          error: result.reason,
          operation: result.operation,
          fault: result.fault,
          notebook: await view(db, scope, now()),
        },
        409,
      );
    return answer(contract, await view(db, scope, now()));
  };
}
