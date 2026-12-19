import { createHash, timingSafeEqual } from "node:crypto";
import { hootItemState, reserveHootIssue, type Db } from "../db";
import type { HootIssueScope, HootIssueTracker } from "../linear";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter } from "../workspace";

export const HOOT_CONNECTION_PATH = "/api/integrations/hoot/v1/connection";
export const HOOT_ISSUES_PATH = "/api/integrations/hoot/v1/issues";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
const issue = /^[A-Z][A-Z0-9_]{0,31}-([1-9][0-9]{0,9})$/;
const fail = (status: number, error: string) => jsonResponse({ error }, status);
const unavailable = () => fail(503, "Paws could not verify or complete the request.");

export function loadHootIntegration(env: Record<string, string | undefined>) {
  const {
    PAWS_HOOT_TOKEN_SHA256,
    PAWS_HOOT_ORGANIZATION_ID,
    PAWS_HOOT_TEAM_ID,
    PAWS_HOOT_PROJECT_ID,
    PAWS_HOOT_OWNER_ID,
  } = env;
  if (
    !PAWS_HOOT_TOKEN_SHA256 &&
    !PAWS_HOOT_ORGANIZATION_ID &&
    !PAWS_HOOT_TEAM_ID &&
    !PAWS_HOOT_PROJECT_ID &&
    !PAWS_HOOT_OWNER_ID
  )
    return null;
  if (
    !PAWS_HOOT_TOKEN_SHA256 ||
    !hex.test(PAWS_HOOT_TOKEN_SHA256) ||
    !PAWS_HOOT_ORGANIZATION_ID ||
    !uuid.test(PAWS_HOOT_ORGANIZATION_ID) ||
    !PAWS_HOOT_TEAM_ID ||
    !uuid.test(PAWS_HOOT_TEAM_ID) ||
    !PAWS_HOOT_PROJECT_ID ||
    !uuid.test(PAWS_HOOT_PROJECT_ID) ||
    !PAWS_HOOT_OWNER_ID ||
    !uuid.test(PAWS_HOOT_OWNER_ID)
  )
    throw new Error(
      "Configure the Hoot token digest, Linear organization, team, project and sponsor together.",
    );
  return {
    digest: Buffer.from(PAWS_HOOT_TOKEN_SHA256, "hex"),
    ownerId: PAWS_HOOT_OWNER_ID,
    scope: {
      organizationId: PAWS_HOOT_ORGANIZATION_ID,
      teamId: PAWS_HOOT_TEAM_ID,
      projectId: PAWS_HOOT_PROJECT_ID,
    },
  };
}

/** The bearer may be accepted only for this exact configured grant. */
function scopedTokenDigest(scope: HootIssueScope, ownerId: string, token: string) {
  return createHash("sha256")
    .update(
      [
        "paws-hoot-token-v1",
        scope.organizationId,
        scope.teamId,
        scope.projectId,
        ownerId,
        token,
      ].join("\0"),
    )
    .digest();
}

function identifier(value: string) {
  const match = issue.exec(value);
  return match !== null && Number(match[1]) <= 2147483647;
}

