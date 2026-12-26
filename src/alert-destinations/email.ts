import { z } from "zod";
import type { AlertMessage } from "./chat";
import { sendSmtp, type SmtpOptions } from "./smtp";

const address = z.email().max(254);
export const emailSettingsSchema = z.strictObject({
  host: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/),
  port: z.int().min(1).max(65_535),
  user: z.string().min(1).max(256),
  sender: address,
  recipients: z.array(address).min(1).max(20),
});
export const emailSchema = emailSettingsSchema.extend({ password: z.string().min(1).max(512) });
export type EmailDestination = z.infer<typeof emailSchema>;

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

export function emailData(email: EmailDestination, message: AlertMessage, id: string, now: number) {
  return [
    `From: Paws <${email.sender}>`,
    `To: ${email.recipients.join(",\r\n ")}`,
    `Subject: ${header(`${message.workspace}: ${message.title}`)}`,
    `Date: ${new Date(now).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${id}@${email.sender.split("@")[1]}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapped(`${message.title}\r\n\r\n${message.text}\r\n\r\nOpen Costs: ${message.link}\r\n`),
  ].join("\r\n");
}

export const sendEmail = (
  email: EmailDestination,
  message: AlertMessage,
  id: string,
  options: SmtpOptions,
) =>
  sendSmtp(
    email,
    { from: email.sender, to: email.recipients, data: emailData(email, message, id, Date.now()) },
    options,
  );
