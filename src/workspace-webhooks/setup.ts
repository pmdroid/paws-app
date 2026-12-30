import { readBody, send } from "../http-contract";
import { webhookContracts as routes } from "./http-contracts";
import { networkFor } from "../network";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { ulid, ULID_PATTERN } from "../core";
import { sealSecret } from "../credentials";
import {
  auditWorkspaceAccessSteps,
  changeWorkspaceWebhooksSteps,
  readSettingSteps,
  updateSettingSteps,
  webhookProjectOptionsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceWebhooksSteps,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_MAX_SUBSCRIPTIONS,
  type Db,
  type Q,
  type WebhookEventType,
  type WebhookSubscription,
} from "../db";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter, isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { reveal, secretName } from "./subscription-view";
import { postWebhook, webhookUrl, type DeliveryTransport } from "./transport";

export const WEBHOOK_SETUP_SETTINGS_PATH = "/api/settings/webhooks/setup";
export const WEBHOOK_SETUP_REDEEM_PATH = "/api/webhook-setup/v1/redeem";

const TTL_MS = 10 * 60_000;
const CHALLENGE_LEASE_MS = 15_000;
const tokenPattern = /^Bearer paws-whs1\.([0-9A-HJKMNP-TV-Z]{26})\.([A-Za-z0-9_-]{43})$/;
const secretPattern = /^[0-9a-f]{64}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const match = (a: string, b: string) =>
  timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
const key = (workspaceId: string) => `workspace.webhooks.setup:${workspaceId}`;
const refuse = (message: string, status: number) => send(routes.redeem, status, { error: message });
const invalid = () => refuse("Webhook setup code is missing, invalid, or expired.", 401);
const race = () =>
  refuse("Webhook setup changed or is already being verified. Retry the same request.", 409);
const limit = createRateLimiter({
  name: "workspace.webhook-setup.ip",
  limit: 20,
  windowMs: 60_000,
});
const verifyLimit = createRateLimiter({
  name: "workspace.webhook-setup.verify",
  limit: 12,
  windowMs: 60_000,
});
const mintLimit = createRateLimiter({
  name: "workspace.webhook-setup.mint",
  limit: 10,
  windowMs: 60_000,
});

type Binding = {
  id: string;
  url: string;
  secretHash: string;
  lease: { id: string; until: number } | null;
  completed: boolean;
};
type Grant = {
  tokenHash: string;
  issuer: string;
  projectId: string | null;
  events: WebhookEventType[];
  origin: string | null;
  expiresAt: number;
  binding?: Binding;
};
type Options = { store: Db; secretsDir: string; now?: () => number; transport?: DeliveryTransport };

function decoded(value: string | null): Grant | null {
  return value ? (JSON.parse(value) as Grant | null) : null;
}

export function* webhookSetupViewSteps(q: Q, workspaceId: string, now: number) {
  const grant = decoded(yield* readSettingSteps(q, key(workspaceId)));
  if (!grant || grant.expiresAt <= now) return null;
  return {
    expiresAt: grant.expiresAt,
    state: grant.binding?.completed ? "completed" : grant.binding ? "pending" : "issued",
    projectId: grant.projectId,
    events: grant.events,
    callbackOrigin: grant.origin,
  };
}

function* lockGrant(q: Q, workspaceId: string, now: number) {
  const { setting } = q.t;
  const k = key(workspaceId);
  yield* q.exec(
    q.orm.insert(setting).values({ key: k, value: "null", updatedAt: now }).onConflictDoNothing(),
  );
  const row = yield* q.one(
    q.orm.select({ value: setting.value }).from(setting).where(eq(setting.key, k)).for("update"),
  );
  return decoded(row?.value ?? null);
}

function* writeGrant(q: Q, workspaceId: string, grant: Grant | null, now: number) {
  yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(grant), now);
}

function* issuerAllowed(q: Q, workspaceId: string, userId: string) {
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  return workspaceMemberUsable(member) && member.role === "admin";
}