function link(raw: string | null, id: string) {
  const match = raw?.match(
    /^https:\/\/linear\.app\/([a-zA-Z0-9_-]+)\/issue\/([A-Z0-9_-]+)(?:[/?#]|$)/,
  );
  return match?.[2] === id ? `https://linear.app/${match[1]}/issue/${id}` : null;
}

function createInput(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const { request_id, title, description } = value;
  if (
    Object.keys(value).length !== 3 ||
    typeof request_id !== "string" ||
    !hex.test(request_id) ||
    typeof title !== "string" ||
    title.length > 256 ||
    !title.trim() ||
    /\p{Cc}/u.test(title) ||
    typeof description !== "string" ||
    description.length > 20_000 ||
    !description.trim() ||
    /[^\P{Cc}\n\r\t]/u.test(description)
  )
    return null;
  return { requestId: request_id, title: title.trim(), description: description.trim() };
}

export function createHootIntegration(options: {
  config: ReturnType<typeof loadHootIntegration>;
  tracker: HootIssueTracker | null;
  store: Db;
  authorize: (scope: HootIssueScope, ownerId: string, signal: AbortSignal) => Promise<boolean>;
}) {
  const { config, tracker, store } = options;
  const writes = createRateLimiter({ name: "hoot.issue.write", limit: 12, windowMs: 60_000 });
  let active = 0;
  return async (request: Request): Promise<Response> => {
    const location = new URL(request.url);
    const target = location.pathname;
    if (!config) return fail(404, "Not found.");
    if (location.protocol !== "https:") return fail(400, "This integration requires HTTPS.");
    const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (
      !token ||
      !timingSafeEqual(config.digest, scopedTokenDigest(config.scope, config.ownerId, token))
    )
      return fail(401, "A Paws integration credential is required.");
    if (location.search) return fail(400, "Query parameters are not supported.");
    if (tracker === null || active >= 8) return unavailable();

    active++;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
      if (!(await options.authorize(config.scope, config.ownerId, signal)))
        return fail(403, "The Paws integration sponsor is not authorized.");
      if (target === HOOT_CONNECTION_PATH && request.method === "GET")
        return (await tracker.destination(config.scope, signal))
          ? jsonResponse({ ok: true })
          : unavailable();
      if (target === HOOT_ISSUES_PATH && request.method === "POST") {
        const raw = await readBoundedJson(request, 64 * 1024, 5_000).catch(() => null);
        const input = createInput(raw);
        if (!input) return fail(400, "Send request_id, title and description as JSON.");
        const budget = writes.take(config.scope.organizationId);
        if (!budget.allowed)
          return Response.json(
            { error: "Too many Hoot writes. Retry shortly." },
            {
              status: 429,
              headers: {
                "cache-control": "no-store",
                "retry-after": String(budget.retryAfterSeconds),
              },
            },
          );
        const payloadDigest = createHash("sha256")
          .update(JSON.stringify([input.title, input.description]))
          .digest("hex");
        const reserved = await reserveHootIssue(
          store,
          tracker.issueId(config.scope, input.requestId),
          { ...config.scope, ownerId: config.ownerId, payloadDigest },
        );
        if (!reserved) return fail(409, "That request_id was already used for different work.");
        signal.throwIfAborted();
        return await respond(await tracker.create(config.scope, input, signal));
      }
      const key = target.startsWith(`${HOOT_ISSUES_PATH}/`)
        ? target.slice(HOOT_ISSUES_PATH.length + 1)
        : "";
      if (request.method === "GET" && identifier(key))
        return await respond(await tracker.status(config.scope, key, signal));
      if (target === HOOT_CONNECTION_PATH || target === HOOT_ISSUES_PATH || identifier(key))
        return fail(405, "Method not allowed.");
      return fail(404, "Not found.");

      async function respond(row: Awaited<ReturnType<HootIssueTracker["status"]>>) {
        if (row === null) return fail(404, "Issue not found in the approved project.");
        if (!identifier(row.identifier)) return unavailable();
        const current = await hootItemState(store, { ...config!.scope, id: row.id });
        const status =
          row.state === "completed" && current !== "merged"
            ? "completed"
            : row.state === "canceled"
              ? "cancelled"
              : !row.delegated &&
                  current !== "merged" &&
                  current !== "completed" &&
                  current !== "cancelled"
                ? "not_started"
                : (current ?? "delegated");
        return jsonResponse({
          identifier: row.identifier,
          status,
          url: link(row.url, row.identifier),
        });
      }
    } catch {
      // A failed dependency can contain issue content or secrets. Return a fixed error.
      return unavailable();
    } finally {
      active--;
    }
  };
}

/** Keep this independent of browser sign-in, cookies and onboarding dispatch. */
export function routeHootIntegration(
  request: Request,
  handle: ((request: Request) => Promise<Response>) | undefined,
) {
  const path = new URL(request.url).pathname;
  return path === HOOT_CONNECTION_PATH ||
    path === HOOT_ISSUES_PATH ||
    path.startsWith(`${HOOT_ISSUES_PATH}/`)
    ? (handle?.(request) ?? fail(404, "Not found."))
    : undefined;
}
