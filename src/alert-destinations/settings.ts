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
  removeChatDestination,
  saveChatDestination,
  sendChat,
} from "./chat";
import { alertMessage, type AlertDestinationOptions } from "./delivery";

export const ALERT_DESTINATIONS_PATH = "/api/settings/alert-destinations";
export const ALERT_DESTINATIONS_TEST_PATH = "/api/settings/alert-destinations/test";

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
    page: "/costs",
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
  const test = new URL(request.url).pathname === ALERT_DESTINATIONS_TEST_PATH;
  if (!test && request.method === "GET") return view(options, workspaceId);
  if (request.method !== (test ? "POST" : "PUT")) return error("Method not allowed.", 405);
  if (
    !localRequest(request, trustedOrigin) ||
    !sameToken(request.headers.get("x-paws-csrf"), csrfToken)
  )
    return error("Request origin or CSRF token is invalid.", 403);
  if (test) return sendTest(request, options, workspaceId);
  const parsed = inputSchema.safeParse(await readBoundedJson(request, 4096).catch(() => null));
  if (!parsed.success)
    return error("Choose a chat service and give its public HTTPS webhook address.", 400);
  const { chat } = parsed.data;
  const enable = (on: boolean) =>
    store.transaction((q) => saveAlertDestinationsSteps(q, workspaceId, { chat: on }));
  if (chat === null) {
    await enable(false);
    await removeChatDestination(secretsDir, workspaceId);
    return view(options, workspaceId);
  }
  const { service, enabled } = chat;
  const saved = await readChatDestination(secretsDir, workspaceId);
  const url = chat.url ?? (saved?.service === service ? saved.url : undefined);
  if (!url) return error("Give the webhook address of this chat service.", 400);
  await saveChatDestination(secretsDir, workspaceId, { service, url });
  await enable(enabled);
  return view(options, workspaceId);
}
