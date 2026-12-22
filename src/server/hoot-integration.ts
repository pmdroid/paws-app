import { createHash, timingSafeEqual } from "node:crypto";
import { PAWS_KEY_MAX, WORK_KEY_FORMAT } from "../core";
import { hootItemState, reserveHootWrite, type Db } from "../db";
import {
  HootLinearReconnect,
  hootUserIssueId,
  type HootIssueActor,
  type HootIssueScope,
  type HootIssueTracker,
} from "../linear";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter } from "../workspace";
import {
  createHootLinks,
  LINEAR_CALLBACK,
  LINK_APPROVE,
  LINK_EXCHANGE,
  LINK_REVOKE,
  LINK_START,
  type HootConfig,
  type HootCreates,
} from "./hoot-links";
import { createHootWork, HOOT_WORK_PATH, hootWorkId, hootWorkInput } from "./hoot-work";

export const HOOT_CONNECTION_PATH = "/api/integrations/hoot/v1/connection";
export const HOOT_LINK_CURRENT_PATH = "/api/integrations/hoot/v1/links/current";
export const HOOT_ISSUES_PATH = "/api/integrations/hoot/v1/issues";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
const fail = (status: number, error: string) => jsonResponse({ error }, status);
const unavailable = () => fail(503, "Paws could not verify or complete the request.");
const browserPath = (path: string) =>
  path === LINEAR_CALLBACK || path.startsWith(`${LINK_APPROVE}/`);
const servicePath = (path: string) =>
  path === LINK_START || path === LINK_EXCHANGE || path === LINK_REVOKE;

function httpsUrl(value: string | undefined, path: string) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" &&
      url.pathname === path &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

const workspaceIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Read the Hoot setup. With the Linear organization, team, project and client ID set, Hoot files
 * Linear issues as before, or starts Paws work when `PAWS_HOOT_CREATES` is `paws_work`. With
 * none of them set, Hoot starts Paws work in the one workspace `PAWS_HOOT_WORKSPACE_ID` names.
 */
export function loadHootIntegration(env: Record<string, string | undefined>): HootConfig | null {
  const {
    PAWS_HOOT_TOKEN_SHA256,
    PAWS_HOOT_ORGANIZATION_ID: organizationId,
    PAWS_HOOT_TEAM_ID: teamId,
    PAWS_HOOT_PROJECT_ID: projectId,
    PAWS_HOOT_CALLBACK_URL,
    PAWS_HOOT_LINEAR_CLIENT_ID: clientId,
    PAWS_HOOT_WORKSPACE_ID: workspaceId,
    PAWS_HOOT_CREATES: creates,
  } = env;
  if (
    !PAWS_HOOT_TOKEN_SHA256 &&
    !organizationId &&
    !teamId &&
    !projectId &&
    !PAWS_HOOT_CALLBACK_URL &&
    !clientId &&
    !workspaceId &&
    !creates
  )
    return null;
  const callback = httpsUrl(PAWS_HOOT_CALLBACK_URL, "/auth/paws/callback");
  const origin = httpsUrl(env.PAWS_PUBLIC_URL, "/")?.origin;
  if (creates !== undefined && creates !== "linear_issue" && creates !== "paws_work")
    throw new Error("PAWS_HOOT_CREATES must be linear_issue or paws_work.");
  if (!organizationId && !teamId && !projectId && !clientId) {
    if (
      !PAWS_HOOT_TOKEN_SHA256 ||
      !hex.test(PAWS_HOOT_TOKEN_SHA256) ||
      !workspaceId ||
      !workspaceIdPattern.test(workspaceId) ||
      creates === "linear_issue" ||
      !callback ||
      !origin
    )
      throw new Error(
        "Configure the Hoot verifier, Paws workspace ID, and exact HTTPS callback/origin together. Hoot files Linear issues only with the Linear values set.",
      );
    return {
      digest: Buffer.from(PAWS_HOOT_TOKEN_SHA256, "hex"),
      linear: null,
      workspaceId,
      creates: "paws_work",
      callback: callback.href,
      origin,
    };
  }
  if (workspaceId)
    throw new Error(
      "PAWS_HOOT_WORKSPACE_ID is only for a Hoot setup with no Linear values. With Linear, Hoot uses the workspace of the Linear organization.",
    );
  if (
    !PAWS_HOOT_TOKEN_SHA256 ||
    !hex.test(PAWS_HOOT_TOKEN_SHA256) ||
    !organizationId ||
    !uuid.test(organizationId) ||
    !teamId ||
    !uuid.test(teamId) ||
    !projectId ||
    !uuid.test(projectId) ||
    !callback ||
    !origin ||
    !clientId ||
    !/^[A-Za-z0-9_-]{8,200}$/.test(clientId)
  )
    throw new Error(
      "Configure the Hoot verifier, Linear organization, team, project and client ID, and exact HTTPS callback/origin together.",
    );
  return {
    digest: Buffer.from(PAWS_HOOT_TOKEN_SHA256, "hex"),
    linear: { scope: { organizationId, teamId, projectId }, clientId },
    workspaceId: null,
    creates: (creates ?? "linear_issue") as HootCreates,
    callback: callback.href,
    origin,
  };
}

