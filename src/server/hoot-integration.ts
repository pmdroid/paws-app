import { createHash, timingSafeEqual } from "node:crypto";
import { openSecret } from "../credentials";
import {
  hootItemState,
  wasHootIssue,
  takeHootSignInsSteps,
  readSetting,
  claimSettingSteps,
  deleteSettingSteps,
  type Db,
} from "../db";
import {
  linearIssueLink,
  isHootIssueIdentifier,
  type HootIssueActor,
  type LinearProjectScope,
  type LinearProjectIssues,
} from "../linear";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter } from "../workspace";
import {
  createHootLinks,
  LINK_APPROVE,
  LINK_EXCHANGE,
  LINK_REVOKE,
  LINK_START,
  type HootConfig,
} from "./hoot-links";
import { createHootWork, HOOT_WORK_PATH, hootWorkId, hootWorkInput } from "./hoot-work";

export const HOOT_CONNECTION_PATH = "/api/integrations/hoot/v1/connection";
export const HOOT_LINK_CURRENT_PATH = "/api/integrations/hoot/v1/links/current";
export const HOOT_ISSUES_PATH = "/api/integrations/hoot/v1/issues";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
const fail = (status: number, error: string) => jsonResponse({ error }, status);
const unavailable = () => fail(503, "Paws could not verify or complete the request.");
const browserPath = (path: string) => path.startsWith(`${LINK_APPROVE}/`);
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
    throw new Error("Set PAWS_HOOT_CREATES to paws_work.");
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
        "Configure the Hoot verifier, Paws workspace ID, and exact HTTPS callback/origin together.",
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
    creates: creates === "paws_work" ? creates : null,
    callback: callback.href,
    origin,
  };
}

// Security: Old service bearers bind these exact fields. Dropping one would widen their scope.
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

const hootDisabled =
  "Hoot no longer files Linear issues. Set PAWS_HOOT_CREATES=paws_work and restart Paws.";

const revokeWarning = "integration.hoot.revokeFailed";

export async function retireHootSignIns(store: Db, secretsDir: string, send = fetch) {
  const { saved, claimed } = await store.transaction(function* (q) {
    const signIns = yield* takeHootSignInsSteps(q);
    // Why: If startup stops after local deletion, the next process must still report unconfirmed revocations.
    const pending =
      signIns.length > 0 && (yield* claimSettingSteps(q, revokeWarning, "true", Date.now()));
    return { saved: signIns, claimed: pending };
  });
  if (!saved.length) return;
  const deadline = AbortSignal.timeout(10_000);
  async function revoke(token: string, hint: string) {
    for (let attempt = 0; attempt < 2 && !deadline.aborted; attempt++) {
      const result = await send("https://api.linear.app/oauth/revoke", {
        method: "POST",
        redirect: "error",
        body: new URLSearchParams({ token, token_type_hint: hint }),
        signal: AbortSignal.any([deadline, AbortSignal.timeout(2000)]),
      }).catch(() => null);
      void result?.body?.cancel().catch(() => undefined);
      if (result?.ok) return true;
    }
    return false;
  }
  async function retire({ lineage, secret }: (typeof saved)[number]) {
    try {
      const { accessToken, refreshToken } = JSON.parse(
        openSecret(secretsDir, `integration:hoot:${lineage}`, secret),
      );
      const refreshed = !refreshToken || (await revoke(refreshToken, "refresh_token"));
      return (await revoke(accessToken, "access_token")) && refreshed;
    } catch {
      return false;
    }
  }
  let ok = true;
  for (let i = 0; i < saved.length; i += 4) {
    if (!(await Promise.all(saved.slice(i, i + 4).map(retire))).every(Boolean)) ok = false;
  }
  if (claimed && ok) await store.transaction((q) => deleteSettingSteps(q, revokeWarning));
}

export async function hootChecks(store: Db, config: HootConfig | null) {
  const rows = [];
  if (config?.creates === null) rows.push({ name: "Hoot", ok: false, detail: hootDisabled });
  if (await readSetting(store, revokeWarning))
    rows.push({
      name: "Hoot sign-ins",
      ok: false,
      detail:
        "Paws deleted saved Hoot tokens but could not confirm every revocation. Remove Hoot from authorized apps in Linear.",
    });
  return rows;
}

export function createHootIntegration(options: {
  config: HootConfig;
  tracker: LinearProjectIssues | null;
  store: Db;
  enabled: () => Promise<boolean>;
  member: (
    scope: LinearProjectScope,
    principal: { workspaceId: string; userId: string },
    signal: AbortSignal,
  ) => Promise<HootIssueActor | null>;
}) {
  const { config, tracker, store } = options;
  const scope = config.linear?.scope ?? null;
  const links = createHootLinks({ config, store, member: options.member });
  const work = createHootWork({
    store,
    origin: config.origin,
    scope: scope ? { organizationId: scope.organizationId } : { workspaceId: config.workspaceId! },
  });
  const writes = createRateLimiter({ name: "hoot.issue.write", limit: 12, windowMs: 60_000 });
  const budgetKey = scope?.organizationId ?? `workspace:${config.workspaceId}`;
  let active = 0;
  async function respond(row: Awaited<ReturnType<LinearProjectIssues["status"]>>) {
    if (row === null || scope === null || !(await wasHootIssue(store, row.id)))
      return fail(404, "Issue not found in the approved project.");
    if (!isHootIssueIdentifier(row.identifier) || !uuid.test(row.id)) return unavailable();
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
      url: linearIssueLink(row.url, row.identifier),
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
    if (path === HOOT_ISSUES_PATH && request.method === "POST")
      return fail(409, "Hoot no longer files Linear issues. Use the work route.");
    const key = path.startsWith(`${HOOT_ISSUES_PATH}/`)
      ? path.slice(HOOT_ISSUES_PATH.length + 1)
      : "";
    const statusRead = request.method === "GET" && isHootIssueIdentifier(key);
    if (!config.creates && !statusRead) return fail(409, hootDisabled);
    if (active >= 8) return unavailable();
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
        return (await grant.isCurrent())
          ? jsonResponse({ valid: true })
          : fail(401, "Link Hoot to Paws again.");
      }
      if (path === HOOT_CONNECTION_PATH && request.method === "GET") {
        return jsonResponse({ ok: true, creates: config.creates });
      }
      if (path === HOOT_WORK_PATH && request.method === "POST") {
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
      const workId = path.startsWith(`${HOOT_WORK_PATH}/`)
        ? path.slice(HOOT_WORK_PATH.length + 1)
        : "";
      if (hootWorkId(workId))
        return request.method === "GET"
          ? await work.status(workId)
          : fail(405, "Method not allowed.");
      if (statusRead) {
        if (!scope || !tracker) return fail(404, "Issue not found in the approved project.");
        return await respond(await tracker.status(scope, key, signal));
      }
      if (
        path === HOOT_CONNECTION_PATH ||
        path === HOOT_ISSUES_PATH ||
        path === HOOT_WORK_PATH ||
        isHootIssueIdentifier(key)
      )
        return fail(405, "Method not allowed.");
      return fail(404, "Not found.");
    } catch {
      // Security: Do not expose provider response text or user credentials.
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
