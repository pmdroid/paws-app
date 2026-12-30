import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  type BudgetMessage,
  type AlertEmailSettings,
  type Exporter,
} from "../../../src/plugins/api";
import { sendSmtp, NoConfirmation, Refusal } from "./smtp";

const address = z.email().max(254);
const recipients = z.array(address).min(1).max(20);

const wrapped = (text: string) =>
  (
    Buffer.from(text)
      .toString("base64")
      .match(/.{1,76}/g) ?? []
  ).join("\r\n");
// Why: A mail header holds ASCII lines only, and one encoded word at most 75 characters.
const header = (text: string) =>
  (text.replace(/\s+/g, " ").match(/.{1,11}/gu) ?? [])
    .map((part) => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`)
    .join("\r\n ");

function emailData(email: AlertEmailSettings, message: BudgetMessage) {
  return [
    `From: Paws <${email.sender}>`,
    `To: ${email.recipients.join(",\r\n ")}`,
    `Subject: ${header(`${message.workspace}: ${message.title}`)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${message.id}@${email.sender.split("@")[1]}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapped(`${message.title}\r\n\r\n${message.text}\r\n\r\nOpen Costs: ${message.link}\r\n`),
  ].join("\r\n");
}

export default (): Exporter => ({
  definition: {
    kind: "exporter",
    name: "alert-email",
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "0.1.0",
    needs: [],
  },
  alerts: {
    kind: "email",
    fields: [
      { name: "host", label: "Mail server", hint: "Paws only sends over TLS.", type: "text" },
      { name: "port", label: "Port", hint: "Usually 587 or 465.", type: "number" },
      { name: "user", label: "User name", type: "text" },
      { name: "password", label: "Password", hint: "Paws never shows it again.", type: "password" },
      { name: "sender", label: "Sender address", type: "email" },
      {
        name: "recipients",
        label: "Send to",
        hint: "Separate addresses with commas.",
        type: "text",
      },
    ],
    invalidAddress({ sender, recipients: to }) {
      if (!address.safeParse(sender).success) return "sender";
      return recipients.safeParse(to).success ? null : "recipients";
    },
    async send(email, message, options) {
      try {
        const refused = await sendSmtp(
          email,
          { from: email.sender, to: email.recipients, data: emailData(email, message) },
          options,
        );
        return refused ? { kind: "partial", refused } : { kind: "sent" };
      } catch (cause) {
        if (cause instanceof NoConfirmation) return { kind: "unconfirmed" };
        if (cause instanceof Refusal)
          return { kind: "failed", reason: cause.reason, code: cause.code };
        return { kind: "failed", reason: "unreachable" };
      }
    },
  },
});
