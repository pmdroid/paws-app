import { createHash, timingSafeEqual } from "node:crypto";
import type { Db } from "../db";
import { ContractResponseError, send } from "../http-contract";
import { appResponse, appState } from "./app-state";
import {
  appHash,
  configureApp,
  type AppRegistration,
  type AppEnvironment,
} from "./app-configuration";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter } from "../workspace";
import { createAppLinks, LINK_START, LINK_EXCHANGE, LINK_REVOKE } from "./app-links";
import { createAppWork, appWorkId, appWorkInput } from "./app-work";
import { hootContracts as routes, HTTP_CONTRACTS } from "./hoot";

const missing = () => jsonResponse({ error: "Not found." }, 404);
const servicePaths = [LINK_START, LINK_EXCHANGE, LINK_REVOKE];

function connect(store: Db, entry: AppRegistration, env: AppEnvironment, secrets?: string) {
  const { app, current } = entry;
  const { config } = configureApp(entry, env);
  if (!config) return;
  const { origin, workspaceId, scope, appKey } = config;
  const compatible = appKey === undefined;
  const key = appKey ?? `workspace:${workspaceId}`;
  const links = createAppLinks({ store, config });
  const work = createAppWork({ store, origin, workspaceId, app: appKey, label: config.label });
  const requests = createRateLimiter({ name: "app.request", limit: 60, windowMs: 60_000 });
  const writes = createRateLimiter({ name: "app.start", limit: 12, windowMs: 60_000 });
  let active = 0;
  return async (request: Request, url: URL, path: string) => {
    const { method } = request;
    const workId = path.startsWith("/work/") ? path.slice("/work/".length) : "";
    const contract = compatible
      ? HTTP_CONTRACTS.find(
          (route) =>
            route.method === method &&
            (route.path === url.pathname || (route === routes.status && appWorkId(workId))),
        )
      : undefined;
    const fail = (status: number, error = "Request denied.") =>
      contract
        ? send(contract, status, { error })
        : jsonResponse({ error: compatible ? error : "Request denied." }, status);
    const unavailable = () => fail(503, "Paws could not verify or complete the request.");
    const browser = path.startsWith("/links/authorize/");
    if (url.protocol !== "https:") return fail(400, "This integration requires HTTPS.");
    if (!browser || !compatible) {
      if (
        url.origin !== origin ||
        (request.headers.has("origin") && request.headers.get("origin") !== origin)
      )
        return fail(400, "Invalid integration origin.");
      if (!compatible && url.search) return fail(400);
    }
    if (!browser) {
      const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token || !timingSafeEqual(config.verifier, appHash([...scope, token])))
        return fail(401, "A Paws integration credential is required.");
      if (url.search) return fail(400, "Query parameters are not supported.");
    }
    if (active >= 8) return compatible ? unavailable() : fail(429);
    if (!compatible && !requests.take(browser ? "browser" : key).allowed) return fail(429);
    active++;
    const operation = new AbortController();
    const signal = AbortSignal.any([operation.signal, request.signal, AbortSignal.timeout(15_000)]);
    try {
      if (!(await current())) return missing();
      if (browser) return await links.browser(request, url);
      if (servicePaths.includes(path)) {
        const result = await links.service(request, path);
        return contract ? send(contract, result.status, await result.json()) : result;
      }

      // Security: Only the original service may check its connection or its own work without a member grant.
      if (compatible && !contract) {
        if (
          path === "/connection" ||
          path === "/links/current" ||
          path === "/work" ||
          appWorkId(workId)
        )
          return fail(405, "Method not allowed.");
        return missing();
      }
      const serviceOnly = contract === routes.connection || contract === routes.status;
      const linked = serviceOnly ? null : await links.current(request);
      const member = async () =>
        !!linked &&
        !signal.aborted &&
        (await current()) &&
        (await linked.isCurrent()) &&
        !signal.aborted;
      if (!serviceOnly && !(await member())) return fail(401, "A linked Paws account is required.");
      if (method !== "GET" && method !== "POST") return fail(405);
      const body =
        method === "POST"
          ? await readBoundedJson(request, 64 * 1024, 5000).catch(() => undefined)
          : null;
      const input = contract === routes.start ? appWorkInput(body) : null;
      if (body === undefined || (contract === routes.start && !input))
        return fail(400, "Send request_id, title, description and an optional repository as JSON.");
      if (input) {
        const budget = writes.take(key);
        if (!budget.allowed) {
          const response = fail(429, `Too many ${config.label} writes. Retry shortly.`);
          response.headers.set("retry-after", String(budget.retryAfterSeconds));
          return response;
        }
      }
      const stateKey =
        "app.state:" +
        (compatible
          ? createHash("sha256")
              .update(JSON.stringify([config.id, key, linked?.actor.userId]))
              .digest("hex")
          : appHash([...scope.slice(1), linked!.actor.userId]).toString("hex"));
      let started = false;
      const result = app.handle(
        { method, path, body },
        {
          member,
          async start(raw) {
            if (!linked || started || method !== "POST")
              return fail(403, "A linked Paws account is required.");
            started = true;
            // Security: The deployed work route can start only the exact body checked by the host.
            const requestInput = input ?? appWorkInput(raw);
            if (!requestInput) return fail(400);
            if (!input && !writes.take(key).allowed) return fail(429);
            if (!(await member()))
              return fail(compatible ? 401 : 403, `Link ${config.label} to Paws again.`);
            return work.start(linked.actor, requestInput, linked.lockGrant);
          },
          async status(itemId) {
            if (typeof itemId !== "string" || !appWorkId(itemId)) return missing();
            const allowed = compatible
              ? contract === routes.status &&
                itemId === workId &&
                (await current()) &&
                !signal.aborted
              : await member();
            return allowed ? work.status(itemId) : missing();
          },
          ...appState(store, secrets, stateKey, member),
        },
      );
      return await appResponse(signal, result, contract);
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
      return unavailable();
    } finally {
      operation.abort();
      active--;
    }
  };
}

export function connectedAppRoutes(
  store: Db,
  installed: readonly AppRegistration[],
  env: AppEnvironment,
  secrets?: string,
) {
  // Invariant: Live package changes replace the registration object and leave other apps' limits intact.
  const handlers = new WeakMap<AppRegistration, ReturnType<typeof connect>>();
  return (request: Request) =>
    routeApp(request, (id, url, path) => {
      const matches = installed.filter((app) => app.id === id);
      const entry = matches[0];
      if (!entry || matches.length !== 1) return undefined;
      if (entry.app.setup && entry.app.setup.route !== `/api/integrations/${id}/v1`)
        return undefined;
      if (!handlers.has(entry)) handlers.set(entry, connect(store, entry, env, secrets));
      return handlers.get(entry)?.(request, url, path);
    });
}

export function routeApp(
  request: Request,
  handle?: (id: string, url: URL, path: string) => Promise<Response> | undefined,
) {
  const url = new URL(request.url);
  const match = /^\/api\/integrations\/([a-z][a-z0-9-]*)\/v1(\/.*)$/.exec(url.pathname);
  if (!match) return undefined;
  return handle?.(match[1]!, url, match[2]!) ?? Promise.resolve(missing());
}