function* projectAllowed(q: Q, workspaceId: string, projectId: string | null) {
  if (projectId === null) return true;
  return (yield* webhookProjectOptionsSteps(q, workspaceId)).some(
    (project) => project.id === projectId,
  );
}

function* discardDraft(q: Q, workspaceId: string, grant: Grant | null) {
  const old = grant?.binding;
  if (!old || old.completed) return;
  /* Security: A workspace admin may independently manage the generic subscription. Only remove an
   * untouched setup draft, never their updated or already enabled row.
   */
  yield* changeWorkspaceWebhooksSteps(q, workspaceId, (rows) => ({
    rows: rows.filter(
      (row) => row.id !== old.id || row.revision !== 1 || row.verified || row.enabled,
    ),
    value: undefined,
  }));
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

function mintInput(raw: unknown, store: Db) {
  const input = record(raw);
  if (
    !input ||
    Object.keys(input).some((name) => !["projectId", "events", "callbackOrigin"].includes(name))
  )
    return null;
  if (
    (input.projectId !== null && typeof input.projectId !== "string") ||
    !Array.isArray(input.events) ||
    !input.events.length ||
    input.events.length > WEBHOOK_EVENT_TYPES.length ||
    !input.events.every((event) => WEBHOOK_EVENT_TYPES.includes(event as WebhookEventType)) ||
    new Set(input.events).size !== input.events.length
  )
    return null;
  let origin: string | null = null;
  if (input.callbackOrigin !== undefined) {
    if (typeof input.callbackOrigin !== "string") return null;
    try {
      const parsed = webhookUrl(input.callbackOrigin, { networks: networkFor(store)?.addresses });
      if (parsed.pathname !== "/") return null;
      origin = parsed.origin;
    } catch {
      return null;
    }
  }
  return { projectId: input.projectId, events: input.events as WebhookEventType[], origin };
}

// Security: Only call from the authenticated workspace settings route (admin + Origin + CSRF).
export async function manageWebhookSetup(
  request: Request,
  options: Options & { principal: WorkspacePrincipal },
) {
  const { store, principal } = options;
  const { workspaceId, userId } = principal;
  const denySetup = (message: string, status: number) =>
    request.method === "DELETE"
      ? send(routes.revoke, status, { error: message })
      : jsonResponse({ error: message }, status);
  if (!isWorkspaceAdmin(principal.role))
    return denySetup("Workspace administration is required.", 403);
  if (request.method !== "POST" && request.method !== "DELETE")
    return denySetup("Method not allowed.", 405);
  if (!mintLimit.take(workspaceId).allowed)
    return denySetup("Too many webhook setup changes.", 429);
  const now = options.now ?? Date.now;
  const input =
    request.method === "POST"
      ? mintInput(await readBoundedJson(request, 4096).catch(() => null), options.store)
      : null;
  if (request.method === "POST" && (!input || !ULID_PATTERN.test(workspaceId)))
    return denySetup(
      "Select events and specify a project or all projects; an optional callback pin must be a public HTTPS origin.",
      400,
    );
  return store.transaction(function* (q) {
    if (!(yield* issuerAllowed(q, workspaceId, userId)))
      return denySetup("Workspace administration is required.", 403);
    const grant = yield* lockGrant(q, workspaceId, now());
    if (!input) {
      yield* discardDraft(q, workspaceId, grant);
      yield* writeGrant(q, workspaceId, null, now());
      yield* auditWorkspaceAccessSteps(q, {
        workspaceId,
        userId,
        action: "webhook.setup_revoked",
        subject: grant === null ? "setup" : (grant.projectId ?? "all_projects"),
        now: now(),
      });
      return send(routes.revoke, 200, { revoked: true });
    }
    if (grant && grant.expiresAt > now())
      return denySetup(
        "A webhook setup code still exists. Revoke it before creating another.",
        409,
      );
    if (!(yield* projectAllowed(q, workspaceId, input.projectId)))
      return denySetup("Unknown project.", 400);
    yield* discardDraft(q, workspaceId, grant);
    const token = `paws-whs1.${workspaceId}.${randomBytes(32).toString("base64url")}`;
    const expiresAt = now() + TTL_MS;
    yield* writeGrant(
      q,
      workspaceId,
      { ...input, issuer: userId, tokenHash: digest(token), expiresAt },
      now(),
    );
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId,
      action: "webhook.setup_created",
      subject: input.projectId ?? "all_projects",
      now: now(),
    });
    return jsonResponse({ token, expiresAt }, 201);
  });
}

