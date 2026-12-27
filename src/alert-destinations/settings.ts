import { z } from "zod";
import { ulid } from "../core";
import {
  alertsEnabledSteps,
  firstWorkspaceIdSteps,
  lastAlertDeliverySteps,
  setAlertsEnabledSteps,
  type AlertDestinationKind,
} from "../db";
import { localRequest, sameToken } from "../settings";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter, isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { chatServiceSchema, chatUrlSchema } from "./chat";
import { sendAlert, type AlertDestinationOptions } from "./delivery";
import { emailSchema, emailSettingsSchema } from "./email";
import { readDestination, saveDestination } from "./stored";

export const ALERT_DESTINATIONS_PATH = "/api/settings/alert-destinations";

const testLimit = createRateLimiter({ name: "alert.destination.test", limit: 6, windowMs: 60_000 });
const error = (message: string, status: number) => jsonResponse({ error: message }, status);
const chatInput = z.strictObject({
  chat: z
    .strictObject({
      service: chatServiceSchema,
      url: chatUrlSchema.optional(),
      enabled: z.boolean(),
    })
    .nullable(),
});
const emailInput = z.strictObject({
  email: emailSettingsSchema
    .extend({ password: emailSchema.shape.password.optional(), enabled: z.boolean() })
    .nullable(),
});
const testInput = z.strictObject({ test: z.enum(["chat", "email"]) });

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

async function view({ store, secretsDir }: Options, workspaceId: string) {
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
  return jsonResponse({
    chat: chat && { service: chat.service, enabled: chatOn, last: lastChat },
    email: email && { ...server, enabled: emailOn, last: lastEmail },
  });
}

async function sendTest(request: Request, options: Options, workspaceId: string, body: unknown) {
  const limit = testLimit.take(workspaceId);
  if (!limit.allowed) return error(`Try again in ${limit.retryAfterSeconds} seconds.`, 429);
  const kind = testInput.safeParse(body).data?.test;
  if (!kind) return error("Choose what to test.", 400);
  const text = "Budget alerts from Paws will arrive here.";
  try {
    await sendAlert(
      options,
      kind,
      { workspaceId, title: "Test message", text },
      { id: `paws-test-${ulid()}`, signal: request.signal },
    );
  } catch (cause) {
    return error((cause as Error).message, 422);
  }
  return jsonResponse({ sent: true });
}

async function saveBoth<K extends AlertDestinationKind>(
  { store, secretsDir }: Options,
  workspaceId: string,
  kind: K,
  next: Parameters<typeof saveDestination<K>>[3],
  on: boolean,
) {
  if (next) await saveDestination(secretsDir, workspaceId, kind, next);
  await store.transaction((q) => setAlertsEnabledSteps(q, workspaceId, kind, on));
  // Why: A message that waits finds the alerts off, and not a destination that is gone.
  if (!next) await saveDestination(secretsDir, workspaceId, kind, null);
}

export async function handleAlertDestinationsRequest(request: Request, options: Options) {
  const { store, secretsDir, principal, csrfToken, trustedOrigin } = options;
  if (principal ? !isWorkspaceAdmin(principal.role) : !localRequest(request, trustedOrigin))
    return error("Workspace administration is required.", 403);
  const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
  if (!workspaceId) return error("Set up a workspace first.", 404);
  if (request.method === "GET") return view(options, workspaceId);
  if (!["PUT", "POST"].includes(request.method)) return error("Method not allowed.", 405);
  if (
    !localRequest(request, trustedOrigin) ||
    !sameToken(request.headers.get("x-paws-csrf"), csrfToken)
  )
    return error("Request origin or CSRF token is invalid.", 403);
  const body = await readBoundedJson(request, 16_384).catch(() => null);
  if (request.method === "POST") return sendTest(request, options, workspaceId, body);
  const chat = chatInput.safeParse(body);
  if (chat.success) {
    const input = chat.data.chat;
    const saved = await readDestination(secretsDir, workspaceId, "chat");
    const url = input?.url ?? (saved?.service === input?.service ? saved?.url : undefined);
    if (input && !url) return error("Give the webhook address of this chat service.", 400);
    const next = input && url ? { service: input.service, url } : null;
    await saveBoth(options, workspaceId, "chat", next, input?.enabled ?? false);
    return view(options, workspaceId);
  }
  const email = emailInput.safeParse(body);
  if (!email.success)
    return error(EMAIL_FIELDS[String(email.error.issues[0]?.path[1])] ?? INVALID, 400);
  if (!email.data.email) await saveBoth(options, workspaceId, "email", null, false);
  else {
    const { enabled, password: typed, ...server } = email.data.email;
    const saved = await readDestination(secretsDir, workspaceId, "email");
    // Security: A saved password only goes to the server and the user it was given for.
    const same = (["host", "port", "user"] as const).every((key) => saved?.[key] === server[key]);
    const password = typed ?? (same ? saved?.password : undefined);
    if (!password) return error("Give the password of this mail server.", 400);
    await saveBoth(options, workspaceId, "email", { ...server, password }, enabled);
  }
  return view(options, workspaceId);
}