/**
 * The verifier of the service bearer. With Linear set it binds the Linear scope as before, so
 * choosing what Hoot creates keeps the same bearer. With no Linear values it binds the workspace.
 */
function scopedTokenDigest(config: HootConfig, token: string) {
  const fields = config.linear
    ? [
        "paws-hoot-token-v2",
        config.linear.scope.organizationId,
        config.linear.scope.teamId,
        config.linear.scope.projectId,
        config.callback,
        config.linear.clientId,
        token,
      ]
    : ["paws-hoot-token-v3", config.workspaceId!, config.callback, token];
  return createHash("sha256").update(fields.join("\0")).digest();
}

function identifier(value: string) {
  const match = WORK_KEY_FORMAT.exec(value);
  return match !== null && Number(match[1]) <= PAWS_KEY_MAX;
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
  config: HootConfig;
  tracker: HootIssueTracker | null;
  store: Db;
  secretsDir: string;
  enabled: () => Promise<boolean>;
  member: (
    scope: HootIssueScope,
    principal: { workspaceId: string; userId: string },
    signal: AbortSignal,
  ) => Promise<HootIssueActor | null>;
  linear?: Parameters<typeof createHootLinks>[0]["linear"];
}) {
  const { config, tracker, store } = options;
  const scope = config.linear?.scope ?? null;
  const filesIssues = config.creates === "linear_issue";
  const links = createHootLinks({
    config,
    store,
    secretsDir: options.secretsDir,
    member: options.member,
    destination: async (destination, signal) => tracker?.destination(destination, signal) ?? null,
    ...(options.linear ? { linear: options.linear } : {}),
  });
  const work = createHootWork({
    store,
    origin: config.origin,
    scope: scope ? { organizationId: scope.organizationId } : { workspaceId: config.workspaceId! },
  });
  const writes = createRateLimiter({ name: "hoot.issue.write", limit: 12, windowMs: 60_000 });
  const budgetKey = scope?.organizationId ?? `workspace:${config.workspaceId}`;
  let active = 0;
  async function respond(row: Awaited<ReturnType<HootIssueTracker["status"]>>) {
    if (row === null || scope === null)
      return fail(404, "Issue not found in the approved project.");
    if (!identifier(row.identifier) || !uuid.test(row.id)) return unavailable();
    const current = await hootItemState(store, { ...scope, id: row.id });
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
      issue_id: row.id,
      identifier: row.identifier,
      status,
      url: link(row.url, row.identifier),
    });
  }
  function overBudget() {
    const budget = writes.take(budgetKey);
    return budget.allowed
      ? null
      : Response.json(
          { error: "Too many Hoot writes. Retry shortly." },
          {
            status: 429,
            headers: {
              "cache-control": "no-store",
              "retry-after": String(budget.retryAfterSeconds),
            },
          },
        );
  }
  return async (request: Request): Promise<Response> => {
    const location = new URL(request.url);
    const path = location.pathname;
    if (location.protocol !== "https:") return fail(400, "This integration requires HTTPS.");
    const browser = browserPath(path);
    if (!browser) {
      const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token || !timingSafeEqual(config.digest, scopedTokenDigest(config, token)))
        return fail(401, "A Paws integration credential is required.");
      if (location.search) return fail(400, "Query parameters are not supported.");
    }
    // Filing Linear issues needs the Linear tracker. Starting Paws work does not.
    if ((filesIssues && tracker === null) || active >= 8) return unavailable();
    active++;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
      if (!(await options.enabled())) return unavailable();
      if (browser) return await links.browser(request, location, signal);
      if (servicePath(path)) return await links.service(request, path, signal);
      if (path === HOOT_LINK_CURRENT_PATH) {
        if (request.method !== "GET") return fail(405, "Method not allowed.");
        const grant = await links.current(request, signal);
        if (!grant) return fail(401, "A linked Paws account is required.");
        if (filesIssues) {
          if (!grant.token) return fail(401, "Reconnect your Linear account.");
          await links.linear!.verify(grant.token, scope!, grant.actor as HootIssueActor, signal);
        }
        return (await grant.isCurrent())
          ? jsonResponse({ valid: true })
          : fail(401, filesIssues ? "Reconnect your Linear account." : "Link Hoot to Paws again.");
      }
      if (path === HOOT_CONNECTION_PATH && request.method === "GET") {
        // `creates` tells Hoot which route starts work: `/issues` or `/work`.
        if (!filesIssues) return jsonResponse({ ok: true, creates: config.creates });
        return (await tracker!.destination(scope!, signal))
          ? jsonResponse({ ok: true, creates: config.creates })
          : unavailable();
      }
      if (path === HOOT_WORK_PATH && request.method === "POST") {
        if (filesIssues)
          return fail(409, "This Paws files Linear issues for Hoot. Use the issues route.");
        const linked = await links.current(request, signal);
        if (!linked) return fail(401, "A linked Paws account is required.");
        const raw = await readBoundedJson(request, 64 * 1024, 5_000).catch(() => null);
        const input = hootWorkInput(raw);
        if (!input)
          return fail(
            400,
            "Send request_id, title, description and an optional repository as JSON.",
          );
        const limited = overBudget();
        if (limited) return limited;
        if (!(await linked.isCurrent())) return fail(401, "Link Hoot to Paws again.");
        return await work.start(linked.actor, input);
      }
      if (path === HOOT_ISSUES_PATH && request.method === "POST") {
        if (!filesIssues)
          return fail(409, "This Paws starts Paws work for Hoot. Use the work route.");
        const linked = await links.current(request, signal);
        if (!linked) return fail(401, "A linked Paws account is required.");
        if (!linked.token) return fail(401, "Reconnect your Linear account.");
        const raw = await readBoundedJson(request, 64 * 1024, 5_000).catch(() => null);
        const input = createInput(raw);
        if (!input) return fail(400, "Send request_id, title and description as JSON.");
        const limited = overBudget();
        if (limited) return limited;
        const actor = linked.actor as HootIssueActor;
        const digest = (value: unknown) =>
          createHash("sha256").update(JSON.stringify(value)).digest("hex");
        const key = hootUserIssueId(scope!, actor, input.requestId);
        if (!(await reserveHootWrite(store, key, digest([input.title, input.description]))))
          return fail(409, "That request_id was already used for different work.");
        const delegate = await tracker!.destination(scope!, signal);
        if (!delegate) return unavailable();
        const issueId = await links.linear!.create(
          linked.token,
          scope!,
          actor,
          delegate,
          input,
          signal,
          linked.isCurrent,
        );
        const accepted = await tracker!.status(scope!, issueId, signal);
        return accepted ? await respond(accepted) : unavailable();
      }
      const workId = path.startsWith(`${HOOT_WORK_PATH}/`)
        ? path.slice(HOOT_WORK_PATH.length + 1)
        : "";
      if (hootWorkId(workId))
        return request.method === "GET"
          ? await work.status(workId)
          : fail(405, "Method not allowed.");
      const key = path.startsWith(`${HOOT_ISSUES_PATH}/`)
        ? path.slice(HOOT_ISSUES_PATH.length + 1)
        : "";
      if (request.method === "GET" && identifier(key)) {
        if (!filesIssues || tracker === null)
          return fail(404, "Issue not found in the approved project.");
        return await respond(await tracker.status(scope!, key, signal));
      }
      if (
        path === HOOT_CONNECTION_PATH ||
        path === HOOT_ISSUES_PATH ||
        path === HOOT_WORK_PATH ||
        identifier(key)
      )
        return fail(405, "Method not allowed.");
      return fail(404, "Not found.");
    } catch (error) {
      if (error instanceof HootLinearReconnect) {
        await links.invalidate(request).catch(() => false);
        return fail(401, "Reconnect your Linear account.");
      }
      // Do not expose provider response text or user credentials.
      return unavailable();
    } finally {
      active--;
    }
  };
}

export function routeHootIntegration(
  request: Request,
  handle: ((request: Request) => Promise<Response>) | undefined,
) {
  const path = new URL(request.url).pathname;
  return path === HOOT_CONNECTION_PATH ||
    path === HOOT_LINK_CURRENT_PATH ||
    path === HOOT_ISSUES_PATH ||
    path.startsWith(`${HOOT_ISSUES_PATH}/`) ||
    path === HOOT_WORK_PATH ||
    path.startsWith(`${HOOT_WORK_PATH}/`) ||
    browserPath(path) ||
    servicePath(path)
    ? (handle?.(request) ?? fail(404, "Not found."))
    : undefined;
}
