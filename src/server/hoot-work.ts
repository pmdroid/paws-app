import { createHash } from "node:crypto";
import {
  hootWorkSteps,
  markHootWorkSteps,
  markPersonMergeSteps,
  reserveHootWrite,
  WorkStartKeyTakenError,
  type Db,
  type WorkItemRecord,
} from "../db";
import { dashboardIssuePath } from "../dashboard-links";
import { saveWorkSteps, startWorkSteps, type StartRefusal } from "../work-start";
import { jsonResponse } from "../webhook-body";
import type { HootActor } from "./hoot-links";

export const HOOT_WORK_PATH = "/api/integrations/hoot/v1/work";

export type HootWorkInput = {
  requestId: string;
  title: string;
  description: string;
  repository: string | null;
};

const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const hex = /^[0-9a-f]{64}$/;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const hootWorkId = (value: string) => ulid.test(value);

export function hootWorkInput(raw: unknown): HootWorkInput | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const { request_id, title, description, repository } = value;
  const keys = Object.keys(value);
  if (
    !keys.every((key) => ["request_id", "title", "description", "repository"].includes(key)) ||
    typeof request_id !== "string" ||
    !hex.test(request_id) ||
    typeof title !== "string" ||
    title.length > 200 ||
    !title.trim() ||
    /\p{Cc}/u.test(title) ||
    typeof description !== "string" ||
    description.length > 20_000 ||
    !description.trim() ||
    /[^\P{Cc}\n\r\t]/u.test(description) ||
    (repository !== undefined &&
      repository !== null &&
      (typeof repository !== "string" || !REPOSITORY.test(repository)))
  )
    return null;
  return {
    requestId: request_id,
    title: title.trim(),
    description: description.trim(),
    repository: typeof repository === "string" ? repository : null,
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
};

export function createHootWork(options: {
  store: Db;
  origin: string;
  app?: string;
  /* Security: The workspace whose Hoot work the service credential may read. */
  scope: { workspaceId: string } | { organizationId: string };
}) {
  const { store, origin } = options;

  function body(item: WorkItemRecord) {
    return {
      item_id: item.id,
      key: item.key,
      status: item.state === "proposed" ? "not_started" : item.state,
      url: origin + dashboardIssuePath(item.id),
    };
  }

  async function start(actor: HootActor, input: HootWorkInput): Promise<Response> {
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
        const now = Date.now();
        const saved = yield* saveWorkSteps(q, {
          actor: startActor,
          title: input.title,
          brief: input.description,
          repository: input.repository,
          mode: "code",
          idempotencyKey,
          now,
        });
        if (!saved.ok) return saved;
        if (
          options.app &&
          !saved.created &&
          !(yield* hootWorkSteps(q, saved.item.id, options.scope, options.app))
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
        return started.ok ? { ok: true as const, item: started.item } : started;
      });
    let result;
    try {
      result = await steps();
    } catch (error) {
      if (!(error instanceof WorkStartKeyTakenError)) throw error;
      result = await steps();
    }
    if (!result.ok)
      return jsonResponse({ error: result.refusal.message }, refusalStatus[result.refusal.reason]);
    return jsonResponse(body(result.item));
  }

  async function status(itemId: string): Promise<Response> {
    const item = await store.run((q) => hootWorkSteps(q, itemId, options.scope, options.app));
    return item
      ? jsonResponse(body(item))
      : jsonResponse({ error: "Work not found for this Hoot connection." }, 404);
  }

  return { start, status };
}
