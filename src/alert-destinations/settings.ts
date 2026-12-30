import { destinationContracts as routes } from "./http-contracts";
import { ulid } from "../core";
import {
  alertsEnabledSteps,
  firstWorkspaceIdSteps,
  lastAlertDeliverySteps,
  setAlertsEnabledSteps,
  type AlertDestinationKind,
} from "../db";
import { localRequest, sameToken } from "../settings";
import { ContractBodyError, readBody, send, type RouteContract } from "../http-contract";
import { createRateLimiter, isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { sendAlert, type AlertDestinationOptions } from "./delivery";
import { readDestination, saveDestination } from "./stored";

export const ALERT_DESTINATIONS_PATH = "/api/settings/alert-destinations";

const testLimit = createRateLimiter({ name: "alert.destination.test", limit: 6, windowMs: 60_000 });
const error = (op: RouteContract, message: string, status: number) =>
  send(op, status, { error: message });
const INVALID = "Give a chat service with its public HTTPS webhook address, or a mail server.";
const EMAIL_FIELDS: Record<string, string> = {
  host: "Give the name of the mail server without a port.",
  port: "Give a port from 1 to 65535.",
  user: "Give a user name of at most 256 characters.",
  password: "Give a password of at most 512 characters.",
  sender: "Give the sender as an email address, like paws@example.com.",
  recipients: "Give 1 to 20 email addresses to send to, without names.",
};

type Options = AlertDestinationOptions & {
  principal: WorkspacePrincipal | undefined;
  csrfToken: string;
  trustedOrigin?: string;
};

async function view(
  op: RouteContract,
  { store, secretsDir, alertAdapter }: Options,
  workspaceId: string,
) {
  const [webhook, mail] = await Promise.all([alertAdapter?.("chat"), alertAdapter?.("email")]);
  const chat = await readDestination(secretsDir, workspaceId, "chat");
  const email = await readDestination(secretsDir, workspaceId, "email");
  const [chatOn, emailOn, lastChat, lastEmail] = await store.run(function* (q) {
    return [
      yield* alertsEnabledSteps(q, workspaceId, "chat"),
      yield* alertsEnabledSteps(q, workspaceId, "email"),
      yield* lastAlertDeliverySteps(q, workspaceId, "chat"),
      yield* lastAlertDeliverySteps(q, workspaceId, "email"),
    ] as const;
  });
  const { password: _, ...server } = email ?? {};
  // Security: The chat address and the password stay out of every answer.
  return send(op, 200, {
    adapters: {
      chat:
        webhook?.kind === "chat" ? { services: webhook.services, webhook: webhook.webhook } : null,
      email: mail?.kind === "email" ? { fields: mail.fields } : null,
    },
    chat: chat && { service: chat.service, enabled: chatOn, last: lastChat },
    email: email && { ...server, enabled: emailOn, last: lastEmail },
  });
}

async function sendTest(
  request: Request,
  options: Options,
  workspaceId: string,
  body: { test: AlertDestinationKind } | null,
) {
  const op = routes.test;
  const limit = testLimit.take(workspaceId);
  if (!limit.allowed) return error(op, `Try again in ${limit.retryAfterSeconds} seconds.`, 429);
  const kind = body?.test;
  if (!kind) return error(op, "Choose what to test.", 400);
  const text = "Budget alerts from Paws will arrive here.";
  try {
    await sendAlert(
      options,
      kind,
      { workspaceId, title: "Test message", text },
      { id: `paws-test-${ulid()}`, signal: request.signal },
    );
  } catch (cause) {
    return error(op, (cause as Error).message, 422);
  }
  return send(op, 200, { sent: true });
}

async function saveBoth<K extends AlertDestinationKind>(
  { store, secretsDir }: Options,
  workspaceId: string,
  kind: K,
  next: Parameters<typeof saveDestination<K>>[3],
  on: boolean,
) {
  const enable = (enabled: boolean) =>
    store.transaction((q) => setAlertsEnabledSteps(q, workspaceId, kind, enabled));
  // Security: A replacement saved as off must never inherit the old destination's enabled flag.
  if (!on) await enable(false);
  await saveDestination(secretsDir, workspaceId, kind, next);
  if (on) await enable(true);
}

export async function handleAlertDestinationsRequest(request: Request, options: Options) {
  const op =
    request.method === "POST" ? routes.test : request.method === "PUT" ? routes.save : routes.list;
  const { store, secretsDir, principal, csrfToken, trustedOrigin } = options;
  if (principal ? !isWorkspaceAdmin(principal.role) : !localRequest(request, trustedOrigin))
    return error(op, "Workspace administration is required.", 403);
  const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
  if (!workspaceId) return error(op, "Set up a workspace first.", 404);
  if (request.method === "GET") return view(op, options, workspaceId);
  if (!["PUT", "POST"].includes(request.method)) return error(op, "Method not allowed.", 405);
  if (
    !localRequest(request, trustedOrigin) ||
    !sameToken(request.headers.get("x-paws-csrf"), csrfToken)
  )
    return error(op, "Request origin or CSRF token is invalid.", 403);
  if (request.method === "POST")
    return sendTest(
      request,
      options,
      workspaceId,
      await readBody(routes.test, request, 16384).catch(() => null),
    );
  let body;
  try {
    body = await readBody(routes.save, request, 16384);
  } catch (cause) {
    const issue = cause instanceof ContractBodyError ? cause.issues[0] : undefined;
    const path = issue?.code === "invalid_union" ? issue.errors[1]?.[0]?.path : issue?.path;
    return error(op, EMAIL_FIELDS[String(path?.[1])] ?? INVALID, 400);
  }
  if ("disable" in body) {
    const { disable } = body;
    await store.transaction((q) => setAlertsEnabledSteps(q, workspaceId, disable, false));
    return view(op, options, workspaceId);
  }
  if ("chat" in body) {
    const input = body.chat;
    if (input) {
      const adapter = await options.alertAdapter?.("chat");
      if (adapter?.kind !== "chat") return error(op, "Install the chat alerts package first.", 400);
      if (!adapter.services.some((s) => s.id === input.service))
        return error(op, "Choose a supported chat service.", 400);
    }
    const saved = await readDestination(secretsDir, workspaceId, "chat");
    const url = input?.url ?? (saved?.service === input?.service ? saved?.url : undefined);
    if (input && !url) return error(op, "Give the webhook address of this chat service.", 400);
    const next = input && url ? { service: input.service, url } : null;
    await saveBoth(options, workspaceId, "chat", next, input?.enabled ?? false);
    return view(op, options, workspaceId);
  }
  if (!body.email) await saveBoth(options, workspaceId, "email", null, false);
  else {
    const { enabled, password: typed, ...server } = body.email;
    const saved = await readDestination(secretsDir, workspaceId, "email");
    // Security: A saved password only goes to the server and the user it was given for.
    const same = (["host", "port", "user"] as const).every((key) => saved?.[key] === server[key]);
    const password = typed ?? (same ? saved?.password : undefined);
    if (!password) return error(op, "Give the password of this mail server.", 400);
    const adapter = await options.alertAdapter?.("email");
    if (adapter?.kind !== "email") return error(op, "Install the email alerts package first.", 400);
    const invalid = adapter.invalidAddress({
      sender: server.sender,
      recipients: server.recipients,
    });
    if (invalid) return error(op, EMAIL_FIELDS[invalid] ?? INVALID, 400);
    await saveBoth(options, workspaceId, "email", { ...server, password }, enabled);
  }
  return view(op, options, workspaceId);
}
