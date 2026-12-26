import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  pruneHootStatesSteps,
  putHootStateSteps,
  readHootStateSteps,
  workspaceMemberSteps,
  takeHootStateSteps,
  type Db,
  type Q,
} from "../db";
import type { LinearProjectScope } from "../linear";
import { createBodyReader, jsonResponse, readBoundedJson } from "../webhook-body";
import {
  canAct,
  createRateLimiter,
  requestWorkspaceSession,
  validWorkspaceCsrf,
} from "../workspace";

export const LINK_START = "/api/integrations/hoot/v1/links/start";
export const LINK_EXCHANGE = "/api/integrations/hoot/v1/links/exchange";
export const LINK_REVOKE = "/api/integrations/hoot/v1/links/revoke";
export const LINK_APPROVE = "/api/integrations/hoot/v1/links/authorize";
export const USER_GRANT = "x-paws-user-grant";

const TEN_MINUTES = 10 * 60_000;
const GRANT_MS = 30 * 24 * 60 * 60_000;
const opaque = /^[A-Za-z0-9_-]{43}$/;
const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
// Security: A consent form issued for filing Linear issues cannot grant access to start work.
const workRequestKey = (value: string) => hash(`paws_work:${value}`);
const s256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const noStore = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export type HootConfig = {
  appId?: string;
  digest: Buffer;
  linear: { scope: LinearProjectScope; clientId: string } | null;
  workspaceId: string | null;
  creates: "paws_work" | null;
  callback: string;
  origin: string;
};

export type HootIssueActor = { workspaceId: string; userId: string; linearUserId: string };
export type HootActor = { workspaceId: string; userId: string; linearUserId: string | null };

type Pending = { installation: string; state: string; challenge: string; expiresAt: number };
type Grant = {
  installation: string;
  actor: HootActor;
  expiresAt: number;
  lineage: string;
  secret: string | null;
};
type Code = Grant & { challenge: string; codeExpiresAt: number };
type MemberCheck = (
  scope: LinearProjectScope,
  principal: { workspaceId: string; userId: string },
  signal: AbortSignal,
) => Promise<HootIssueActor | null>;
type Principal = { workspaceId: string; userId: string };
const denied = () => jsonResponse({ error: "A linked Paws account is required." }, 401);
const redirect = (location: string) =>
  new Response(null, { status: 303, headers: { ...noStore, location } });
const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const formBody = createBodyReader({ slots: 4 });

function renderPage(name: string, body: string, status = 200, callbackOrigin = "") {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect ${name} to Paws</title><main><h1>Connect ${name} to Paws</h1>${body}</main></html>`,
    {
      status,
      headers: {
        ...noStore,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${callbackOrigin}`,
        "x-content-type-options": "nosniff",
      },
    },
  );
}

function pawsMember(
  store: Db,
  workspaceId: string,
  principal: Principal,
): Promise<HootActor | null> {
  if (principal.workspaceId !== workspaceId) return Promise.resolve(null);
  return store.run(function* (q) {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    if (
      !member ||
      !canAct({ id: member.linearUserId ?? member.userId, member }, "delegate").allowed
    )
      return null;
    return { workspaceId: member.workspaceId, userId: member.userId, linearUserId: null };
  });
}

