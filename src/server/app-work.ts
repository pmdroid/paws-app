import { isAt, saidOf } from "../core";
import { hootContracts } from "./hoot";
import { createHash } from "node:crypto";
import {
  hootWorkSteps,
  markHootWorkSteps,
  markPersonMergeSteps,
  reserveHootWrite,
  WorkStartKeyTakenError,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { dashboardIssuePath } from "../dashboard-links";
import {
  saveWorkSteps,
  startWorkSteps,
  waitNotice,
  type StartRefusal,
  type StartWait,
} from "../work-start";
import { jsonResponse } from "../webhook-body";
import type { AppActor } from "./app-links";

export type AppWorkInput = {
  requestId: string;
  title: string;
  description: string;
  repository: string | null;
};

const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const appWorkId = (value: string) => ulid.test(value);

export function appWorkInput(raw: unknown): AppWorkInput | null {
  const result = hootContracts.start.request.safeParse(raw);
  if (!result.success) return null;
  const { request_id, title, description, repository } = result.data;
  return {
    requestId: request_id,
    title: title.trim(),
    description: description.trim(),
    repository: repository ?? null,
  };
}

const refusalStatus: Record<StartRefusal["reason"], number> = {
  invalid: 400,
  repository: 400,
  actor: 403,
  not_found: 404,
  not_proposed: 409,
  approval: 409,
  changed: 409,
  flow: 409,
  issue: 409,
};

export function createAppWork(options: {
  store: Db;
  origin: string;
  app?: string;
  label: string;
  /* Security: The service credential may only read work in this workspace. */
  workspaceId: string;
}) {
  const { store, origin } = options;

  function body(item: WorkItemRecord, waits?: StartWait) {
    const notice = waits && waitNotice(waits);
    const { state, ...said } = saidOf(item);
    return {
      item_id: item.id,
      key: item.key,
      status: isAt(item, "start") ? ("not_started" as const) : state,
      ...said,
      url: origin + dashboardIssuePath(item.id),
      ...(notice && {
        waits: { message: notice.message, url: notice.path && origin + notice.path },
      }),
    };
  }

  async function start(
    actor: AppActor,
    input: AppWorkInput,
    lockGrant: (q: Q) => Steps<boolean>,
  ): Promise<Response> {
    const idempotencyKey = options.app
      ? `app:${digest([options.app, actor.workspaceId, actor.userId, input.requestId])}`
      : `hoot:${digest([actor.userId, input.requestId])}`;
    if (
      !(await reserveHootWrite(
        store,
        `work:${idempotencyKey}`,
        digest([input.title, input.description, input.repository]),
      ))
    )
      return jsonResponse({ error: "That request_id was already used for different work." }, 409);
    const startActor = { workspaceId: actor.workspaceId, userId: actor.userId };
    const steps = () =>
      store.transaction(function* (q) {
        // Security: Serialize grant revocation with creation. saveWorkSteps also checks current membership.
        if (!(yield* lockGrant(q))) return { ok: false as const, revoked: true as const };
        const now = Date.now();
        const saved = yield* saveWorkSteps(q, {
          actor: startActor,
          title: input.title,
          brief: input.description,
          repository: input.repository,
          idempotencyKey,
          now,
        });
        if (!saved.ok) return saved;
        if (
          options.app &&
          !saved.created &&
          !(yield* hootWorkSteps(q, saved.item.id, options.workspaceId, options.app))
        )
          return {
            ok: false as const,
            refusal: {
              reason: "changed" as const,
              message: "Work belongs to a different connection.",
            },
          };
        // Why: The mark lands before the start, so the work is review-only from its first turn.
        if (options.app) yield* markPersonMergeSteps(q, saved.item.id, options.app, now);
        else yield* markHootWorkSteps(q, saved.item.id, now);
        if (saved.start.startedAt !== null) return { ok: true as const, item: saved.item };
        const started = yield* startWorkSteps(q, {
          actor: startActor,
          itemId: saved.item.id,
          expectedVersion: saved.start.version,
          now,
        });
        return started;
      });
    let result;
    try {
      result = await steps();
    } catch (error) {
      if (!(error instanceof WorkStartKeyTakenError)) throw error;
      result = await steps();
    }
    if ("revoked" in result)
      return jsonResponse({ error: "A linked Paws account is required." }, 401);
    if (!result.ok)
      return jsonResponse({ error: result.refusal.message }, refusalStatus[result.refusal.reason]);
    return jsonResponse(body(result.item, "waits" in result ? result.waits : undefined));
  }

  async function status(itemId: string): Promise<Response> {
    const item = await store.run((q) => hootWorkSteps(q, itemId, options.workspaceId, options.app));
    return item
      ? jsonResponse(body(item))
      : jsonResponse(
          {
            error: `Work not found for this ${options.label} connection.`,
          },
          404,
        );
  }

  return { start, status };
}
