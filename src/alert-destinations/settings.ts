import { z } from "zod";
import {
  alertDestinationsSteps,
  firstWorkspaceIdSteps,
  lastAlertDeliverySteps,
  saveAlertDestinationsSteps,
} from "../db";
import { localRequest, sameToken } from "../settings";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { createRateLimiter, isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import {
  chatServiceSchema,
  chatUrlSchema,
  readChatDestination,
  saveChatDestination,
  sendChat,
} from "./chat";
import { alertMessage, type AlertDestinationOptions } from "./delivery";

export const ALERT_DESTINATIONS_PATH = "/api/settings/alert-destinations";

const testLimit = createRateLimiter({ name: "alert.destination.test", limit: 6, windowMs: 60_000 });
const error = (message: string, status: number) => jsonResponse({ error: message }, status);
const inputSchema = z.strictObject({
  chat: z
    .strictObject({
      service: chatServiceSchema,
      url: chatUrlSchema.optional(),
      enabled: z.boolean(),
    })
    .nullable(),
});

type Options = AlertDestinationOptions & {
  principal: WorkspacePrincipal | undefined;
  csrfToken: string;
  trustedOrigin?: string;
};

async function view({ store, secretsDir }: Options, workspaceId: string) {
  const chat = await readChatDestination(secretsDir, workspaceId);
  const saved = await store.run((q) => alertDestinationsSteps(q, workspaceId));
  const last = await store.run((q) => lastAlertDeliverySteps(q, workspaceId));
  // Security: The address stays out of every answer, because whoever has it can post to the channel.
  return jsonResponse({ chat: chat && { service: chat.service, enabled: saved.chat }, last });
}

async function sendTest(request: Request, options: Options, workspaceId: string) {
  const limit = testLimit.take(workspaceId);
  if (!limit.allowed) return error(`Try again in ${limit.retryAfterSeconds} seconds.`, 429);
  const chat = await readChatDestination(options.secretsDir, workspaceId);
  if (!chat) return error("Save a chat address first.", 409);
  const message = await alertMessage(options, {
    workspaceId,
    title: "Test message",
    text: "Budget alerts from Paws will arrive here.",
  });
  try {
    await sendChat(chat, message, { signal: request.signal }, options.transport);
  } catch (cause) {
    return error((cause as Error).message, 422);
  }
  return jsonResponse({ sent: true });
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
  if (request.method === "POST") return sendTest(request, options, workspaceId);
  const parsed = inputSchema.safeParse(await readBoundedJson(request, 4096).catch(() => null));
  if (!parsed.success)
    return error("Choose a chat service and give its public HTTPS webhook address.", 400);
  const { chat } = parsed.data;
  const saved = await readChatDestination(secretsDir, workspaceId);
  const url = chat?.url ?? (saved?.service === chat?.service ? saved?.url : undefined);
  if (chat && !url) return error("Give the webhook address of this chat service.", 400);
  const next = chat && url ? { service: chat.service, url } : null;
  if (next) await saveChatDestination(secretsDir, workspaceId, next);
  const on = { chat: chat?.enabled ?? false };
  await store.transaction((q) => saveAlertDestinationsSteps(q, workspaceId, on));
  // Why: A message that waits finds the alerts off, and not an address that is gone.
  if (!next) await saveChatDestination(secretsDir, workspaceId, null);
  return view(options, workspaceId);
}