export function createHootLinks(options: { config: HootConfig; store: Db; member: MemberCheck }) {
  const { config, store } = options;
  const name = config.appId ?? "Hoot";
  const page = (body: string, status = 200, callbackOrigin = "") =>
    renderPage(name, body, status, callbackOrigin);
  const approval = config.appId
    ? `/api/integrations/${config.appId}/v1/links/authorize`
    : LINK_APPROVE;
  const installation = config.digest.toString("hex");
  const rate = createRateLimiter({ name: "hoot.link.start", limit: 30, windowMs: 60_000 });
  const scope = config.linear?.scope ?? null;
  const member = (principal: Principal, signal: AbortSignal): Promise<HootActor | null> =>
    scope
      ? options.member(scope, principal, signal)
      : pawsMember(store, config.workspaceId!, principal);
  const valid = (v: Pending | Grant | null, now: number) =>
    v?.installation === installation && v.expiresAt > now;

  function callback(state: string, result: { code: string } | { error: "access_denied" }) {
    const target = new URL(config.callback);
    target.search = new URLSearchParams({ ...result, state }).toString();
    return redirect(target.href);
  }
  function consent(csrf: string) {
    const form = `<form method="post"><input type="hidden" name="csrf" value="${csrf}">`;
    return `<p>Allow ${name} to ask Paws to start work as you in this Paws workspace. Work ${name} starts waits for a person to merge it.</p>${form}<button name="decision" value="allow">Allow</button> <button name="decision" value="deny">Decline</button></form>`;
  }
  function* putCodeSteps(
    q: Q,
    input: {
      actor: HootActor;
      challenge: string;
      expiresAt: number;
    },
    now: number,
  ) {
    const code = random();
    const lineage = random();
    const row: Code = {
      installation,
      actor: input.actor,
      lineage,
      challenge: input.challenge,
      codeExpiresAt: Math.min(input.expiresAt, now + 2 * 60_000),
      expiresAt: now + GRANT_MS,
      secret: null,
    };
    yield* putHootStateSteps(q, "code", hash(code), row, now);
    return code;
  }
  async function approve(request: Request, publicId: string, signal: AbortSignal) {
    if (!opaque.test(publicId)) return page("<p>That request is not valid.</p>", 404);
    const requestHash = workRequestKey(publicId);
    const pending = await store.run((q) => readHootStateSteps<Pending>(q, "request", requestHash));
    if (!pending || !valid(pending, Date.now()))
      return page("<p>That request expired. Start again from the app.</p>", 404);
    const browser = await requestWorkspaceSession(store, request);
    if (!browser)
      return page(
        `<p><a href="${scope ? "/auth/linear" : "/dashboard"}" target="_blank" rel="noopener noreferrer">Sign in to Paws</a>, then return here and reload.</p>`,
        401,
      );
    const actor = await member(browser.principal, signal);
    if (!actor) return page("<p>Your Paws account cannot start work in this workspace.</p>", 403);
    if (request.method === "GET") {
      const csrf = browser.session.csrfToken;
      if (!opaque.test(csrf)) return page("<p>Your session could not be verified.</p>", 403);
      return page(consent(csrf), 200, new URL(config.callback).origin);
    }
    if (
      request.method !== "POST" ||
      request.headers.get("origin") !== config.origin ||
      request.headers.get("content-type")?.split(";", 1)[0] !== "application/x-www-form-urlencoded"
    )
      return page("<p>Use the authorization form to continue.</p>", 403);
    const body = await formBody(request, 4096);
    if (body instanceof Response) return page("<p>Invalid authorization form.</p>", 400);
    const form = new URLSearchParams(body.toString("utf8"));
    const csrf = form.getAll("csrf");
    const decision = form.getAll("decision");
    const probe = new Request(config.origin, { headers: { "x-paws-csrf": csrf[0] ?? "" } });
    if (
      csrf.length !== 1 ||
      decision.length !== 1 ||
      !validWorkspaceCsrf(probe, browser.session) ||
      (decision[0] !== "allow" && decision[0] !== "deny")
    )
      return page("<p>Invalid authorization form.</p>", 403);
    const accepted = await store.transaction(function* (q) {
      const held = yield* takeHootStateSteps<Pending>(q, "request", requestHash);
      const now = Date.now();
      if (!held || !valid(held, now)) return false;
      if (decision[0] !== "allow") return true;
      return yield* putCodeSteps(
        q,
        { actor, challenge: held.challenge, expiresAt: held.expiresAt },
        now,
      );
    });
    if (!accepted) return page("<p>That request expired. Start again from the app.</p>", 404);
    return callback(
      pending.state,
      accepted === true ? { error: "access_denied" } : { code: accepted },
    );
  }

  async function browserRoute(request: Request, url: URL, signal: AbortSignal) {
    try {
      if (url.origin !== config.origin) return page("<p>Invalid authorization origin.</p>", 400);
      if (url.search) return page("<p>Invalid authorization request.</p>", 400);
      return await approve(request, url.pathname.slice(approval.length + 1), signal);
    } catch {
      return page("<p>Paws could not complete the link. Start again from the app.</p>", 503);
    }
  }

  async function invalidate(request: Request) {
    const raw = request.headers.get(USER_GRANT) ?? "";
    if (!opaque.test(raw)) return false;
    const key = hash(raw);
    return store.transaction(function* (q) {
      const active = yield* readHootStateSteps<Grant>(q, "grant", key);
      if (active && active.installation !== installation) return false;
      if (active) {
        yield* takeHootStateSteps<Grant>(q, "grant", key);
      }
      return true;
    });
  }

  async function service(request: Request, path: string, signal: AbortSignal): Promise<Response> {
    if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);
    if (path === LINK_REVOKE)
      return (await invalidate(request)) ? jsonResponse({ revoked: true }) : denied();
    const body = object(await readBoundedJson(request, 4096).catch(() => null));
    if (path === LINK_START) {
      const { state, code_challenge } = body;
      if (
        Object.keys(body).length !== 2 ||
        typeof state !== "string" ||
        !opaque.test(state) ||
        typeof code_challenge !== "string" ||
        !opaque.test(code_challenge)
      )
        return jsonResponse({ error: "State and S256 challenge are required." }, 400);
      if (!rate.take(installation).allowed) return jsonResponse({ error: "Too many links." }, 429);
      const publicId = random();
      const now = Date.now();
      const row: Pending = {
        installation,
        state,
        challenge: code_challenge,
        expiresAt: now + TEN_MINUTES,
      };
      await store.transaction(function* (q) {
        yield* pruneHootStatesSteps(q, now, GRANT_MS, TEN_MINUTES);
        yield* putHootStateSteps(q, "request", workRequestKey(publicId), row, now);
      });
      return jsonResponse({ authorization_url: `${config.origin}${approval}/${publicId}` });
    }
    const { code, code_verifier } = body;
    if (
      Object.keys(body).length !== 2 ||
      typeof code !== "string" ||
      !opaque.test(code) ||
      typeof code_verifier !== "string" ||
      !opaque.test(code_verifier)
    )
      return denied();
    const key = hash(code);
    const pending = await store.run((q) => readHootStateSteps<Code>(q, "code", key));
    const supplied = Buffer.from(s256(code_verifier));
    if (
      !pending ||
      pending.secret !== null ||
      !valid(pending, Date.now()) ||
      pending.codeExpiresAt <= Date.now() ||
      !timingSafeEqual(Buffer.from(pending.challenge), supplied)
    )
      return denied();
    const checked = await member(pending.actor, signal);
    if (!checked || !sameMember(checked, pending.actor)) return denied();
    const grant = random();
    const saved = await store.transaction(function* (q) {
      const record = yield* takeHootStateSteps<Code>(q, "code", key);
      const now = Date.now();
      if (!record || record.secret !== null || !valid(record, now) || record.codeExpiresAt <= now)
        return false;
      const value: Grant = {
        installation,
        actor: record.actor,
        expiresAt: record.expiresAt,
        lineage: record.lineage,
        secret: record.secret,
      };
      yield* putHootStateSteps(q, "grant", hash(grant), value, now);
      return true;
    });
    return saved ? jsonResponse({ user_grant: grant, expires_at: pending.expiresAt }) : denied();
  }

  async function current(request: Request, signal: AbortSignal) {
    const bearer = request.headers.get(USER_GRANT) ?? "";
    if (!opaque.test(bearer)) return null;
    const key = hash(bearer);
    const grant = await store.run((q) => readHootStateSteps<Grant>(q, "grant", key));
    if (!grant || grant.secret !== null || !valid(grant, Date.now())) return null;
    const actor = await member(grant.actor, signal);
    if (!actor || !sameMember(actor, grant.actor)) return null;
    const isOwned = (row: Grant | null): row is Grant =>
      !!row && row.secret === null && valid(row, Date.now()) && row.lineage === grant.lineage;
    return {
      actor,
      isCurrent: () =>
        store.run(function* (q) {
          const latest = yield* readHootStateSteps<Grant>(q, "grant", key);
          if (!isOwned(latest)) return false;
          const row = yield* workspaceMemberSteps(q, actor.workspaceId, actor.userId);
          if (!row) return false;
          if (actor.linearUserId === null)
            return (
              actor.workspaceId === config.workspaceId &&
              canAct({ id: row.linearUserId ?? row.userId, member: row }, "delegate").allowed
            );
          return (
            row.linearUserId === actor.linearUserId &&
            canAct({ id: actor.linearUserId, teamId: scope?.teamId, member: row }, "delegate")
              .allowed
          );
        }),
    };
  }
  return { browser: browserRoute, service, current };
}

const sameMember = (a: HootActor, b: HootActor) =>
  a.workspaceId === b.workspaceId && a.userId === b.userId && a.linearUserId === b.linearUserId;
