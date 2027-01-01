import { send } from "../http-contract";
import { webhookContracts as routes } from "./http-contracts";
import { networkFor } from "../network";
import { randomBytes } from "node:crypto";
import {
  changeWorkspaceWebhooksSteps,
  webhookDeliveryHistorySteps,
  webhookProjectOptionsSteps,
  workspaceWebhooksSteps,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_MAX_SUBSCRIPTIONS,
  type Db,
  type WebhookEventType,
  type WebhookSubscription,
} from "../db";
import { openSecret, sealSecret } from "../credentials";
import { ulid, ULID_PATTERN } from "../core";
import { createRateLimiter, isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { postWebhook, webhookUrl, type DeliveryTransport } from "./transport";

import { reveal, secretName } from "./subscription-view";
import { webhookSetupViewSteps } from "./setup";

export const WORKSPACE_WEBHOOKS_PATH = "/api/settings/webhooks";
const mutationLimit = createRateLimiter({
  name: "workspace.webhooks",
  limit: 12,
  windowMs: 60_000,
});
const NEW_SUBSCRIPTION_KEYS = new Set(["url", "projectId", "events"]);

function newSubscription(value: unknown, store: Db) {
  if (typeof value !== "object" || !value || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const projectId = input.projectId ?? null;
  if (
    !Object.keys(input).every((name) => NEW_SUBSCRIPTION_KEYS.has(name)) ||
    typeof input.url !== "string" ||
    (projectId !== null && typeof projectId !== "string") ||
    !Array.isArray(input.events) ||
    input.events.length === 0 ||
    input.events.length > WEBHOOK_EVENT_TYPES.length ||
    !input.events.every((type) => WEBHOOK_EVENT_TYPES.includes(type as WebhookEventType)) ||
    new Set(input.events).size !== input.events.length
  )
    return null;
  try {
    return {
      url: webhookUrl(input.url, { networks: networkFor(store)?.addresses }).href,
      projectId,
      events: input.events as WebhookEventType[],
    };
  } catch {
    return null;
  }
}

// Security: Call only after verifying a live dashboard session, Origin and write CSRF.
export async function manageWorkspaceWebhooks(
  request: Request,
  options: {
    store: Db;
    principal: WorkspacePrincipal;
    secretsDir: string;
    transport?: DeliveryTransport;
    receiverHints?: { invite: string; issued: string }[];
  },
) {
  const { store, principal, secretsDir } = options;
  const { workspaceId } = principal;
  const error = (message: string, status: number) =>
    request.method === "DELETE"
      ? send(routes.remove, status, { error: message })
      : request.method === "GET" && status === 403
        ? send(routes.list, status, { error: message })
        : jsonResponse({ error: message }, status);
  if (!isWorkspaceAdmin(principal.role))
    return error("Only workspace administrators can manage webhooks.", 403);
  const path = new URL(request.url).pathname;
  if (path === WORKSPACE_WEBHOOKS_PATH && request.method === "GET") {
    return send(
      routes.list,
      200,
      await store.run(function* (q) {
        const subscriptions = [];
        for (const row of yield* workspaceWebhooksSteps(q, workspaceId))
          subscriptions.push({
            ...reveal(row),
            deliveries: yield* webhookDeliveryHistorySteps(q, workspaceId, row.id),
          });
        return {
          subscriptions,
          setup: yield* webhookSetupViewSteps(q, workspaceId, Date.now()),
          projects: yield* webhookProjectOptionsSteps(q, workspaceId),
          eventTypes: WEBHOOK_EVENT_TYPES,
          receiverHints: options.receiverHints ?? [],
        };
      }),
    );
  }
  if (!mutationLimit.take(workspaceId).allowed)
    return error("Too many webhook changes. Try again in a minute.", 429);
  if (path === WORKSPACE_WEBHOOKS_PATH && request.method === "POST") {
    const input = newSubscription(
      await readBoundedJson(request, 4096).catch(() => null),
      options.store,
    );
    if (!input)
      return error(
        "Choose a public HTTPS URL, known events, and one approved project or all projects.",
        400,
      );
    if (input.projectId !== null) {
      const projects = await store.run((q) => webhookProjectOptionsSteps(q, workspaceId));
      if (!projects.some((project) => project.id === input.projectId))
        return error("Unknown project.", 400);
    }
    const id = ulid();
    const secret = randomBytes(32).toString("hex");
    const row = {
      id,
      ...input,
      encryptedSecret: sealSecret(secretsDir, secretName(workspaceId, id), secret),
      enabled: false,
      verified: false,
      revision: 1,
    };
    const saved = await store.transaction((q) =>
      changeWorkspaceWebhooksSteps(q, workspaceId, (rows) =>
        rows.length >= WEBHOOK_MAX_SUBSCRIPTIONS
          ? { rows, value: false }
          : { rows: [...rows, row], value: true },
      ),
    );
    return saved
      ? jsonResponse({ subscription: reveal(row), secret }, 201)
      : error("This workspace has reached its webhook limit.", 409);
  }
  if (!path.startsWith(WORKSPACE_WEBHOOKS_PATH + "/")) return error("Method not allowed.", 405);
  const [id, action, extra] = path.slice(WORKSPACE_WEBHOOKS_PATH.length + 1).split("/");
  if (!id || !ULID_PATTERN.test(id) || extra !== undefined) return error("Webhook not found.", 404);
  const saved = await store.run((q) => workspaceWebhooksSteps(q, workspaceId));
  const row = saved.find((candidate) => candidate.id === id);
  if (!row) return error("Webhook not found.", 404);
  if (!action && request.method === "DELETE") {
    const deleted = await store.transaction((q) =>
      changeWorkspaceWebhooksSteps(q, workspaceId, (rows) => {
        const kept = rows.filter(
          (candidate) => candidate.id !== id || candidate.revision !== row.revision,
        );
        return { rows: kept, value: kept.length < rows.length };
      }),
    );
    return deleted
      ? send(routes.remove, 200, { deleted: true })
      : error("The webhook changed. Reload and try again.", 409);
  }
  if (request.method !== "POST") return error("Method not allowed.", 405);
  let next: WebhookSubscription;
  let secret: string | undefined;
  switch (action) {
    case "test": {
      const challenge = randomBytes(24).toString("base64url");
      const eventId = ulid();
      try {
        const status = await postWebhook(
          {
            url: row.url,
            id: eventId,
            timestamp: Date.now(),
            body: JSON.stringify({ version: 1, id: eventId, type: "webhook.test" }),
            secret: openSecret(secretsDir, secretName(workspaceId, id), row.encryptedSecret),
            challenge,
            subscriptionId: id,
            signal: request.signal,
          },
          { networks: networkFor(options.store)?.addresses, ...options.transport },
        );
        if (status < 200 || status > 299) throw new Error("Webhook test refused.");
      } catch {
        return error("Destination must return 2xx and echo Paws-Webhook-Challenge.", 422);
      }
      next = { ...row, verified: true };
      break;
    }
    case "enable": {
      if (!row.verified) return error("Test the destination before enabling it.", 422);
      next = { ...row, enabled: true, revision: row.enabled ? row.revision : row.revision + 1 };
      break;
    }
    case "disable":
      next = { ...row, enabled: false, revision: row.revision + 1 };
      break;
    case "rotate":
      secret = randomBytes(32).toString("hex");
      next = {
        ...row,
        verified: false,
        enabled: false,
        revision: row.revision + 1,
        encryptedSecret: sealSecret(secretsDir, secretName(workspaceId, id), secret),
      };
      break;
    default:
      return error("Webhook action not found.", 404);
  }
  const changed = await store.transaction((q) =>
    changeWorkspaceWebhooksSteps(q, workspaceId, (rows) => {
      const current = rows.find((candidate) => candidate.id === id);
      if (!current || current.revision !== row.revision) return { rows, value: false };
      return {
        rows: rows.map((candidate) => (candidate.id === id ? next : candidate)),
        value: true,
      };
    }),
  );
  if (!changed) return error("The webhook changed. Reload and try again.", 409);
  return jsonResponse({ subscription: reveal(next), ...(secret ? { secret } : {}) });
}

export function openWebhookSecret(
  secretsDir: string,
  workspaceId: string,
  row: WebhookSubscription,
) {
  return openSecret(secretsDir, secretName(workspaceId, row.id), row.encryptedSecret);
}
