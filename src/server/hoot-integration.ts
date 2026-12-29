import { ContractResponseError, send } from "../http-contract";
import { hootContracts as routes, HTTP_CONTRACTS } from "./hoot";
import { createHash, timingSafeEqual } from "node:crypto";
import { appResponse, appState } from "./app-state";
import type { ConnectedApp } from "../plugins";
import { loadHootIntegration as parseHootConfig, type HootConfig } from "./hoot-settings";
import { readSetting, type Db } from "../db";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter } from "../workspace";
import {
  createHootLinks,
  LINK_APPROVE,
  LINK_EXCHANGE,
  LINK_REVOKE,
  LINK_START,
} from "./hoot-links";
import { createHootWork, HOOT_WORK_PATH, hootWorkId, hootWorkInput } from "./hoot-work";

export const HOOT_CONNECTION_PATH = routes.connection.path;
export const HOOT_LINK_CURRENT_PATH = routes.current.path;
const browserPath = (path: string) => path.startsWith(`${LINK_APPROVE}/`);
const servicePath = (path: string) =>
  path === LINK_START || path === LINK_EXCHANGE || path === LINK_REVOKE;

export const APP_CALLBACK_PATH = "/auth/paws/callback";
export const loadHootIntegration = (env: Record<string, string | undefined>) =>
  parseHootConfig(env, APP_CALLBACK_PATH);

export type HootSetup = Readonly<{ config: HootConfig | null; problem: string | null }>;

/* Invariant: Settings that can't be used never stop Paws. Hoot's paths then answer 404 and the prerequisite checks say what to do. */
export function hootSetup(env: Record<string, string | undefined>, installed: boolean): HootSetup {
  try {
    const config = loadHootIntegration(env);
    if (!config || installed) return { config, problem: null };
  } catch (error) {
    if (installed)
      return {
        config: null,
        problem: `Hoot is off. ${error instanceof Error ? error.message : "Check its settings."} Then restart Paws.`,
      };
  }
  return {
    config: null,
    problem:
      "The PAWS_HOOT settings are set, but the Hoot plugin isn't running. Its links stay saved. An admin has to install @pmdroid/paws-plugin-hoot, or see under Workspace › Plugins why it isn't running, and restart Paws.",
  };
}

function scopedTokenDigest(config: HootConfig, token: string) {
  const fields = ["paws-hoot-token-v3", config.workspaceId, config.callback, token];
  return createHash("sha256").update(fields.join("\0")).digest();
}

const revokeWarning = "integration.hoot.revokeFailed";

export async function hootChecks(store: Db, { problem }: HootSetup) {
  const rows = [];
  if (problem !== null) rows.push({ name: "Hoot", ok: false, detail: problem });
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
  secretsDir?: string;
  app: { app: ConnectedApp; current(): Promise<boolean> };
  store: Db;
}) {
  const { config, store } = options;
  const { app } = options.app;
  const links = createHootLinks({ config, store });
  const work = createHootWork({ store, origin: config.origin, workspaceId: config.workspaceId });
  const writes = createRateLimiter({ name: "hoot.issue.write", limit: 12, windowMs: 60_000 });
  const budgetKey = `workspace:${config.workspaceId}`;
  let active = 0;
  function overBudget() {
    const budget = writes.take(budgetKey);
    if (budget.allowed) return null;
    const response = send(routes.start, 429, { error: "Too many Hoot writes. Retry shortly." });
    response.headers.set("retry-after", String(budget.retryAfterSeconds));
    return response;
  }
  return async (request: Request): Promise<Response> => {
    const location = new URL(request.url);
    const path = location.pathname;
    const workId = path.startsWith(`${HOOT_WORK_PATH}/`)
      ? path.slice(HOOT_WORK_PATH.length + 1)
      : "";
    const contract = HTTP_CONTRACTS.find(
      (route) =>
        route.method === request.method &&
        (route.path === path || (route === routes.status && hootWorkId(workId))),
    );
    const fail = (status: number, error: string) =>
      contract ? send(contract, status, { error }) : jsonResponse({ error }, status);
    const unavailable = () => fail(503, "Paws could not verify or complete the request.");
    if (location.protocol !== "https:") return fail(400, "This integration requires HTTPS.");
    const browser = browserPath(path);
    if (!browser) {
      if (
        location.origin !== config.origin ||
        (request.headers.has("origin") && request.headers.get("origin") !== config.origin)
      )
        return fail(400, "Invalid integration origin.");
      const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token || !timingSafeEqual(config.digest, scopedTokenDigest(config, token)))
        return fail(401, "A Paws integration credential is required.");
      if (location.search) return fail(400, "Query parameters are not supported.");
    }
    if (active >= 8) return unavailable();
    active++;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
      const installed = () => options.app.current();
      if (!(await installed())) return fail(404, "Not found.");
      if (browser) return await links.browser(request, location);
      if (servicePath(path)) {
        const result = await links.service(request, path);
        return contract ? send(contract, result.status, await result.json()) : result;
      }
      const { method } = request;
      if (
        path === HOOT_LINK_CURRENT_PATH ||
        path === HOOT_CONNECTION_PATH ||
        path === HOOT_WORK_PATH ||
        hootWorkId(workId)
      ) {
        if (method !== "GET" && method !== "POST") return fail(405, "Method not allowed.");
        const starting = path === HOOT_WORK_PATH && method === "POST";
        const grant =
          starting || path === HOOT_LINK_CURRENT_PATH ? await links.current(request) : null;
        if ((starting || (path === HOOT_LINK_CURRENT_PATH && method === "GET")) && !grant)
          return fail(401, "A linked Paws account is required.");
        const body = starting
          ? await readBoundedJson(request, 64 * 1024, 5000).catch(() => null)
          : null;
        const input = starting ? hootWorkInput(body) : null;
        if (starting) {
          if (!input)
            return fail(
              400,
              "Send request_id, title, description and an optional repository as JSON.",
            );
          const limited = overBudget();
          if (limited) return limited;
        }
        let open = true;
        let used = false;
        const member = async () =>
          open &&
          !signal.aborted &&
          !!grant &&
          (await installed()) &&
          (await grant.isCurrent()) &&
          open &&
          !signal.aborted;
        try {
          const response = app.handle(
            { method, path: path.slice("/api/integrations/hoot/v1".length), body },
            {
              member,
              async start() {
                if (used || !input || !grant)
                  return fail(403, "A linked Paws account is required.");
                used = true;
                if (!(await member())) return fail(401, "Link Hoot to Paws again.");
                return work.start(grant.actor, input);
              },
              async status(id) {
                return open &&
                  method === "GET" &&
                  id === workId &&
                  hootWorkId(workId) &&
                  (await installed()) &&
                  open &&
                  !signal.aborted
                  ? work.status(workId)
                  : fail(404, "Not found.");
              },
              ...appState(
                store,
                options.secretsDir,
                "app.state:" +
                  createHash("sha256")
                    .update(JSON.stringify(["hoot", budgetKey, grant?.actor.userId]))
                    .digest("hex"),
                member,
              ),
            },
          );
          return await appResponse(signal, response, contract);
        } finally {
          open = false;
        }
      }
      return fail(404, "Not found.");
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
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
    path === HOOT_WORK_PATH ||
    path.startsWith(`${HOOT_WORK_PATH}/`) ||
    browserPath(path) ||
    servicePath(path)
    ? (handle?.(request) ?? jsonResponse({ error: "Not found." }, 404))
    : undefined;
}