function redeemInput(raw: unknown, store: Db) {
  const input = record(raw);
  if (
    !input ||
    Object.keys(input).some((name) => !["url", "secret", "expectedProjectId"].includes(name)) ||
    (input.expectedProjectId !== undefined &&
      input.expectedProjectId !== null &&
      typeof input.expectedProjectId !== "string") ||
    typeof input.url !== "string" ||
    typeof input.secret !== "string" ||
    !secretPattern.test(input.secret)
  )
    return null;
  try {
    const url = webhookUrl(input.url, { networks: networkFor(store)?.addresses });
    return {
      url: url.href,
      origin: url.origin,
      secret: input.secret,
      secretHash: digest(input.secret),
      expectedProjectId: input.expectedProjectId,
    };
  } catch {
    return null;
  }
}

function response(workspaceId: string, row: WebhookSubscription) {
  return send(routes.redeem, 200, {
    workspaceId,
    subscription: { ...reveal(row), revision: row.revision },
  });
}

export async function redeemWebhookSetup(
  request: Request,
  options: Options & { clientIp?: string | null },
): Promise<Response | null> {
  if (new URL(request.url).pathname !== WEBHOOK_SETUP_REDEEM_PATH) return null;
  if (request.method !== "POST") return refuse("Method not allowed.", 405);
  if (!limit.take(options.clientIp ?? "unknown").allowed)
    return refuse("Too many webhook setup attempts.", 429);
  const authorization = request.headers.get("authorization");
  const parsed = authorization?.match(tokenPattern);
  if (!parsed || !authorization) return invalid();
  const workspaceId = parsed[1]!;
  const tokenHash = digest(authorization.slice(7));
  const now = options.now ?? Date.now;
  const { store, secretsDir } = options;
  const observedGrant = await store.run((q) => readSettingSteps(q, key(workspaceId))).then(decoded);
  if (
    !observedGrant ||
    observedGrant.expiresAt <= now() ||
    !match(observedGrant.tokenHash, tokenHash)
  )
    return invalid();
  if (!verifyLimit.take(workspaceId).allowed)
    return refuse("Too many webhook setup attempts.", 429);
  const input = redeemInput(
    await readBody(routes.redeem, request, 1024).catch(() => null),
    options.store,
  );
  if (!input)
    return refuse("Provide a public HTTPS callback and a 64-character lowercase hex key.", 400);
  const callId = ulid();
  const active = (grant: Grant | null) =>
    grant && grant.expiresAt > now() && match(grant.tokenHash, tokenHash) ? grant : null;
  const claimed = await store.transaction(function* (q) {
    const grant = active(yield* lockGrant(q, workspaceId, now()));
    if (
      !grant ||
      !(yield* issuerAllowed(q, workspaceId, grant.issuer)) ||
      !(yield* projectAllowed(q, workspaceId, grant.projectId))
    )
      return invalid();
    if (input.expectedProjectId !== undefined && grant.projectId !== input.expectedProjectId)
      return refuse("Setup code does not match the expected project scope.", 403);
    if (grant.origin && grant.origin !== input.origin)
      return refuse("Callback does not match the approved HTTPS origin.", 403);
    let binding = grant.binding;
    let row: WebhookSubscription | undefined;
    if (binding) {
      if (binding.url !== input.url || !match(binding.secretHash, input.secretHash))
        return refuse("This setup code is already bound to a different callback or key.", 409);
      row = (yield* workspaceWebhooksSteps(q, workspaceId)).find(
        (candidate) => candidate.id === binding?.id,
      );
      if (binding.completed)
        return row?.enabled && row.verified && row.revision === 2
          ? response(workspaceId, row)
          : race();
      if (
        !row ||
        row.revision !== 1 ||
        row.enabled ||
        row.verified ||
        (binding.lease?.until ?? 0) > now()
      )
        return race();
    } else {
      const id = ulid();
      row = {
        id,
        url: input.url,
        projectId: grant.projectId,
        events: grant.events,
        encryptedSecret: sealSecret(secretsDir, secretName(workspaceId, id), input.secret),
        revision: 1,
        enabled: false,
        verified: false,
      };
      const draft = row;
      const saved = yield* changeWorkspaceWebhooksSteps(q, workspaceId, (rows) =>
        rows.length >= WEBHOOK_MAX_SUBSCRIPTIONS ||
        rows.some(
          (existing) => existing.url === draft.url && existing.projectId === draft.projectId,
        )
          ? { rows, value: false }
          : { rows: [...rows, draft], value: true },
      );
      if (!saved)
        return refuse(
          "A webhook already uses this callback and project, or the workspace has reached its limit.",
          409,
        );
      binding = { id, url: input.url, secretHash: input.secretHash, completed: false, lease: null };
    }
    const lease = { id: callId, until: now() + CHALLENGE_LEASE_MS };
    yield* writeGrant(q, workspaceId, { ...grant, binding: { ...binding, lease } }, now());
    return row;
  });
  if (claimed instanceof Response) return claimed;

  let passed = false;
  try {
    const status = await postWebhook(
      {
        url: claimed.url,
        id: callId,
        timestamp: now(),
        body: JSON.stringify({ version: 1, id: callId, type: "webhook.test" }),
        secret: input.secret,
        challenge: randomBytes(24).toString("base64url"),
        subscriptionId: claimed.id,
        signal: request.signal,
        beforeSend: () =>
          store.run(function* (q) {
            const grant = active(decoded(yield* readSettingSteps(q, key(workspaceId))));
            if (
              grant?.binding?.lease?.id !== callId ||
              !(yield* issuerAllowed(q, workspaceId, grant.issuer)) ||
              !(yield* projectAllowed(q, workspaceId, grant.projectId))
            )
              return false;
            const draft = (yield* workspaceWebhooksSteps(q, workspaceId)).find(
              (row) => row.id === claimed.id,
            );
            return (
              !!draft &&
              draft.revision === 1 &&
              !draft.enabled &&
              !draft.verified &&
              draft.encryptedSecret === claimed.encryptedSecret
            );
          }),
      },
      { networks: networkFor(options.store)?.addresses, ...options.transport },
    );
    passed = status >= 200 && status < 300;
  } catch {
    passed = false;
  }

  return store.transaction(function* (q) {
    const grant = active(yield* lockGrant(q, workspaceId, now()));
    if (
      !grant?.binding ||
      !(yield* issuerAllowed(q, workspaceId, grant.issuer)) ||
      !(yield* projectAllowed(q, workspaceId, grant.projectId))
    )
      return invalid();
    const { binding } = grant;
    if (binding.lease?.id !== callId || binding.lease.until <= now()) return race();
    if (!passed) {
      yield* writeGrant(q, workspaceId, { ...grant, binding: { ...binding, lease: null } }, now());
      return refuse(
        "The HTTPS callback must return 2xx and acknowledge the webhook challenge.",
        422,
      );
    }
    const result = yield* changeWorkspaceWebhooksSteps(q, workspaceId, (rows) => {
      const current = rows.find((row) => row.id === claimed.id);
      if (
        !current ||
        current.revision !== 1 ||
        current.verified ||
        current.enabled ||
        current.encryptedSecret !== claimed.encryptedSecret
      )
        return { rows, value: null };
      const ready = { ...current, revision: 2, enabled: true, verified: true };
      return { rows: rows.map((row) => (row.id === current.id ? ready : row)), value: ready };
    });
    if (!result) return race();
    yield* writeGrant(
      q,
      workspaceId,
      { ...grant, binding: { ...binding, lease: null, completed: true } },
      now(),
    );
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId: grant.issuer,
      action: "webhook.setup_completed",
      subject: result.id,
      now: now(),
    });
    return response(workspaceId, result);
  });
}
