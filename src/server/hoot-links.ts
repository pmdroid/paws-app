import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  clearCredentialRefreshSteps,
  CredentialUnusableError,
  openSecret,
  refreshCredential,
  sealSecret,
} from "../credentials";
import {
  pruneHootStatesSteps,
  putHootStateSteps,
  readHootStateSteps,
  replaceHootGrantSteps,
  workspaceMemberSteps,
  takeHootStateSteps,
  type Db,
  type Q,
} from "../db";
import {
  createHootLinearUser,
  HootLinearReconnect,
  type HootIssueActor,
  type HootIssueScope,
  type HootLinearToken,
} from "../linear";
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
export const LINEAR_CALLBACK = "/api/integrations/hoot/v1/links/linear/callback";
export const USER_GRANT = "x-paws-user-grant";

const TEN_MINUTES = 10 * 60_000;
const GRANT_MS = 30 * 24 * 60 * 60_000;
const refreshId = (key: string) => `hoot.user:${key}`;
const opaque = /^[A-Za-z0-9_-]{43}$/;
const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const s256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const browserVerifier = (csrf: string, state: string) =>
  createHmac("sha256", csrf).update(state).digest("base64url");
const noStore = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/** What a Hoot request creates: a Linear issue delegated to Paws, or Paws work with no issue. */
export type HootCreates = "linear_issue" | "paws_work";

export type HootConfig = {
  digest: Buffer;
  /** The Linear scope and OAuth client, or null for a setup with no Linear values. */
  linear: { scope: HootIssueScope; clientId: string } | null;
  /** The one Paws workspace a setup with no Linear values serves. Null when Linear is set. */
  workspaceId: string | null;
  creates: HootCreates;
  callback: string;
  origin: string;
};

/**
 * The Paws member behind a Hoot link. `linearUserId` is set when the link was checked against
 * Linear, and null when the setup has no Linear values.
 */
export type HootActor = { workspaceId: string; userId: string; linearUserId: string | null };

type Pending = { installation: string; state: string; challenge: string; expiresAt: number };
type Provider = Pending & { actor: HootIssueActor; sessionHash: string };
type Grant = {
  installation: string;
  actor: HootActor;
  expiresAt: number;
  lineage: string;
  /** The sealed Linear user token. Null for a link that only starts Paws work. */
  secret: string | null;
};
type Code = Grant & { challenge: string; codeExpiresAt: number };
type MemberCheck = (
  scope: HootIssueScope,
  principal: { workspaceId: string; userId: string },
  signal: AbortSignal,
) => Promise<HootIssueActor | null>;
type Principal = { workspaceId: string; userId: string };
type UserLinear = ReturnType<typeof createHootLinearUser>;

const denied = () => jsonResponse({ error: "A linked Paws account is required." }, 401);
const unavailable = () => jsonResponse({ error: "Paws cannot complete this connection." }, 503);
const redirect = (location: string) =>
  new Response(null, { status: 303, headers: { ...noStore, location } });
const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const formBody = createBodyReader({ slots: 4 });

function page(body: string, status = 200, callbackOrigin = "") {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Hoot to Paws</title><main><h1>Connect Hoot to Paws</h1>${body}</main></html>`,
    {
      status,
      headers: {
        ...noStore,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://linear.app ${callbackOrigin}`,
        "x-content-type-options": "nosniff",
      },
    },
  );
}

function one(url: URL, key: string): string | null {
  const values = url.searchParams.getAll(key);
  return values.length === 1 ? values[0]! : null;
}

/**
 * Paws's own check for a setup with no Linear values: an active member of the configured
 * workspace who may start work, by the rule the start command uses.
 */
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

