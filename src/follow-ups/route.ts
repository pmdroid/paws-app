import {
  auditWorkspaceAccessSteps,
  filedIssueOriginsSteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  type Db,
  type WorkspaceSession,
} from "../db";
import { FOLLOW_UP_DISMISS_PATH, FOLLOW_UP_START_PATH } from "../dashboard";
import { journalCaught } from "../journal";
import { workVisibleSteps } from "./visible";
import { dismissWork, startWork, type StartWorkResult } from "../work-start";
import { validWorkspaceCsrf } from "../workspace";

export type FollowUpAccess = {
  principal: { workspaceId: string; userId: string };
  session: WorkspaceSession;
  /** The workspace origin: an unsafe request must come from it. */
  origin: string;
  /** Sessions the signed-in person can see. */
  sessionIds: readonly string[];
};

export type FollowUpRouteOptions = { db: Db; now?: () => number };

/**
 * `POST /api/follow-ups/start` with `{ itemId, version }` starts a follow-up kept in Paws, and
 * `POST /api/follow-ups/dismiss` with `{ itemId }` closes it unstarted. The caller must see the
 * work item that proposed it; the start command checks the caller, the version and the
 * repository, and makes the person who starts it its owner.
 */
export function createFollowUpRoute(options: FollowUpRouteOptions) {
  const now = options.now ?? Date.now;
  return async function handleFollowUpRequest(
    request: Request,
    access: FollowUpAccess | undefined,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== FOLLOW_UP_START_PATH && path !== FOLLOW_UP_DISMISS_PATH) return null;
    if (access === undefined) return Response.json({ error: "Sign in to Paws." }, { status: 401 });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    const store = options.db;
    const { principal } = access;
    if (
      request.headers.get("origin") !== access.origin ||
      !validWorkspaceCsrf(request, access.session)
    ) {
      const audit = { ...principal, action: "access.denied", subject: path, now: now() };
      await store.run((q) => auditWorkspaceAccessSteps(q, audit));
      return Response.json({ error: "A valid CSRF token is required." }, { status: 403 });
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const itemId = body?.["itemId"];
    const version = body?.["version"];
    if (
      typeof itemId !== "string" ||
      (path === FOLLOW_UP_START_PATH && (typeof version !== "number" || !Number.isInteger(version)))
    )
      return Response.json(
        {
          error:
            path === FOLLOW_UP_START_PATH
              ? "Send the follow-up and the version you saw."
              : "Send the follow-up.",
        },
        { status: 400 },
      );
    const visible = await store.run(function* (q) {
      for (const filed of yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId)) {
        const origin = yield* getWorkItemSteps(q, filed.itemId);
        if (origin && (yield* workVisibleSteps(q, origin, access))) return true;
      }
      return false;
    });
    if (!visible) return Response.json({ error: "Follow-up not found." }, { status: 404 });
    const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
    let result: StartWorkResult;
    try {
      result =
        path === FOLLOW_UP_START_PATH
          ? await startWork(store, {
              actor,
              itemId,
              expectedVersion: version as number,
              now: now(),
            })
          : await dismissWork(store, { actor, itemId, now: now() });
    } catch (error) {
      journalCaught(error, "follow-ups.decide", itemId);
      return Response.json({ error: "Paws could not save that. Try again." }, { status: 500 });
    }
    if (!result.ok)
      return Response.json(
        { error: result.refusal.message, reason: result.refusal.reason },
        { status: STATUS[result.refusal.reason] },
      );
    return Response.json({
      identifier: result.item.key,
      state: result.item.state,
      started: result.start.startedAt !== null,
    });
  };
}

const STATUS = {
  invalid: 400,
  actor: 403,
  repository: 409,
  not_found: 404,
  not_proposed: 409,
  approval: 409,
  changed: 409,
} as const;
