import { createHash, timingSafeEqual } from "node:crypto";
import type { Db } from "../db";
import type { ConnectedApp } from "../plugins";
import { appResponse, appState } from "./app-state";
import { APP_CALLBACK_PATH } from "./hoot-integration";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter } from "../workspace";
import { createHootLinks, LINK_START, LINK_EXCHANGE, LINK_REVOKE } from "./hoot-links";
import { createHootWork, hootWorkId, hootWorkInput } from "./hoot-work";

type Installed = { app: ConnectedApp; id: string; package: string; current(): Promise<boolean> };
const fail = (status: number) =>
  jsonResponse({ error: status === 404 ? "Not found." : "Request denied." }, status);
const hash = (fields: string[]) => createHash("sha256").update(fields.join("\0")).digest();

function connect(
  store: Db,
  { app, id, package: name, current }: Installed,
  env: Record<string, string | undefined>,
  secrets: string,
) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || id === "hoot") return;
  const prefix = "PAWS_APP_" + id.toUpperCase().replaceAll("-", "_") + "_";
  const verifier = env[prefix + "TOKEN_SHA256"];
  const workspaceId = env[prefix + "WORKSPACE_ID"];
  const callback = env[prefix + "CALLBACK_URL"];
  const origin = env.PAWS_PUBLIC_URL;
  if (
    !verifier ||
    !workspaceId ||
    !callback ||
    !origin ||
    !/^[0-9a-f]{64}$/.test(verifier) ||
    !/^[a-z0-9_-]{1,64}$/i.test(workspaceId)
  )
    return;
  if (!URL.canParse(callback) || !URL.canParse(origin)) return;
  const target = new URL(callback);
  const site = new URL(origin);
  if (
    target.protocol !== "https:" ||
    site.protocol !== "https:" ||
    target.href !== target.origin + APP_CALLBACK_PATH ||
    site.href !== site.origin + "/"
  )
    return;
  const identity = [name, id, workspaceId, callback];
  const digest = Buffer.from(verifier, "hex");
  const key = hash([name, id]).toString("hex");
  const links = createHootLinks({
    store,
    config: {
      appId: id,
      workspaceId,
      callback,
      origin: site.origin,
      digest: hash([...identity, verifier]),
    },
  });
  const work = createHootWork({ store, origin: site.origin, workspaceId, app: key });
  const requests = createRateLimiter({ name: "app.request", limit: 60, windowMs: 60000 });
  const writes = createRateLimiter({ name: "app.start", limit: 12, windowMs: 60000 });
  let active = 0;
  return async (request: Request, url: URL, path: string) => {
    if (
      url.origin !== site.origin ||
      url.search ||
      (request.headers.has("origin") && request.headers.get("origin") !== site.origin)
    )
      return fail(400);
    if (!(await current())) return fail(404);
    const browser = path.startsWith("/links/authorize/");
    if (!browser) {
      const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token || !timingSafeEqual(digest, hash(["paws-app-v1", ...identity, token])))
        return fail(401);
    }
    if (active >= 8 || !requests.take(browser ? "browser" : key).allowed) return fail(429);
    active++;
    const scope = new AbortController();
    const signal = AbortSignal.any([scope.signal, request.signal, AbortSignal.timeout(15000)]);
    try {
      if (browser) return await links.browser(request, url);
      const service = [LINK_START, LINK_EXCHANGE, LINK_REVOKE].find(
        (route) => path === route.slice(route.lastIndexOf("/links/")),
      );
      if (service) return await links.service(request, service);
      const linked = await links.current(request);
      if (!linked) return fail(401);
      const { method } = request;
      if (method !== "GET" && method !== "POST") return fail(405);
      const member = async () =>
        !signal.aborted && (await current()) && (await linked.isCurrent()) && !signal.aborted;
      if (!(await member())) return fail(401);
      const body =
        method === "POST"
          ? await readBoundedJson(request, 64 * 1024, 5000).catch(() => undefined)
          : null;
      if (body === undefined) return fail(400);
      const stateKey = "app.state:" + hash([...identity, linked.actor.userId]).toString("hex");
      let started = false;
      const result = app.handle(
        { method, path, body },
        {
          member,
          async start(raw) {
            if (started || method !== "POST") return fail(403);
            started = true;
            const input = hootWorkInput(raw);
            if (!input) return fail(400);
            if (!writes.take(key).allowed) return fail(429);
            return (await member()) ? work.start(linked.actor, input) : fail(403);
          },
          async status(itemId) {
            return typeof itemId === "string" && hootWorkId(itemId) && (await member())
              ? work.status(itemId)
              : fail(404);
          },
          ...appState(store, secrets, stateKey, member),
        },
      );
      return await appResponse(signal, result);
    } catch {
      return fail(503);
    } finally {
      scope.abort();
      active--;
    }
  };
}

export function connectedAppRoutes(
  store: Db,
  installed: readonly Installed[],
  env: Record<string, string | undefined>,
  secrets: string,
) {
  const routes = new WeakMap<Installed, ReturnType<typeof connect>>();
  return (request: Request) =>
    routeApp(request, (id, url, path) => {
      const entry = installed.find((app) => app.id === id);
      if (!entry) return undefined;
      const route = routes.get(entry) ?? connect(store, entry, env, secrets);
      routes.set(entry, route);
      return route?.(request, url, path);
    });
}

export function routeApp(
  request: Request,
  handle?: (id: string, url: URL, path: string) => Promise<Response> | undefined,
) {
  const url = new URL(request.url);
  const match = /^\/api\/integrations\/([a-z][a-z0-9-]*)\/v1(\/.*)$/.exec(url.pathname);
  if (!match || match[1] === "hoot") return undefined;
  return handle?.(match[1]!, url, match[2]!) ?? Promise.resolve(fail(404));
}