export function createHootLinks(options: {
  config: HootConfig;
  store: Db;
  secretsDir: string;
  member: MemberCheck;
  destination: (scope: HootIssueScope, signal: AbortSignal) => Promise<string | null>;
  linear?: UserLinear;
}) {
  const { config, store } = options;
  const installation = config.digest.toString("hex");
  const rate = createRateLimiter({ name: "hoot.link.start", limit: 30, windowMs: 60_000 });
  const scope = config.linear?.scope ?? null;
  // A link goes through Linear only when Hoot files Linear issues. Paws work needs only the
  // signed-in Paws member's consent.
  const viaLinear = config.creates === "linear_issue" && config.linear !== null;
  const linear: UserLinear | null =
    options.linear ??
    (config.linear
      ? createHootLinearUser({
          clientId: config.linear.clientId,
          redirectUri: config.origin + LINEAR_CALLBACK,
        })
      : null);
  /**
   * The member behind a principal. With Linear set, Linear's check applies as before, including
   * the team. With no Linear values, Paws's own membership is the check.
   */
  const member = (principal: Principal, signal: AbortSignal): Promise<HootActor | null> =>
    scope
      ? options.member(scope, principal, signal)
      : pawsMember(store, config.workspaceId!, principal);
  const decrypt = (grant: Grant & { secret: string }) =>
    JSON.parse(
      openSecret(options.secretsDir, `integration:hoot:${grant.lineage}`, grant.secret),
    ) as HootLinearToken;
  const valid = (v: Pending | Grant | null, now: number) =>
    v?.installation === installation && v.expiresAt > now;

  function callback(state: string, result: { code: string } | { error: "access_denied" }) {
    const target = new URL(config.callback);
    target.search = new URLSearchParams({ ...result, state }).toString();
    return redirect(target.href);
  }
  function consent(csrf: string) {
    const form = `<form method="post"><input type="hidden" name="csrf" value="${csrf}">`;
    return viaLinear
      ? `<p>Allow Hoot to ask Paws to file and delegate issues as your signed-in Linear account in project <code>${scope!.projectId}</code>. Hoot never receives your Linear token.</p>${form}<button name="decision" value="allow">Continue to Linear</button> <button name="decision" value="deny">Decline</button></form>`
      : `<p>Allow Hoot to ask Paws to start work as you in this Paws workspace. Work Hoot starts waits for a person to merge it.</p>${form}<button name="decision" value="allow">Allow</button> <button name="decision" value="deny">Decline</button></form>`;
  }
  /** A one-time code for Hoot to exchange, sealed with the Linear token when there is one. */
  function* putCodeSteps(
    q: Q,
    input: {
      actor: HootActor;
      challenge: string;
      expiresAt: number;
      token: HootLinearToken | null;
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
      expiresAt: input.token && !input.token.refreshToken ? input.token.expiresAt : now + GRANT_MS,
      secret: input.token
        ? sealSecret(options.secretsDir, `integration:hoot:${lineage}`, JSON.stringify(input.token))
        : null,
    };
    yield* putHootStateSteps(q, "code", hash(code), row, now);
    return code;
  }
  async function approve(request: Request, publicId: string, signal: AbortSignal) {
    if (!opaque.test(publicId)) return page("<p>That request is not valid.</p>", 404);
    const requestHash = hash(publicId);
    const pending = await store.run((q) => readHootStateSteps<Pending>(q, "request", requestHash));
    if (!pending || !valid(pending, Date.now()))
      return page("<p>That request expired. Start again from Hoot.</p>", 404);
    const browser = await requestWorkspaceSession(store, request);
    if (!browser)
      return page(
        `<p><a href="${scope ? "/auth/linear" : "/dashboard"}" target="_blank" rel="noopener noreferrer">Sign in to Paws</a>, then return here and reload.</p>`,
        401,
      );
    const actor = await member(browser.principal, signal);
    if (!actor)
      return page(
        viaLinear
          ? "<p>Your Paws account cannot delegate in this project.</p>"
          : "<p>Your Paws account cannot start work in this workspace.</p>",
        403,
      );
    if (request.method === "GET") {
      // The URL ID and CSRF token are both validated URL-safe random strings.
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
    const providerState = random();
    const accepted = await store.transaction(function* (q) {
      const held = yield* takeHootStateSteps<Pending>(q, "request", requestHash);
      const now = Date.now();
      if (!held || !valid(held, now)) return false;
      if (decision[0] !== "allow") return true;
      // Paws work needs no Linear authorization: the signed-in member's consent is the link.
      if (!viaLinear)
        return yield* putCodeSteps(
          q,
          { actor, challenge: held.challenge, expiresAt: held.expiresAt, token: null },
          now,
        );
      const value: Provider = {
        ...held,
        actor: actor as HootIssueActor,
        sessionHash: browser.session.tokenHash,
      };
      yield* putHootStateSteps(q, "provider", hash(providerState), value, now);
      return true;
    });
    if (!accepted) return page("<p>That request expired. Start again from Hoot.</p>", 404);
    if (decision[0] === "deny") return callback(pending.state, { error: "access_denied" });
    if (typeof accepted === "string") return callback(pending.state, { code: accepted });
    return redirect(
      linear!.url(providerState, browserVerifier(browser.session.csrfToken, providerState)),
    );
  }

  async function providerCallback(request: Request, url: URL, signal: AbortSignal) {
    if (request.method !== "GET" || !viaLinear) return page("<p>Invalid Linear callback.</p>", 405);
    const state = one(url, "state");
    if (!state || !opaque.test(state)) return page("<p>Invalid Linear callback.</p>", 400);
    const stateHash = hash(state);
    const browser = await requestWorkspaceSession(store, request);
    const expected = await store.run((q) => readHootStateSteps<Provider>(q, "provider", stateHash));
    if (
      !browser ||
      !expected ||
      !valid(expected, Date.now()) ||
      expected.sessionHash !== browser.session.tokenHash
    )
      return page("<p>Return to Hoot and start again from the original browser.</p>", 403);
    const actor = await member(browser.principal, signal);
    if (
      !actor ||
      actor.linearUserId === null ||
      actor.linearUserId !== expected.actor.linearUserId ||
      actor.userId !== expected.actor.userId ||
      actor.workspaceId !== expected.actor.workspaceId
    )
      return page("<p>Your Paws account could not be verified.</p>", 403);
    const pending = await store.transaction((q) =>
      takeHootStateSteps<Provider>(q, "provider", stateHash),
    );
    if (!pending || !valid(pending, Date.now())) return page("<p>That request expired.</p>", 404);
    const providerCode = one(url, "code");
    if (!providerCode || providerCode.length > 4096 || url.searchParams.has("error"))
      return callback(pending.state, { error: "access_denied" });
    const received = await linear!.exchange(
      providerCode,
      browserVerifier(browser.session.csrfToken, state),
      scope!,
      actor as HootIssueActor,
      signal,
    );
    const now = Date.now();
    if (!valid(pending, now))
      return page("<p>That request expired. Start again from Hoot.</p>", 404);
    const code = await store.transaction((q) =>
      putCodeSteps(
        q,
        { actor, challenge: pending.challenge, expiresAt: pending.expiresAt, token: received },
        now,
      ),
    );
    return callback(pending.state, { code });
  }

  async function browserRoute(request: Request, url: URL, signal: AbortSignal) {
    try {
      if (url.origin !== config.origin) return page("<p>Invalid authorization origin.</p>", 400);
      if (url.pathname === LINEAR_CALLBACK) return await providerCallback(request, url, signal);
      if (url.search) return page("<p>Invalid authorization request.</p>", 400);
      return await approve(request, url.pathname.slice(LINK_APPROVE.length + 1), signal);
    } catch {
      return page(
        viaLinear
          ? "<p>Paws could not verify your Linear authorization. Start again from Hoot.</p>"
          : "<p>Paws could not complete the link. Start again from Hoot.</p>",
        503,
      );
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
        yield* clearCredentialRefreshSteps(q, refreshId(key));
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
      if (viaLinear && !(await options.destination(scope!, signal))) return unavailable();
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
        yield* putHootStateSteps(q, "request", hash(publicId), row, now);
      });
      return jsonResponse({ authorization_url: `${config.origin}${LINK_APPROVE}/${publicId}` });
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
      if (!record || !valid(record, now) || record.codeExpiresAt <= now) return false;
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

  /**
   * The linked member behind a user grant, checked again now. `token` is the Linear user token,
   * refreshed when near expiry, and null for a link that carries none: a link made for Paws work,
   * or any link while Hoot creates Paws work.
   */
  async function current(request: Request, signal: AbortSignal) {
    const bearer = request.headers.get(USER_GRANT) ?? "";
    if (!opaque.test(bearer)) return null;
    const key = hash(bearer);
    const grant = await store.run((q) => readHootStateSteps<Grant>(q, "grant", key));
    if (!grant || !valid(grant, Date.now())) return null;
    const actor = await member(grant.actor, signal);
    if (!actor || !sameMember(actor, grant.actor)) return null;
    const isOwned = (row: Grant | null): row is Grant =>
      !!row && valid(row, Date.now()) && row.lineage === grant.lineage;
    const sealed = grant.secret;
    let token = viaLinear && sealed !== null ? decrypt({ ...grant, secret: sealed }) : null;
    if (token?.refreshToken && token.expiresAt < Date.now() + 60_000) {
      try {
        token = await refreshCredential({
          db: store,
          identity: refreshId(key),
          needsRefresh: (value) => value.expiresAt < Date.now() + 60_000,
          read: function* (q) {
            signal.throwIfAborted();
            const row = yield* readHootStateSteps<Grant>(q, "grant", key);
            return isOwned(row) && row.secret !== null
              ? decrypt({ ...row, secret: row.secret })
              : null;
          },
          write: function* (q, value) {
            const row = yield* readHootStateSteps<Grant>(q, "grant", key);
            if (
              !isOwned(row) ||
              !(yield* replaceHootGrantSteps(q, key, row, {
                ...row,
                secret: sealSecret(
                  options.secretsDir,
                  `integration:hoot:${row.lineage}`,
                  JSON.stringify(value),
                ),
              }))
            )
              throw new HootLinearReconnect();
          },
          refresh: (previous, timeout) =>
            linear!.refresh(
              previous,
              scope!,
              actor as HootIssueActor,
              AbortSignal.any([signal, timeout]),
            ),
        });
      } catch (error) {
        if (
          error instanceof CredentialUnusableError ||
          error instanceof HootLinearReconnect ||
          (error instanceof Error && error.cause instanceof HootLinearReconnect)
        )
          throw new HootLinearReconnect();
        throw error;
      }
    }
    return {
      actor,
      token,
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
  return { browser: browserRoute, service, current, linear, invalidate };
}

/** The same member, and the same Linear account when the link was checked against Linear. */
const sameMember = (a: HootActor, b: HootActor) =>
  a.workspaceId === b.workspaceId && a.userId === b.userId && a.linearUserId === b.linearUserId;
