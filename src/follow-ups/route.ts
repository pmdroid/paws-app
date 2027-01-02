import { saidOf } from "../core";
import { send, readBody } from "../http-contract";
import { startContract, dismissContract } from "./http-contracts";
import {
  auditWorkspaceAccessSteps,
  filedIssueOriginsSteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  itemVisibleWith,
  type Db,
  type WorkspaceSession,
} from "../db";
import { FOLLOW_UP_DISMISS_PATH, FOLLOW_UP_START_PATH } from "../dashboard";
import { journalCaught } from "../journal";
import { dismissWork, startWork, waitNotice, type StartWorkResult } from "../work-start";
import { validWorkspaceCsrf } from "../workspace";

export type FollowUpAccess = {
  principal: { workspaceId: string; userId: string };
  session: WorkspaceSession;
  /* Invariant: The workspace origin: an unsafe request must come from it. */
  origin: string;
  sessionIds: readonly string[];
};

export type FollowUpRouteOptions = { db: Db; now?: () => number };

/* Invariant: `POST /api/follow-ups/start` with `{ itemId, version }` starts a follow-up kept in Paws, and `POST /api/follow-ups/dismiss` with `{ itemId }` closes it unstarted. The caller must see the work item that proposed it; the start command checks the caller, the version and the repository, and makes the person who starts it its owner. */
export function createFollowUpRoute(options: FollowUpRouteOptions) {
  const now = options.now ?? Date.now;
  return async function handleFollowUpRequest(
    request: Request,
    access: FollowUpAccess | undefined,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== FOLLOW_UP_START_PATH && path !== FOLLOW_UP_DISMISS_PATH) return null;
    const contract = path === FOLLOW_UP_START_PATH ? startContract : dismissContract;
    if (access === undefined) return send(contract, 401, { error: "Sign in to Paws." });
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
      return send(contract, 403, { error: "A valid CSRF token is required." });
    }
    const body = await readBody<typeof contract.request>(
      contract,
      new Request(request, { headers: { "content-type": "application/json" } }),
      25 * 1024 * 1024,
    ).catch(() => null);
    if (!body)
      return send(contract, 400, {
        error:
          path === FOLLOW_UP_START_PATH
            ? "Send the follow-up and the version you saw."
            : "Send the follow-up.",
      });
    const { itemId } = body;
    const visible = await store.run(function* (q) {
      const origins = yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId);
      for (const filed of origins) {
        const origin = yield* getWorkItemSteps(q, filed.itemId);
        if (!origin || !itemVisibleWith(origin, access.sessionIds)) return false;
      }
      return origins.length > 0;
    });
    if (!visible) return send(contract, 404, { error: "Follow-up not found." });
    const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
    let result: StartWorkResult;
    try {
      result =
        "version" in body
          ? await startWork(store, {
              actor,
              itemId,
              expectedVersion: body.version,
              now: now(),
            })
          : await dismissWork(store, { actor, itemId, now: now() });
    } catch (error) {
      journalCaught(error, "follow-ups.decide", itemId);
      return send(contract, 500, { error: "Paws could not save that. Try again." });
    }
    if (!result.ok)
      return send(contract, STATUS[result.refusal.reason], {
        error: result.refusal.message,
        reason: result.refusal.reason,
      });
    return send(contract, 200, {
      identifier: result.item.key,
      ...saidOf(result.item),
      started: result.start.startedAt !== null,
      ...(result.ok && result.waits && { waits: waitNotice(result.waits).message }),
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
  flow: 409,
  issue: 409,
} as const;
