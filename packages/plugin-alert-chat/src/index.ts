import { PLUGIN_API_VERSION, type BudgetMessage, type Exporter } from "../../../src/plugins/api";

const slackText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const discordText = (text: string) => text.replace(/[\\`*_~|<>#[\]()]/g, "\\$&");

function chatBody(service: string, message: BudgetMessage) {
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
  if (service !== "teams") throw new Error("Choose a supported chat service.");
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

export default (): Exporter => ({
  definition: {
    kind: "exporter",
    name: "alert-chat",
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "0.1.0",
    needs: [],
  },
  alerts: {
    kind: "chat",
    services: [
      { id: "slack", label: "Slack" },
      { id: "discord", label: "Discord" },
      { id: "teams", label: "Microsoft Teams" },
    ],
    webhook: {
      label: "Webhook address",
      hint: "Create an incoming webhook in the chat service. Paws never shows the address again.",
    },
    format: chatBody,
  },
});
