import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ulid } from "../core";
import { readSecretFile, refreshStoredSecrets, removeSecret, saveSecret } from "../credentials";
import { OutboxFinalDisposition } from "../db";
import { postWebhook, webhookUrl, type DeliveryTransport } from "../workspace-webhooks";

export const chatServiceSchema = z.enum(["slack", "discord", "teams"]);
export const chatUrlSchema = z.string().refine((raw) => {
  try {
    return !!webhookUrl(raw, { query: true });
  } catch {
    return false;
  }
});
const chatSchema = z.object({ service: chatServiceSchema, url: z.string() });
export type ChatDestination = z.infer<typeof chatSchema>;
export type AlertMessage = { workspace: string; title: string; text: string; link: string };

const chatPath = (secretsDir: string, workspaceId: string) =>
  join(secretsDir, `alert-chat-${createHash("sha256").update(workspaceId).digest("hex")}.json`);

export async function readChatDestination(secretsDir: string, workspaceId: string) {
  // Why: Another Paws process may have saved the address a moment ago.
  await refreshStoredSecrets();
  const text = readSecretFile(chatPath(secretsDir, workspaceId), false);
  return text === null ? null : chatSchema.parse(JSON.parse(text));
}

export function saveChatDestination(
  dir: string,
  workspaceId: string,
  chat: ChatDestination | null,
) {
  const path = chatPath(dir, workspaceId);
  return chat === null ? removeSecret(path) : saveSecret(path, JSON.stringify(chat));
}

const slackText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const discordText = (text: string) => text.replace(/[\\`*_~|<>#[\]()]/g, "\\$&");

export function chatBody(service: ChatDestination["service"], message: AlertMessage) {
  const heading = `${message.workspace}: ${message.title}`;
  if (service === "slack")
    return {
      text: `*${slackText(heading)}*\n${slackText(message.text)}\n<${message.link}|Open Costs>`,
    };
  if (service === "discord")
    return {
      content: `**${discordText(heading)}**\n${discordText(message.text)}\n<${message.link}>`,
      allowed_mentions: { parse: [] },
    };
  const line = (text: string) => ({ type: "RichTextBlock", inlines: [{ type: "TextRun", text }] });
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [line(heading), line(message.text)],
          actions: [{ type: "Action.OpenUrl", title: "Open Costs", url: message.link }],
        },
      },
    ],
  };
}

export async function sendChat(
  chat: ChatDestination,
  message: AlertMessage,
  options: { signal?: AbortSignal; beforeSend?: () => Promise<boolean> },
  transport?: DeliveryTransport,
) {
  const body = JSON.stringify(chatBody(chat.service, message));
  const event = { id: ulid(), timestamp: Date.now(), body, secret: null };
  const status = await postWebhook({ url: chat.url, ...event, ...options }, transport).catch(
    (cause) => {
      if (cause instanceof OutboxFinalDisposition) throw cause;
      return null;
    },
  );
  // Security: The cause can name the address, and the address is the key to the channel.
  if (status === null)
    throw new Error("The chat service could not be reached at a public address.");
  if (status < 200 || status > 299)
    throw new Error(`The chat service refused the message with status ${status}.`);
}
